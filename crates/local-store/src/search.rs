//! Desktop full-text ranking over disposable indexes derived from Markdown.
//!
//! The ranking rules mirror `apps/web/app/services/work_search.rb` and the
//! HD-07 host contract. Work folders remain the source of truth; the bounded
//! index is keyed by source path, modification time, size, and available file
//! identity metadata.

use crate::consts::MAX_SEARCH_SOURCE_BYTES;
use crate::derived_index::{
    SearchFields, build_search_fields, find_normalized_search_context_offset,
    find_normalized_search_match_offsets, find_normalized_search_offsets_for_clauses,
    is_ecmascript_whitespace, lowercase_unicode, normalize_search_text,
};
use crate::io::read_regular_file_limited;
use crate::library::Library;
use crate::search_index::{SearchIndexWork, SourceExcerptOffset};
use crate::types::{
    CoreError, SearchLibraryResult, SearchRanking, SearchWorkMetadata, SearchWorkSource,
    WorkFolderSummary, WorkSearchHit,
};
use std::cmp::Ordering;
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::Arc;

const MAX_LIMIT: usize = 30;
const MAX_QUERY_CHARS: usize = 2_048;
const MAX_QUERY_CLAUSES: usize = 16;
const MAX_EXCERPT_SOURCE_BYTES: usize = 32 * 1024;
const MAX_SEARCH_SOURCE_BATCH_BYTES: usize = 4 * 1024 * 1024;
const SEARCH_SOURCE_STREAM_CHUNK_BYTES: usize = 256 * 1024;
const SEARCH_DISCOVERY_CHANGED: &str = "library changed before search index reconciliation";
const FIELD_WEIGHTS: [(SearchField, i64); 4] = [
    (SearchField::Title, 120),
    (SearchField::Aliases, 100),
    (SearchField::Headings, 75),
    (SearchField::Content, 40),
];

#[cfg(test)]
thread_local! {
    static SOURCE_EXCERPT_READ_BYTES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SearchField {
    Title,
    Aliases,
    Headings,
    Content,
}

impl SearchField {
    fn weight(self) -> i64 {
        FIELD_WEIGHTS[self as usize].1
    }
}

struct RankedHit {
    summary: WorkFolderSummary,
    source_path: PathBuf,
    excerpt_field: SearchField,
    score: i64,
    updated_ns: u128,
    title_lower: String,
    id: String,
    original_position: usize,
    excerpt_clause: String,
    source_byte_offset: Option<SourceExcerptOffset>,
    prebuilt_excerpt: Option<String>,
}

fn ranked_hit_order(left: &RankedHit, right: &RankedHit) -> Ordering {
    right
        .score
        .cmp(&left.score)
        .then_with(|| right.updated_ns.cmp(&left.updated_ns))
        .then_with(|| left.title_lower.cmp(&right.title_lower))
        .then_with(|| compare_id_desc(left, right))
        .then_with(|| left.original_position.cmp(&right.original_position))
}

fn ranked_work_hit_order(left: &WorkSearchHit, right: &WorkSearchHit) -> Ordering {
    right
        .ranking
        .score
        .cmp(&left.ranking.score)
        .then_with(|| {
            right
                .ranking
                .updated_ns
                .parse::<u128>()
                .unwrap_or_default()
                .cmp(&left.ranking.updated_ns.parse::<u128>().unwrap_or_default())
        })
        .then_with(|| {
            left.ranking
                .title_sort_key
                .cmp(&right.ranking.title_sort_key)
        })
        .then_with(|| right.ranking.id_sort_key.cmp(&left.ranking.id_sort_key))
        .then_with(|| {
            left.ranking
                .original_position
                .cmp(&right.ranking.original_position)
        })
}

fn push_top_metadata_hit(hits: &mut Vec<WorkSearchHit>, hit: WorkSearchHit, limit: usize) {
    if let Some(existing) = hits
        .iter_mut()
        .find(|existing| existing.work_folder.id == hit.work_folder.id)
    {
        if ranked_work_hit_order(&hit, existing) == Ordering::Less {
            *existing = hit;
        }
    } else {
        hits.push(hit);
    }
    hits.sort_by(ranked_work_hit_order);
    hits.truncate(limit.clamp(1, MAX_LIMIT));
}

fn merge_search_hits(
    mut hits: Vec<WorkSearchHit>,
    partial_hits: Vec<WorkSearchHit>,
    limit: usize,
) -> Vec<WorkSearchHit> {
    for hit in partial_hits {
        push_top_metadata_hit(&mut hits, hit, limit);
    }
    hits.sort_by(ranked_work_hit_order);
    hits.truncate(limit.clamp(1, MAX_LIMIT));
    hits
}

impl Library {
    /// Stream one source whose size would exceed the bounded search metadata
    /// response. Fingerprints bind the stream to the exact file generation
    /// previously discovered by search; no source hash or full-file buffer is
    /// needed on this path.
    pub fn stream_search_source<F>(
        &self,
        work_id: &str,
        expected_fingerprint: &str,
        emit: F,
    ) -> Result<bool, CoreError>
    where
        F: FnMut(&str) -> Result<(), CoreError>,
    {
        self.stream_search_source_with_limit(
            work_id,
            expected_fingerprint,
            MAX_SEARCH_SOURCE_BYTES,
            emit,
        )
    }

    /// Stream one source while allowing the caller to stop reading between
    /// bounded chunks. `None` means the caller cancelled the stream.
    pub fn stream_search_source_cancellable<C, F>(
        &self,
        work_id: &str,
        expected_fingerprint: &str,
        mut cancelled: C,
        emit: F,
    ) -> Result<Option<bool>, CoreError>
    where
        C: FnMut() -> bool,
        F: FnMut(&str) -> Result<(), CoreError>,
    {
        self.stream_search_source_with_limit_and_cancel(
            work_id,
            expected_fingerprint,
            MAX_SEARCH_SOURCE_BYTES,
            &mut cancelled,
            emit,
        )
    }

    fn stream_search_source_with_limit<F>(
        &self,
        work_id: &str,
        expected_fingerprint: &str,
        max_source_bytes: u64,
        emit: F,
    ) -> Result<bool, CoreError>
    where
        F: FnMut(&str) -> Result<(), CoreError>,
    {
        self.stream_search_source_with_limit_and_cancel(
            work_id,
            expected_fingerprint,
            max_source_bytes,
            &mut || false,
            emit,
        )
        .map(|result| result.expect("the non-cancellable stream cannot be cancelled"))
    }

    fn stream_search_source_with_limit_and_cancel<C, F>(
        &self,
        work_id: &str,
        expected_fingerprint: &str,
        max_source_bytes: u64,
        cancelled: &mut C,
        mut emit: F,
    ) -> Result<Option<bool>, CoreError>
    where
        C: FnMut() -> bool,
        F: FnMut(&str) -> Result<(), CoreError>,
    {
        if cancelled() {
            return Ok(None);
        }
        let record = self.record(work_id)?;
        self.validate_work_folder_path(&record.path)?;
        let key = crate::derived_index::FileMetadataKey::read(&record.source_path)?;
        if key.size <= MAX_SEARCH_SOURCE_BATCH_BYTES as u64 {
            return Err(CoreError::InvalidInput);
        }
        if key.size > max_source_bytes {
            return Err(CoreError::TooLarge);
        }
        let fingerprint = serde_json::to_string(&key)
            .map_err(|error| CoreError::Io(std::io::Error::other(error.to_string())))?;
        if fingerprint != expected_fingerprint {
            return Ok(Some(false));
        }

        let mut file = File::open(&record.source_path)?;
        let mut buffer = vec![0_u8; SEARCH_SOURCE_STREAM_CHUNK_BYTES];
        let mut pending = Vec::with_capacity(SEARCH_SOURCE_STREAM_CHUNK_BYTES + 4);
        let mut total_bytes = 0_u64;
        loop {
            if cancelled() {
                return Ok(None);
            }
            let bytes_read = file.read(&mut buffer)?;
            if bytes_read == 0 {
                break;
            }
            let next_total_bytes = total_bytes.saturating_add(bytes_read as u64);
            if next_total_bytes > max_source_bytes {
                return Err(CoreError::TooLarge);
            }
            total_bytes = next_total_bytes;
            pending.extend_from_slice(&buffer[..bytes_read]);
            let valid_bytes = match std::str::from_utf8(&pending) {
                Ok(_) => pending.len(),
                Err(error) if error.error_len().is_none() => error.valid_up_to(),
                Err(_) => return Err(CoreError::InvalidInput),
            };
            if valid_bytes > 0 {
                if cancelled() {
                    return Ok(None);
                }
                let chunk = std::str::from_utf8(&pending[..valid_bytes])
                    .map_err(|_| CoreError::InvalidInput)?;
                emit(chunk)?;
                pending.drain(..valid_bytes);
            }
        }
        if cancelled() {
            return Ok(None);
        }
        if !pending.is_empty() || total_bytes != key.size {
            return Err(CoreError::InvalidInput);
        }
        let current_key = crate::derived_index::FileMetadataKey::read(&record.source_path)?;
        Ok(Some(current_key == key))
    }

    /// Compatibility helper for local-store callers without a shared model
    /// host. Production desktop search uses `search_work_folders_with_metadata`;
    /// this path deliberately indexes body/title only instead of parsing
    /// Markdown syntax outside `packages/work-model`.
    pub fn search_work_folders(
        &self,
        query: &str,
        limit: usize,
    ) -> Result<Vec<WorkSearchHit>, CoreError> {
        let mut partial_hits = Vec::new();
        let mut cursor = 0;
        let mut metadata = Vec::new();
        let mut epoch = None;
        let mut epoch_restarts = 0;
        loop {
            let response =
                self.search_work_folders_with_metadata_cursor(query, limit, &metadata, cursor)?;
            let response_epoch = match &response {
                SearchLibraryResult::Complete { epoch, .. }
                | SearchLibraryResult::NeedsMetadata { epoch, .. } => *epoch,
            };
            if epoch.is_some_and(|expected| expected != response_epoch) {
                if epoch_restarts >= 2 {
                    return Err(CoreError::Io(std::io::Error::other(
                        "library changed while search results were being assembled",
                    )));
                }
                epoch_restarts += 1;
                epoch = Some(response_epoch);
                partial_hits.clear();
                metadata.clear();
                cursor = 0;
                continue;
            }
            epoch.get_or_insert(response_epoch);
            match response {
                SearchLibraryResult::Complete {
                    hits,
                    metadata_hits,
                    ..
                } => {
                    partial_hits.extend(metadata_hits);
                    return Ok(merge_search_hits(hits, partial_hits, limit));
                }
                SearchLibraryResult::NeedsMetadata {
                    works,
                    next_cursor,
                    metadata_hits,
                    ..
                } => {
                    partial_hits.extend(metadata_hits);
                    cursor = next_cursor;
                    metadata = works
                        .into_iter()
                        .map(|work| {
                            let comment_projection_complete = !work.source.contains("<!--");
                            SearchWorkMetadata {
                                work_id: work.work_id,
                                fingerprint: work.fingerprint,
                                heading_text: String::new(),
                                heading_checkpoints: Vec::new(),
                                source_removed_ranges: Vec::new(),
                                comment_projection_complete,
                                aliases: Vec::new(),
                            }
                        })
                        .collect::<Vec<_>>();
                }
            }
        }
    }

    pub fn search_work_folders_with_metadata(
        &self,
        query: &str,
        limit: usize,
        metadata: &[SearchWorkMetadata],
    ) -> Result<SearchLibraryResult, CoreError> {
        self.search_work_folders_with_metadata_cursor(query, limit, metadata, 0)
    }

    pub fn search_work_folders_with_metadata_cursor(
        &self,
        query: &str,
        limit: usize,
        metadata: &[SearchWorkMetadata],
        cursor: usize,
    ) -> Result<SearchLibraryResult, CoreError> {
        let mut retries = 0;
        let mut current_cursor = cursor;
        loop {
            match self.search_work_folders_with_metadata_inner(
                query,
                limit,
                metadata,
                current_cursor,
            ) {
                Err(error)
                    if retries < 2
                        && (is_transient_search_disappearance(&error)
                            || is_search_discovery_changed(&error)) =>
                {
                    // A rename/delete or a newer discovery can land between
                    // the library snapshot and index reconciliation. Refresh
                    // the authoritative folder list and retry from its start.
                    self.list_work_folders()?;
                    retries += 1;
                    current_cursor = 0;
                    continue;
                }
                result => return result,
            }
        }
    }

    fn search_work_folders_with_metadata_inner(
        &self,
        query: &str,
        limit: usize,
        metadata: &[SearchWorkMetadata],
        cursor: usize,
    ) -> Result<SearchLibraryResult, CoreError> {
        if query.chars().count() > MAX_QUERY_CHARS {
            return Ok(SearchLibraryResult::Complete {
                epoch: self
                    .search_watch_epoch
                    .load(std::sync::atomic::Ordering::Acquire),
                hits: Vec::new(),
                metadata_hits: Vec::new(),
            });
        }
        let clauses = query_clauses(query);
        if clauses.is_empty() || clauses.len() > MAX_QUERY_CLAUSES {
            return Ok(SearchLibraryResult::Complete {
                epoch: self
                    .search_watch_epoch
                    .load(std::sync::atomic::Ordering::Acquire),
                hits: Vec::new(),
                metadata_hits: Vec::new(),
            });
        }
        let limit = limit.clamp(1, MAX_LIMIT);
        let snapshot = self.cached_search_snapshot();
        let progress = snapshot
            .is_none()
            .then(|| self.cached_search_progress())
            .flatten();
        let reset_metadata_cursor = cursor > 0 && snapshot.is_none() && progress.is_none();
        let summary_snapshot = snapshot.as_ref().or(progress.as_ref());
        #[cfg(test)]
        if summary_snapshot.is_none() {
            self.search_full_scan_count
                .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        }
        let mut discovery_epoch = None;
        let loaded_summaries = if summary_snapshot.is_none() {
            let mut latest = None;
            for _ in 0..2 {
                let (summaries, epoch_before, epoch_after, topology_changed) =
                    self.list_work_folders_with_epoch()?;
                let expected_after = epoch_before.saturating_add(u64::from(topology_changed));
                discovery_epoch = Some(if epoch_after == expected_after {
                    epoch_after
                } else {
                    // The watcher observed a mutation after discovery began.
                    // Keep the pre-scan epoch so this summary set cannot be
                    // remembered if a second discovery also races.
                    epoch_before
                });
                latest = Some(Arc::new(summaries));
                if epoch_after == expected_after {
                    break;
                }
            }
            latest
        } else {
            None
        };
        let summaries_arc = match (summary_snapshot, &loaded_summaries) {
            (Some(snapshot), _) => Arc::clone(&snapshot.summaries),
            (_, Some(summaries)) => Arc::clone(summaries),
            _ => unreachable!("a search snapshot or fresh summary list is required"),
        };
        let summaries = summaries_arc.as_slice();
        let mut metadata_hits = Vec::<WorkSearchHit>::new();
        let title_only_fields = build_search_fields(String::new(), "", &[], &[]);
        let mut invalid_source_ids = std::collections::HashSet::new();
        let verification_cursor = !reset_metadata_cursor && cursor > summaries.len();
        let verification_offset = if verification_cursor {
            cursor.saturating_sub(summaries.len() + 1)
        } else {
            0
        };
        let mut scan_cursor = if snapshot.is_some() {
            summaries.len()
        } else if progress.is_some() {
            cursor.min(summaries.len())
        } else {
            0
        };
        #[cfg(test)]
        if let Some(hook) = self
            .search_after_list_hook
            .lock()
            .expect("search hook lock poisoned")
            .take()
        {
            hook();
        }
        let scan_epoch = summary_snapshot
            .map(|snapshot| snapshot.epoch)
            .or(discovery_epoch)
            .unwrap_or_else(|| {
                self.search_watch_epoch
                    .load(std::sync::atomic::Ordering::Acquire)
            });
        let mut index = self
            .search_index
            .lock()
            .expect("search index lock poisoned");
        if self
            .search_watch_epoch
            .load(std::sync::atomic::Ordering::Acquire)
            != scan_epoch
        {
            drop(index);
            return Err(CoreError::Io(std::io::Error::other(
                SEARCH_DISCOVERY_CHANGED,
            )));
        }
        if summary_snapshot.is_none() {
            let live_ids = summaries
                .iter()
                .map(|summary| summary.id.clone())
                .collect::<std::collections::HashSet<_>>();
            index.remove_missing(&live_ids)?;
        }

        // Index only changed source files. A warm search uses FTS postings and
        // never transfers or parses Markdown. Cold heading semantics arrive
        // from the shared work-model worker in bounded source batches.
        let mut unindexed = summary_snapshot
            .as_ref()
            .map(|snapshot| snapshot.unindexed.clone())
            .unwrap_or_default();
        let metadata_by_id = metadata
            .iter()
            .map(|entry| (entry.work_id.as_str(), entry))
            .collect::<HashMap<_, _>>();
        let mut pending_sources = Vec::new();
        let mut pending_bytes = 0usize;
        let mut first_pending_cursor = None;
        if snapshot.is_none() {
            for (position, summary) in summaries.iter().enumerate().skip(scan_cursor) {
                let record = self.record(&summary.id)?;
                self.validate_work_folder_path(&record.path)?;
                let metadata_key =
                    crate::derived_index::FileMetadataKey::read(&record.source_path)?;
                if metadata_key.size > MAX_SEARCH_SOURCE_BYTES {
                    index.remove_work_for_fallback(&summary.id);
                    unindexed.insert(summary.id.clone());
                    scan_cursor = position + 1;
                    continue;
                }
                let fingerprint = serde_json::to_string(&metadata_key)
                    .map_err(|error| CoreError::Io(std::io::Error::other(error.to_string())))?;
                let normalized_title = normalize_search_text(&summary.name);
                let provided = metadata_by_id
                    .get(summary.id.as_str())
                    .filter(|entry| entry.fingerprint == fingerprint)
                    .copied();
                if !metadata_key.is_cacheable() {
                    // Weak metadata fingerprints cannot safely validate a
                    // persistent row; read the authoritative source each query.
                    index.remove_work_for_fallback(&summary.id);
                    unindexed.insert(summary.id.clone());
                } else {
                    if index.is_current(&summary.id, &fingerprint, &normalized_title)? {
                        scan_cursor = position + 1;
                        continue;
                    }
                }
                let cached = if metadata_key.is_cacheable() {
                    self.derived_index.cached_search_fields(&metadata_key)
                } else {
                    None
                };
                let fields_and_key = if let Some(fields) = cached {
                    Some(((*fields).clone(), metadata_key.clone()))
                } else if let Some(entry) = provided {
                    match self.cached_search_fields_for_metadata(&record.source_path, entry) {
                        Ok(fields_and_key) => fields_and_key,
                        Err(CoreError::InvalidInput) => {
                            index.remove_work_for_fallback(&summary.id);
                            unindexed.insert(summary.id.clone());
                            invalid_source_ids.insert(summary.id.clone());
                            if let Some(hit) = partial_hit_from_fields(
                                summary,
                                &title_only_fields,
                                &clauses,
                                metadata_key.modified_ns,
                                position,
                            ) {
                                push_top_metadata_hit(&mut metadata_hits, hit, limit);
                            }
                            scan_cursor = position + 1;
                            continue;
                        }
                        Err(CoreError::TooLarge) => {
                            // A source can grow past the search ceiling after
                            // its metadata key was sampled. Treat that race
                            // like a source already beyond the ceiling and
                            // keep searching the rest of the library.
                            index.remove_work_for_fallback(&summary.id);
                            unindexed.insert(summary.id.clone());
                            scan_cursor = position + 1;
                            continue;
                        }
                        Err(error) => return Err(error),
                    }
                } else {
                    None
                };
                let Some((fields, current_key)) = fields_and_key else {
                    if !pending_sources.is_empty()
                        && pending_bytes.saturating_add(metadata_key.size as usize)
                            > MAX_SEARCH_SOURCE_BATCH_BYTES
                    {
                        break;
                    }
                    let work = match read_search_source(summary, &record.source_path, &metadata_key)
                    {
                        Ok(work) => work,
                        Err(CoreError::InvalidInput) => {
                            index.remove_work_for_fallback(&summary.id);
                            unindexed.insert(summary.id.clone());
                            invalid_source_ids.insert(summary.id.clone());
                            if let Some(hit) = partial_hit_from_fields(
                                summary,
                                &title_only_fields,
                                &clauses,
                                metadata_key.modified_ns,
                                position,
                            ) {
                                push_top_metadata_hit(&mut metadata_hits, hit, limit);
                            }
                            scan_cursor = position + 1;
                            continue;
                        }
                        Err(CoreError::TooLarge) => {
                            index.remove_work_for_fallback(&summary.id);
                            unindexed.insert(summary.id.clone());
                            scan_cursor = position + 1;
                            continue;
                        }
                        Err(error) => return Err(error),
                    };
                    if !pending_sources.is_empty()
                        && pending_bytes.saturating_add(work.source.len())
                            > MAX_SEARCH_SOURCE_BATCH_BYTES
                    {
                        break;
                    }
                    pending_bytes = pending_bytes.saturating_add(work.source.len());
                    let source_stream_required = work.source_stream_required;
                    pending_sources.push(work);
                    first_pending_cursor.get_or_insert(position);
                    if source_stream_required {
                        break;
                    }
                    continue;
                };
                if provided.is_some()
                    && let Some(hit) = partial_hit_from_fields(
                        summary,
                        &fields,
                        &clauses,
                        current_key.modified_ns,
                        position,
                    )
                {
                    push_top_metadata_hit(&mut metadata_hits, hit, limit);
                }
                if !metadata_key.is_cacheable() {
                    scan_cursor = position + 1;
                    continue;
                }
                let current_fingerprint = serde_json::to_string(&current_key)
                    .map_err(|error| CoreError::Io(std::io::Error::other(error.to_string())))?;
                let raw_aliases = format!("{} {}", summary.name, fields.aliases);
                let (normalized_aliases, combined_aliases_overflow) =
                    crate::derived_index::normalize_search_text_bounded(
                        &raw_aliases,
                        crate::derived_index::MAX_NORMALIZED_SEARCH_BYTES,
                    );
                let indexed = if fields.source_overflow
                    || fields.headings_overflow
                    || fields.headings.len() > crate::derived_index::MAX_NORMALIZED_SEARCH_BYTES
                    || fields.heading_text_offsets.is_empty()
                    || fields.aliases_overflow
                    || combined_aliases_overflow
                {
                    index.remove_work_for_fallback(&summary.id);
                    false
                } else {
                    index.index_work(SearchIndexWork {
                        work_id: &summary.id,
                        fingerprint: &current_fingerprint,
                        path: &record.source_path.to_string_lossy(),
                        updated_ns: current_key.modified_ns,
                        normalized_title: &normalized_title,
                        raw_aliases: &raw_aliases,
                        normalized_aliases: &normalized_aliases,
                        heading_projection: &fields.headings,
                        normalized_headings: &fields.normalized_headings,
                        normalized_content: &fields.normalized_source,
                        source_offsets: &fields.source_offsets,
                        source_removed_ranges: &fields.source_removed_ranges,
                        heading_text_offsets: &fields.heading_text_offsets,
                    })?
                };
                if !indexed {
                    unindexed.insert(summary.id.clone());
                }
                scan_cursor = position + 1;
            }
        }
        if !pending_sources.is_empty() {
            let next_cursor = first_pending_cursor.unwrap_or(scan_cursor);
            drop(index);
            self.remember_search_progress(Arc::clone(&summaries_arc), unindexed, scan_epoch);
            self.ensure_search_epoch(scan_epoch)?;
            return Ok(SearchLibraryResult::NeedsMetadata {
                epoch: scan_epoch,
                works: pending_sources,
                include_prior_metadata: false,
                next_cursor,
                metadata_hits,
            });
        }
        if index.is_enabled() {
            let indexed_ids = index.indexed_work_ids()?;
            unindexed.retain(|work_id| !indexed_ids.contains(work_id));
            unindexed.extend(
                summaries
                    .iter()
                    .filter(|summary| !indexed_ids.contains(&summary.id))
                    .map(|summary| summary.id.clone()),
            );
        }

        if snapshot.is_none() {
            // Without a filesystem watcher, the progress snapshot only avoids
            // rediscovering folders between metadata batches. Revalidate each
            // indexed source once at the end of the cold scan before caching a
            // ready result, so external edits cannot leave stale postings.
            if !self.search_watcher_enabled() && index.is_enabled() {
                let mut stale = Vec::new();
                let mut stale_bytes = 0usize;
                for (position, summary) in summaries.iter().enumerate() {
                    if unindexed.contains(&summary.id) {
                        continue;
                    }
                    let record = self.record(&summary.id)?;
                    let key = crate::derived_index::FileMetadataKey::read(&record.source_path)?;
                    if key.size > MAX_SEARCH_SOURCE_BYTES {
                        index.remove_work_for_fallback(&summary.id);
                        unindexed.insert(summary.id.clone());
                        continue;
                    }
                    let fingerprint = serde_json::to_string(&key)
                        .map_err(|error| CoreError::Io(std::io::Error::other(error.to_string())))?;
                    let title = normalize_search_text(&summary.name);
                    if index.is_current(&summary.id, &fingerprint, &title)? {
                        continue;
                    }
                    if !stale.is_empty()
                        && stale_bytes.saturating_add(key.size as usize)
                            > MAX_SEARCH_SOURCE_BATCH_BYTES
                    {
                        break;
                    }
                    match read_search_source(summary, &record.source_path, &key) {
                        Ok(work) => {
                            if !stale.is_empty()
                                && stale_bytes.saturating_add(work.source.len())
                                    > MAX_SEARCH_SOURCE_BATCH_BYTES
                            {
                                break;
                            }
                            stale_bytes = stale_bytes.saturating_add(work.source.len());
                            let source_stream_required = work.source_stream_required;
                            stale.push((position, work));
                            if source_stream_required {
                                break;
                            }
                        }
                        Err(CoreError::InvalidInput) => {
                            index.remove_work_for_fallback(&summary.id);
                            unindexed.insert(summary.id.clone());
                            invalid_source_ids.insert(summary.id.clone());
                            if let Some(hit) = partial_hit_from_fields(
                                summary,
                                &title_only_fields,
                                &clauses,
                                key.modified_ns,
                                position,
                            ) {
                                push_top_metadata_hit(&mut metadata_hits, hit, limit);
                            }
                        }
                        Err(CoreError::TooLarge) => {
                            index.remove_work_for_fallback(&summary.id);
                            unindexed.insert(summary.id.clone());
                        }
                        Err(error) => return Err(error),
                    }
                }
                if !stale.is_empty() {
                    let next_cursor = stale[0].0;
                    drop(index);
                    self.remember_search_progress(
                        Arc::clone(&summaries_arc),
                        unindexed,
                        scan_epoch,
                    );
                    self.ensure_search_epoch(scan_epoch)?;
                    return Ok(SearchLibraryResult::NeedsMetadata {
                        epoch: scan_epoch,
                        works: stale.into_iter().map(|(_, work)| work).collect(),
                        include_prior_metadata: false,
                        next_cursor,
                        metadata_hits,
                    });
                }
            }
        }

        // Capacity eviction can remove an earlier live Work. Compare the
        // compact set of indexed ids once after the cold scan and source-scan
        // every live omission so the disposable index never changes results.
        let indexed_hits = index.search(&clauses)?;
        if !index.is_enabled() {
            unindexed.extend(summaries.iter().map(|summary| summary.id.clone()));
        }
        let summary_by_id_owned = if snapshot.is_none() {
            Some(
                summaries
                    .iter()
                    .enumerate()
                    .map(|(position, summary)| (summary.id.clone(), (position, summary.clone())))
                    .collect::<HashMap<_, _>>(),
            )
        } else {
            None
        };
        let summary_by_id = snapshot
            .as_ref()
            .and_then(|snapshot| snapshot.summary_by_id.as_deref())
            .or(summary_by_id_owned.as_ref())
            .expect("summary lookup exists for both full and cached searches");
        let candidate_start = if verification_cursor {
            verification_offset
        } else if snapshot.is_some() {
            0
        } else {
            scan_cursor
        };
        let mut candidate_positions = std::collections::BTreeSet::new();
        let mut uncertain_positions = std::collections::HashSet::new();
        for (position, summary) in summaries.iter().enumerate() {
            if unindexed.contains(&summary.id) {
                candidate_positions.insert(position);
            }
        }
        for hit in &indexed_hits {
            let source_fields = field_bit(SearchField::Headings) | field_bit(SearchField::Content);
            if !hit
                .uncertain_fields
                .iter()
                .any(|mask| *mask & source_fields != 0)
            {
                continue;
            }
            if let Some((position, _)) = summary_by_id.get(hit.work_id.as_str()) {
                candidate_positions.insert(*position);
                uncertain_positions.insert(*position);
            }
        }

        let mut metadata_needed = Vec::new();
        let mut metadata_needed_bytes = 0usize;
        let mut next_candidate_position = None;
        for position in candidate_positions {
            let item_start = if verification_cursor {
                verification_offset
            } else if uncertain_positions.contains(&position) || snapshot.is_some() {
                0
            } else {
                scan_cursor
            };
            if position < item_start {
                continue;
            }
            let summary = &summaries[position];
            let record = self.record(&summary.id)?;
            let key = crate::derived_index::FileMetadataKey::read(&record.source_path)?;
            if key.size > MAX_SEARCH_SOURCE_BYTES {
                index.remove_work_for_fallback(&summary.id);
                continue;
            }
            if self.derived_index.cached_search_fields(&key).is_some() {
                continue;
            }
            let provided = metadata_by_id.get(summary.id.as_str()).filter(|entry| {
                serde_json::to_string(&key)
                    .is_ok_and(|fingerprint| fingerprint == entry.fingerprint)
            });
            if let Some(entry) = provided {
                let result = self.cached_search_fields_for_metadata(&record.source_path, entry);
                let Some((fields, current_key)) = (match result {
                    Ok(result) => result,
                    Err(CoreError::InvalidInput) => {
                        index.remove_work_for_fallback(&summary.id);
                        unindexed.insert(summary.id.clone());
                        invalid_source_ids.insert(summary.id.clone());
                        if let Some(hit) = partial_hit_from_fields(
                            summary,
                            &title_only_fields,
                            &clauses,
                            key.modified_ns,
                            position,
                        ) {
                            push_top_metadata_hit(&mut metadata_hits, hit, limit);
                        }
                        continue;
                    }
                    Err(CoreError::TooLarge) => {
                        index.remove_work_for_fallback(&summary.id);
                        unindexed.insert(summary.id.clone());
                        continue;
                    }
                    Err(error) => return Err(error),
                }) else {
                    continue;
                };
                if let Some(hit) = partial_hit_from_fields(
                    summary,
                    &fields,
                    &clauses,
                    current_key.modified_ns,
                    position,
                ) {
                    push_top_metadata_hit(&mut metadata_hits, hit, limit);
                }
                continue;
            }
            if !metadata_needed.is_empty()
                && metadata_needed_bytes.saturating_add(key.size as usize)
                    > MAX_SEARCH_SOURCE_BATCH_BYTES
            {
                break;
            }
            let work = match read_search_source(summary, &record.source_path, &key) {
                Ok(work) => work,
                Err(CoreError::InvalidInput) => {
                    index.remove_work_for_fallback(&summary.id);
                    unindexed.insert(summary.id.clone());
                    invalid_source_ids.insert(summary.id.clone());
                    if let Some(hit) = partial_hit_from_fields(
                        summary,
                        &title_only_fields,
                        &clauses,
                        key.modified_ns,
                        position,
                    ) {
                        push_top_metadata_hit(&mut metadata_hits, hit, limit);
                    }
                    continue;
                }
                Err(CoreError::TooLarge) => {
                    index.remove_work_for_fallback(&summary.id);
                    unindexed.insert(summary.id.clone());
                    continue;
                }
                Err(error) => return Err(error),
            };
            if !metadata_needed.is_empty()
                && metadata_needed_bytes.saturating_add(work.source.len())
                    > MAX_SEARCH_SOURCE_BATCH_BYTES
            {
                break;
            }
            metadata_needed_bytes = metadata_needed_bytes.saturating_add(work.source.len());
            let source_stream_required = work.source_stream_required;
            next_candidate_position.get_or_insert(position);
            metadata_needed.push(work);
            if source_stream_required {
                break;
            }
        }
        if !metadata_needed.is_empty() {
            drop(index);
            self.remember_search_progress(Arc::clone(&summaries_arc), unindexed, scan_epoch);
            self.ensure_search_epoch(scan_epoch)?;
            return Ok(SearchLibraryResult::NeedsMetadata {
                epoch: scan_epoch,
                works: metadata_needed,
                include_prior_metadata: false,
                next_cursor: summaries.len()
                    + 1
                    + next_candidate_position.unwrap_or(candidate_start),
                metadata_hits,
            });
        }
        let mut ranked = Vec::new();
        'indexed_hits: for mut hit in indexed_hits {
            if invalid_source_ids.contains(&hit.work_id) {
                continue;
            }
            let Some((original_position, summary)) = summary_by_id.get(hit.work_id.as_str()) else {
                continue;
            };
            let record = self.record(&hit.work_id)?;
            let key = crate::derived_index::FileMetadataKey::read(&record.source_path)?;
            if key.size > MAX_SEARCH_SOURCE_BYTES {
                index.remove_work_for_fallback(&hit.work_id);
                continue;
            }
            let source_fields = field_bit(SearchField::Headings) | field_bit(SearchField::Content);
            if hit
                .uncertain_fields
                .iter()
                .any(|mask| *mask & source_fields != 0)
            {
                let provided = metadata_by_id
                    .get(hit.work_id.as_str())
                    .is_some_and(|entry| {
                        serde_json::to_string(&key)
                            .is_ok_and(|fingerprint| fingerprint == entry.fingerprint)
                    });
                if self.derived_index.cached_search_fields(&key).is_none()
                    && !provided
                    && *original_position < candidate_start
                {
                    // This ambiguous short-gram candidate was already streamed
                    // to the host in an earlier metadata batch. Its exact rank
                    // is held in the host's bounded top-K set.
                    continue;
                }
            }
            let title = normalize_search_text(&summary.name);
            let mut fields_for_verification: Option<SearchFields> = None;
            for field in [
                SearchField::Title,
                SearchField::Aliases,
                SearchField::Headings,
                SearchField::Content,
            ] {
                let bit = field_bit(field);
                let pending_indexes = hit
                    .uncertain_fields
                    .iter()
                    .enumerate()
                    .filter_map(|(index, mask)| (mask & bit != 0).then_some(index))
                    .collect::<Vec<_>>();
                if pending_indexes.is_empty() {
                    continue;
                }
                match field {
                    SearchField::Title => {
                        for clause_index in pending_indexes {
                            if title.contains(&clauses[clause_index]) {
                                hit.clause_fields[clause_index] |= bit;
                            }
                        }
                    }
                    SearchField::Aliases => {
                        for clause_index in pending_indexes {
                            if index.alias_matches(&hit.work_id, &clauses[clause_index])? {
                                hit.clause_fields[clause_index] |= bit;
                            }
                        }
                    }
                    SearchField::Headings | SearchField::Content => {
                        if fields_for_verification.is_none() {
                            let record = self.record(&hit.work_id)?;
                            let key =
                                crate::derived_index::FileMetadataKey::read(&record.source_path)?;
                            fields_for_verification = self
                                .derived_index
                                .cached_search_fields(&key)
                                .map(|fields| (*fields).clone());
                            if fields_for_verification.is_none()
                                && let Some(entry) =
                                    metadata_by_id.get(hit.work_id.as_str()).filter(|entry| {
                                        serde_json::to_string(&key).is_ok_and(|fingerprint| {
                                            fingerprint == entry.fingerprint
                                        })
                                    })
                            {
                                let result = self
                                    .cached_search_fields_for_metadata(&record.source_path, entry);
                                let result = match result {
                                    Ok(result) => result,
                                    Err(CoreError::InvalidInput) => {
                                        index.remove_work_for_fallback(&hit.work_id);
                                        unindexed.insert(hit.work_id.clone());
                                        invalid_source_ids.insert(hit.work_id.clone());
                                        if let Some(title_hit) = partial_hit_from_fields(
                                            summary,
                                            &title_only_fields,
                                            &clauses,
                                            key.modified_ns,
                                            *original_position,
                                        ) {
                                            push_top_metadata_hit(
                                                &mut metadata_hits,
                                                title_hit,
                                                limit,
                                            );
                                        }
                                        continue 'indexed_hits;
                                    }
                                    Err(CoreError::TooLarge) => {
                                        index.remove_work_for_fallback(&hit.work_id);
                                        unindexed.insert(hit.work_id.clone());
                                        continue 'indexed_hits;
                                    }
                                    Err(error) => return Err(error),
                                };
                                if let Some((fields, _current_key)) = result {
                                    fields_for_verification = Some(fields);
                                }
                            }
                        }
                        let fields = fields_for_verification.as_ref().ok_or_else(|| {
                            CoreError::Io(std::io::Error::other(
                                "search source metadata was not available",
                            ))
                        })?;
                        let (raw, normalized, overflow) = match field {
                            SearchField::Headings => (
                                fields.headings.as_ref(),
                                fields.normalized_headings.as_ref(),
                                fields.headings_overflow,
                            ),
                            SearchField::Content => (
                                fields.source.as_ref(),
                                fields.normalized_source.as_ref(),
                                fields.source_overflow,
                            ),
                            _ => unreachable!(),
                        };
                        let overflow_matches = if overflow {
                            find_normalized_search_offsets_for_clauses(
                                raw,
                                &pending_indexes
                                    .iter()
                                    .map(|index| clauses[*index].clone())
                                    .collect::<Vec<_>>(),
                                70,
                            )
                        } else {
                            HashMap::new()
                        };
                        for clause_index in pending_indexes {
                            let clause = &clauses[clause_index];
                            let matches = if overflow {
                                overflow_matches.contains_key(clause)
                            } else {
                                normalized.contains(clause)
                            };
                            if matches {
                                hit.clause_fields[clause_index] |= bit;
                            }
                        }
                    }
                }
            }
            if hit.clause_fields.contains(&0) {
                continue;
            }
            let field_matches = hit
                .clause_fields
                .iter()
                .map(|mask| field_from_mask(*mask))
                .collect::<Vec<_>>();
            let score = field_matches.iter().map(|field| field.weight()).sum();
            let matched_field = most_frequent_field(&field_matches);
            let excerpt_clause = hit
                .clause_fields
                .iter()
                .zip(&clauses)
                .find(|(mask, _)| **mask & field_bit(matched_field) != 0)
                .map(|(_, clause)| clause.clone())
                .unwrap_or_else(|| clauses[0].clone());
            let prebuilt_excerpt = fields_for_verification.as_ref().map(|fields| {
                let source = match matched_field {
                    SearchField::Headings => (&fields.headings, &fields.normalized_headings),
                    SearchField::Content => (&fields.source, &fields.normalized_source),
                    SearchField::Title => return summary.name.clone(),
                    SearchField::Aliases => (&fields.aliases, &fields.normalized_aliases),
                };
                context_for(source.0.as_ref(), source.1.as_ref(), &excerpt_clause)
            });
            ranked.push(RankedHit {
                summary: (*summary).clone(),
                source_path: record.source_path,
                excerpt_field: matched_field,
                score,
                updated_ns: hit.updated_ns,
                title_lower: lowercase_unicode(&summary.name),
                id: summary.id.clone(),
                original_position: *original_position,
                excerpt_clause,
                source_byte_offset: None,
                prebuilt_excerpt,
            });
        }

        // A bounded 8 GiB postings cache may decline very large source files.
        // Preserve exact search semantics by scanning only those uncached
        // works; the common path above does not re-read Markdown.
        for (original_position, summary) in summaries.iter().enumerate() {
            if !unindexed.contains(&summary.id) {
                continue;
            }
            let record = self.record(&summary.id)?;
            let key = crate::derived_index::FileMetadataKey::read(&record.source_path)?;
            if key.size > MAX_SEARCH_SOURCE_BYTES {
                continue;
            }
            let fields = if let Some(fields) = self.derived_index.cached_search_fields(&key) {
                (*fields).clone()
            } else if let Some(entry) = metadata_by_id.get(summary.id.as_str()).filter(|entry| {
                serde_json::to_string(&key)
                    .is_ok_and(|fingerprint| fingerprint == entry.fingerprint)
            }) {
                let result = self.cached_search_fields_for_metadata(&record.source_path, entry);
                match result {
                    Ok(Some((fields, _current_key))) => fields,
                    Ok(None) => continue,
                    Err(CoreError::InvalidInput) => {
                        if let Some(hit) = partial_hit_from_fields(
                            summary,
                            &title_only_fields,
                            &clauses,
                            key.modified_ns,
                            original_position,
                        ) {
                            push_top_metadata_hit(&mut metadata_hits, hit, limit);
                        }
                        continue;
                    }
                    Err(CoreError::TooLarge) => {
                        index.remove_work_for_fallback(&summary.id);
                        continue;
                    }
                    Err(error) => return Err(error),
                }
            } else {
                // Earlier unindexed Works were ranked from their worker batch
                // and are retained as bounded partial hits by the host.
                continue;
            };
            if let Some(matched_fields) =
                field_matches_for_clauses(&summary.name, &fields, &clauses)
            {
                let score = matched_fields.iter().map(|field| field.weight()).sum();
                let matched_field = most_frequent_field(&matched_fields);
                let normalized_title = normalize_search_text(&summary.name);
                let excerpt_clause = matched_fields
                    .iter()
                    .zip(&clauses)
                    .find(|(field, _)| **field == matched_field)
                    .map(|(_, clause)| clause.clone())
                    .unwrap_or_else(|| clauses[0].clone());
                let prebuilt_excerpt = match matched_field {
                    SearchField::Title => {
                        context_for(&summary.name, &normalized_title, &excerpt_clause)
                    }
                    SearchField::Aliases => {
                        let aliases = format!("{} {}", summary.name, fields.aliases);
                        context_for_overflow_text(&aliases, &excerpt_clause)
                    }
                    SearchField::Headings if fields.headings_overflow => {
                        context_for_overflow_match(&fields.headings, &excerpt_clause)
                    }
                    SearchField::Headings => context_for(
                        &fields.headings,
                        &fields.normalized_headings,
                        &excerpt_clause,
                    ),
                    SearchField::Content if fields.source_overflow => {
                        context_for_overflow_match(&fields.source, &excerpt_clause)
                    }
                    SearchField::Content => {
                        context_for(&fields.source, &fields.normalized_source, &excerpt_clause)
                    }
                };
                ranked.push(RankedHit {
                    summary: summary.clone(),
                    source_path: record.source_path,
                    excerpt_field: matched_field,
                    score,
                    updated_ns: key.modified_ns,
                    title_lower: lowercase_unicode(&summary.name),
                    id: summary.id.clone(),
                    original_position,
                    excerpt_clause,
                    source_byte_offset: None,
                    prebuilt_excerpt: Some(prebuilt_excerpt),
                });
            }
        }
        self.persist_derived_index();
        ranked.sort_by(ranked_hit_order);
        for entry in ranked.iter_mut().take(limit) {
            if entry.excerpt_field == SearchField::Aliases && entry.prebuilt_excerpt.is_none() {
                let aliases = index.raw_aliases(&entry.id)?;
                let normalized_aliases = normalize_search_text(&aliases);
                entry.prebuilt_excerpt = Some(context_for(
                    &aliases,
                    &normalized_aliases,
                    &entry.excerpt_clause,
                ));
            } else if entry.excerpt_field == SearchField::Headings
                && entry.prebuilt_excerpt.is_none()
            {
                if let Some(window) = index
                    .heading_excerpt_window(&entry.id, &entry.excerpt_clause)
                    .ok()
                    .flatten()
                {
                    let (window, clipped_before, clipped_after) = window;
                    let normalized = normalize_search_text(&window);
                    if normalized.contains(&entry.excerpt_clause) {
                        entry.prebuilt_excerpt = Some(context_for_projection_window(
                            &window,
                            &normalized,
                            &entry.excerpt_clause,
                            clipped_before,
                            clipped_after,
                        ));
                    }
                }
            } else if entry.excerpt_field == SearchField::Content
                && entry.prebuilt_excerpt.is_none()
            {
                entry.source_byte_offset = index
                    .source_excerpt_offset(&entry.id, &entry.excerpt_clause)
                    .ok()
                    .flatten();
            }
        }
        index.finish_excerpt_pass();
        let touched = ranked
            .iter()
            .take(limit)
            .map(|entry| entry.id.clone())
            .collect::<Vec<_>>();
        index.touch(&touched)?;
        drop(index);
        if snapshot.is_none() {
            self.remember_search_snapshot(Arc::clone(&summaries_arc), unindexed, scan_epoch);
        }
        let hits = ranked
            .into_iter()
            .take(limit)
            .map(|entry| {
                let excerpt = match entry.excerpt_field {
                    SearchField::Title => {
                        let title = entry.summary.name.as_str();
                        let normalized = normalize_search_text(title);
                        context_for(
                            title,
                            &normalized,
                            first_matching_clause(&clauses, &normalized),
                        )
                    }
                    SearchField::Aliases => entry.prebuilt_excerpt.unwrap_or_default(),
                    SearchField::Headings => entry.prebuilt_excerpt.unwrap_or_default(),
                    SearchField::Content => {
                        if let Some(excerpt) = entry.prebuilt_excerpt {
                            excerpt
                        } else if let Some(offset) = entry.source_byte_offset {
                            let text = read_source_excerpt(
                                &entry.source_path,
                                offset.source_offset,
                                &offset.removed_ranges,
                            )
                            .unwrap_or_default();
                            let normalized = normalize_search_text(&text);
                            if normalized.contains(&entry.excerpt_clause) {
                                context_for(&text, &normalized, &entry.excerpt_clause)
                            } else {
                                String::new()
                            }
                        } else {
                            String::new()
                        }
                    }
                };
                let ranking = search_ranking(
                    entry.score,
                    entry.updated_ns,
                    &entry.summary.name,
                    &entry.summary.id,
                    entry.original_position,
                );
                Ok(WorkSearchHit {
                    work_folder: entry.summary,
                    excerpt,
                    ranking,
                })
            })
            .collect::<Result<Vec<_>, CoreError>>()?;
        self.ensure_search_epoch(scan_epoch)?;
        Ok(SearchLibraryResult::Complete {
            epoch: scan_epoch,
            hits,
            metadata_hits,
        })
    }

    fn ensure_search_epoch(&self, expected_epoch: u64) -> Result<(), CoreError> {
        if self
            .search_watch_epoch
            .load(std::sync::atomic::Ordering::Acquire)
            == expected_epoch
        {
            Ok(())
        } else {
            Err(CoreError::Io(std::io::Error::other(
                SEARCH_DISCOVERY_CHANGED,
            )))
        }
    }
}

fn is_transient_search_disappearance(error: &CoreError) -> bool {
    matches!(error, CoreError::NotFound)
        || matches!(error, CoreError::Io(error) if error.kind() == std::io::ErrorKind::NotFound)
}

fn is_search_discovery_changed(error: &CoreError) -> bool {
    matches!(error, CoreError::Io(error) if error.to_string() == SEARCH_DISCOVERY_CHANGED)
}

fn read_search_source(
    summary: &WorkFolderSummary,
    path: &std::path::Path,
    _previous_key: &crate::derived_index::FileMetadataKey,
) -> Result<SearchWorkSource, CoreError> {
    for _ in 0..2 {
        let key = crate::derived_index::FileMetadataKey::read(path)?;
        if key.size > MAX_SEARCH_SOURCE_BYTES {
            let current_key = crate::derived_index::FileMetadataKey::read(path)?;
            if key == current_key {
                return Err(CoreError::TooLarge);
            }
            continue;
        }
        if key.size > MAX_SEARCH_SOURCE_BATCH_BYTES as u64 {
            let current_key = crate::derived_index::FileMetadataKey::read(path)?;
            if key == current_key {
                let fingerprint = serde_json::to_string(&current_key)
                    .map_err(|error| CoreError::Io(std::io::Error::other(error.to_string())))?;
                return Ok(SearchWorkSource {
                    work_id: summary.id.clone(),
                    title: summary.name.clone(),
                    kind: summary.kind.clone(),
                    fingerprint,
                    source: String::new(),
                    source_bytes: current_key.size,
                    source_stream_required: true,
                });
            }
            continue;
        }
        let bytes = read_regular_file_limited(path, MAX_SEARCH_SOURCE_BYTES)?;
        let source = String::from_utf8(bytes).map_err(|_| CoreError::InvalidInput)?;
        let current_key = crate::derived_index::FileMetadataKey::read(path)?;
        if key == current_key && source.len() as u64 == current_key.size {
            let fingerprint = serde_json::to_string(&current_key)
                .map_err(|error| CoreError::Io(std::io::Error::other(error.to_string())))?;
            return Ok(SearchWorkSource {
                work_id: summary.id.clone(),
                title: summary.name.clone(),
                kind: summary.kind.clone(),
                fingerprint,
                source_bytes: current_key.size,
                source_stream_required: false,
                source,
            });
        }
    }
    Err(CoreError::Io(std::io::Error::other(
        "source changed while search metadata was being read",
    )))
}

fn first_matching_clause<'a>(clauses: &'a [String], normalized_field: &str) -> &'a str {
    clauses
        .iter()
        .find(|clause| normalized_field.contains(clause.as_str()))
        .map(String::as_str)
        .unwrap_or_else(|| clauses.first().map(String::as_str).unwrap_or_default())
}

fn read_source_excerpt(
    path: &std::path::Path,
    source_byte_offset: u64,
    removed_ranges: &[(u64, u64)],
) -> Result<String, CoreError> {
    let mut file = File::open(path).map_err(CoreError::Io)?;
    file.seek(SeekFrom::Start(source_byte_offset))
        .map_err(CoreError::Io)?;
    let mut bytes = vec![0; MAX_EXCERPT_SOURCE_BYTES];
    let read = file
        .take(MAX_EXCERPT_SOURCE_BYTES as u64)
        .read(&mut bytes)
        .map_err(CoreError::Io)?;
    #[cfg(test)]
    SOURCE_EXCERPT_READ_BYTES.with(|counter| counter.set(counter.get().saturating_add(read)));
    bytes.truncate(read);
    if let Err(error) = std::str::from_utf8(&bytes) {
        bytes.truncate(error.valid_up_to());
    }
    let mut excerpt = String::from_utf8(bytes)
        .map_err(|error| CoreError::Io(std::io::Error::other(error.to_string())))?;
    project_source_excerpt(&mut excerpt, source_byte_offset, removed_ranges);
    Ok(excerpt)
}

fn project_source_excerpt(
    excerpt: &mut String,
    source_byte_offset: u64,
    removed_ranges: &[(u64, u64)],
) {
    if removed_ranges.is_empty() || excerpt.is_empty() {
        return;
    }
    let mut redacted = String::with_capacity(excerpt.len());
    let mut range_index = 0usize;
    for (relative_offset, character) in excerpt.char_indices() {
        let absolute_offset = source_byte_offset.saturating_add(relative_offset as u64);
        while removed_ranges
            .get(range_index)
            .is_some_and(|(_, to)| *to <= absolute_offset)
        {
            range_index += 1;
        }
        let hidden = removed_ranges
            .get(range_index)
            .is_some_and(|(from, to)| *from <= absolute_offset && absolute_offset < *to);
        if !hidden {
            redacted.push(character);
        }
    }
    *excerpt = redacted;
}

#[cfg(test)]
fn reset_source_excerpt_read_bytes() {
    SOURCE_EXCERPT_READ_BYTES.with(|counter| counter.set(0));
}

#[cfg(test)]
fn source_excerpt_read_bytes() -> usize {
    SOURCE_EXCERPT_READ_BYTES.with(std::cell::Cell::get)
}

fn query_clauses(query: &str) -> Vec<String> {
    let chars = query.chars().collect::<Vec<_>>();
    let mut clauses = Vec::new();
    let mut index = 0;
    while index < chars.len() {
        while index < chars.len() && is_ecmascript_whitespace(chars[index]) {
            index += 1;
        }
        if index == chars.len() {
            break;
        }
        let start = index;
        let quoted_end = if chars[index] == '"' {
            chars[index + 1..]
                .iter()
                .position(|character| *character == '"')
                .map(|offset| index + 1 + offset)
        } else {
            None
        };
        if let Some(end) = quoted_end.filter(|end| *end > index + 1) {
            let clause = chars[index + 1..end].iter().collect::<String>();
            index = end + 1;
            let normalized = normalize_search_text(&clause);
            if !normalized.is_empty() {
                clauses.push(normalized);
            }
            continue;
        }
        while index < chars.len() && !is_ecmascript_whitespace(chars[index]) {
            index += 1;
        }
        let clause = chars[start..index].iter().collect::<String>();
        let normalized = normalize_search_text(&clause);
        if !normalized.is_empty() {
            clauses.push(normalized);
        }
    }
    clauses
}

struct ContextExcerpt {
    text: String,
    prefix_marker: bool,
    suffix_marker: bool,
}

fn context_for(text: &str, normalized_text: &str, clause: &str) -> String {
    context_for_with_markers(text, normalized_text, clause).text
}

fn context_for_with_markers(text: &str, normalized_text: &str, clause: &str) -> ContextExcerpt {
    if clause.is_empty() {
        return ContextExcerpt {
            text: collapse_excerpt(text, 0, 180).0,
            prefix_marker: false,
            suffix_marker: false,
        };
    }
    let normalized_position = normalized_text.find(clause).unwrap_or_default();
    let target = normalized_text[..normalized_position]
        .chars()
        .count()
        .saturating_sub(70);
    let mut normalized_index = 0usize;
    let mut pending_space = false;
    let mut start_byte = text.len();
    for (byte_index, character) in text.char_indices() {
        if is_ecmascript_whitespace(character) {
            pending_space = true;
            continue;
        }
        if pending_space && normalized_index > 0 {
            if normalized_index >= target {
                start_byte = byte_index;
                break;
            }
            normalized_index += 1;
        }
        pending_space = false;
        let expanded = normalize_search_text(&character.to_string())
            .chars()
            .count();
        if normalized_index + expanded > target {
            start_byte = byte_index;
            break;
        }
        normalized_index += expanded;
    }
    let (snippet, has_more) = collapse_excerpt(text, start_byte, 180);
    let prefix_marker = target > 0;
    let suffix_marker = has_more;
    let prefix = if prefix_marker { "…" } else { "" };
    let suffix = if suffix_marker { "…" } else { "" };
    ContextExcerpt {
        text: format!("{prefix}{snippet}{suffix}"),
        prefix_marker,
        suffix_marker,
    }
}

fn context_for_projection_window(
    text: &str,
    normalized_text: &str,
    clause: &str,
    clipped_before: bool,
    clipped_after: bool,
) -> String {
    let mut excerpt = context_for_with_markers(text, normalized_text, clause);
    if clipped_before && !excerpt.prefix_marker {
        excerpt.text.insert(0, '…');
    }
    if clipped_after && !excerpt.suffix_marker {
        excerpt.text.push('…');
    }
    excerpt.text
}

fn context_for_overflow_text(text: &str, clause: &str) -> String {
    let Some(start) = find_normalized_search_context_offset(text, clause) else {
        return String::new();
    };
    context_for_overflow_source_offset(text, start)
}

fn context_for_overflow_match(text: &str, clause: &str) -> String {
    let Some((start, end)) = find_normalized_search_match_offsets(text, clause) else {
        return String::new();
    };
    let Some(source_match) = text.get(start..end) else {
        return String::new();
    };
    if source_match.chars().take(2049).count() > 2048 {
        let (snippet, has_more) = collapse_excerpt(source_match, 0, 180);
        let prefix = if start > 0 { "…" } else { "" };
        let suffix = if has_more || end < text.len() {
            "…"
        } else {
            ""
        };
        return format!("{prefix}{snippet}{suffix}");
    }
    context_for_overflow_source_offset(text, start)
}

fn context_for_overflow_source_offset(text: &str, mut start: usize) -> String {
    while !text.is_char_boundary(start) {
        start -= 1;
    }
    let mut end = start;
    for character in text[start..].chars().take(2048) {
        end += character.len_utf8();
    }
    let snippet_source = &text[start..end];
    let (snippet, has_more) = collapse_excerpt(snippet_source, 0, 180);
    let prefix = if start > 0 { "…" } else { "" };
    let suffix = if has_more || end < text.len() {
        "…"
    } else {
        ""
    };
    format!("{prefix}{snippet}{suffix}")
}

fn collapse_excerpt(text: &str, start_byte: usize, limit: usize) -> (String, bool) {
    let mut snippet = String::new();
    let mut pending_space = false;
    let mut characters = text.get(start_byte..).unwrap_or(text).chars().peekable();
    while let Some(character) = characters.next() {
        if is_ecmascript_whitespace(character) {
            pending_space = !snippet.is_empty();
            continue;
        }
        if pending_space && snippet.chars().count() < limit {
            snippet.push(' ');
        }
        pending_space = false;
        if snippet.chars().count() >= limit {
            return (snippet, true);
        }
        snippet.push(character);
        if snippet.chars().count() >= limit {
            let has_more = characters.any(|rest| !is_ecmascript_whitespace(rest));
            return (snippet, has_more);
        }
    }
    (snippet, false)
}

fn compare_id_desc(left: &RankedHit, right: &RankedHit) -> Ordering {
    right.id.cmp(&left.id)
}

fn field_bit(field: SearchField) -> u8 {
    match field {
        SearchField::Title => 1,
        SearchField::Aliases => 2,
        SearchField::Headings => 4,
        SearchField::Content => 8,
    }
}

fn field_from_mask(mask: u8) -> SearchField {
    if mask & field_bit(SearchField::Title) != 0 {
        SearchField::Title
    } else if mask & field_bit(SearchField::Aliases) != 0 {
        SearchField::Aliases
    } else if mask & field_bit(SearchField::Headings) != 0 {
        SearchField::Headings
    } else {
        SearchField::Content
    }
}

fn most_frequent_field(fields: &[SearchField]) -> SearchField {
    fields
        .iter()
        .copied()
        .max_by_key(|field| {
            (
                fields.iter().filter(|matched| **matched == *field).count(),
                field.weight(),
            )
        })
        .expect("non-empty clauses produce at least one field match")
}

#[cfg(test)]
fn rank_fields(
    title: &str,
    fields: &SearchFields,
    clauses: &[String],
) -> Option<(i64, SearchField)> {
    let matched_fields = field_matches_for_clauses(title, fields, clauses)?;
    let score = matched_fields.iter().map(|field| field.weight()).sum();
    Some((score, most_frequent_field(&matched_fields)))
}

fn field_matches_for_clauses(
    title: &str,
    fields: &SearchFields,
    clauses: &[String],
) -> Option<Vec<SearchField>> {
    let normalized_title = normalize_search_text(title);
    let mut matched = vec![None; clauses.len()];
    for (index, clause) in clauses.iter().enumerate() {
        if normalized_title.contains(clause) {
            matched[index] = Some(SearchField::Title);
        }
    }

    let unresolved = matched
        .iter()
        .enumerate()
        .filter_map(|(index, field)| field.is_none().then_some(index))
        .collect::<Vec<_>>();
    if !unresolved.is_empty() {
        let aliases = format!("{} {}", title, fields.aliases);
        let (normalized_aliases, aliases_overflow) =
            crate::derived_index::normalize_search_text_bounded(
                &aliases,
                crate::derived_index::MAX_NORMALIZED_SEARCH_BYTES,
            );
        let overflow_matches = if aliases_overflow {
            find_normalized_search_offsets_for_clauses(
                &aliases,
                &unresolved
                    .iter()
                    .map(|index| clauses[*index].clone())
                    .collect::<Vec<_>>(),
                70,
            )
        } else {
            HashMap::new()
        };
        for index in unresolved {
            let clause = &clauses[index];
            let matches = if aliases_overflow {
                overflow_matches.contains_key(clause)
            } else {
                normalized_aliases.contains(clause)
            };
            if matches {
                matched[index] = Some(SearchField::Aliases);
            }
        }
    }

    for (field, overflow, normalized) in [
        (
            SearchField::Headings,
            fields.headings_overflow,
            &fields.normalized_headings,
        ),
        (
            SearchField::Content,
            fields.source_overflow,
            &fields.normalized_source,
        ),
    ] {
        let unresolved = matched
            .iter()
            .enumerate()
            .filter_map(|(index, existing)| existing.is_none().then_some(index))
            .collect::<Vec<_>>();
        if unresolved.is_empty() {
            break;
        }
        let overflow_matches = if overflow {
            let source = if field == SearchField::Headings {
                fields.headings.as_ref()
            } else {
                fields.source.as_ref()
            };
            find_normalized_search_offsets_for_clauses(
                source,
                &unresolved
                    .iter()
                    .map(|index| clauses[*index].clone())
                    .collect::<Vec<_>>(),
                70,
            )
        } else {
            HashMap::new()
        };
        for index in unresolved {
            let clause = &clauses[index];
            let matches = if overflow {
                overflow_matches.contains_key(clause)
            } else {
                normalized.contains(clause)
            };
            if matches {
                matched[index] = Some(field);
            }
        }
    }

    matched.into_iter().collect()
}

fn partial_hit_from_fields(
    summary: &WorkFolderSummary,
    fields: &SearchFields,
    clauses: &[String],
    updated_ns: u128,
    original_position: usize,
) -> Option<WorkSearchHit> {
    let matched_fields = field_matches_for_clauses(&summary.name, fields, clauses)?;
    let score = matched_fields.iter().map(|field| field.weight()).sum();
    let matched_field = most_frequent_field(&matched_fields);
    let normalized_title = normalize_search_text(&summary.name);
    let excerpt_clause = matched_fields
        .iter()
        .zip(clauses)
        .find(|(field, _)| **field == matched_field)
        .map(|(_, clause)| clause.clone())
        .unwrap_or_else(|| clauses.first().cloned().unwrap_or_default());
    let excerpt = match matched_field {
        SearchField::Title => context_for(&summary.name, &normalized_title, &excerpt_clause),
        SearchField::Aliases => {
            let aliases = format!("{} {}", summary.name, fields.aliases);
            context_for_overflow_text(&aliases, &excerpt_clause)
        }
        SearchField::Headings if fields.headings_overflow => {
            context_for_overflow_match(&fields.headings, &excerpt_clause)
        }
        SearchField::Headings => context_for(
            &fields.headings,
            &fields.normalized_headings,
            &excerpt_clause,
        ),
        SearchField::Content if fields.source_overflow => {
            context_for_overflow_match(&fields.source, &excerpt_clause)
        }
        SearchField::Content => {
            context_for(&fields.source, &fields.normalized_source, &excerpt_clause)
        }
    };
    Some(WorkSearchHit {
        work_folder: summary.clone(),
        excerpt,
        ranking: search_ranking(
            score,
            updated_ns,
            &summary.name,
            &summary.id,
            original_position,
        ),
    })
}

fn search_ranking(
    score: i64,
    updated_ns: u128,
    title: &str,
    id: &str,
    original_position: usize,
) -> SearchRanking {
    SearchRanking {
        score,
        updated_ns: updated_ns.to_string(),
        title_sort_key: hex::encode(lowercase_unicode(title)),
        id_sort_key: hex::encode(id),
        original_position,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::consts::MAX_SOURCE_BYTES;
    use crate::types::SearchHeadingOffsetCheckpoint;
    use std::collections::HashMap;
    use std::fs;

    #[test]
    fn bounded_source_excerpt_projects_removed_comment_bytes() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("document.md");
        let source = "α visible<!-- private comment -->tail";
        fs::write(&path, source).unwrap();
        let from = source.find("<!--").unwrap() as u64;
        let to = (source.find("-->").unwrap() + 3) as u64;

        let excerpt = read_source_excerpt(&path, 0, &[(from, to)]).unwrap();

        assert_eq!(excerpt, "α visibletail");
        assert!(!excerpt.contains("private"));
    }

    fn add_work(library: &Library, name: &str, source: &str) -> String {
        let work = library.create_work_folder(name, "document").unwrap();
        library
            .save_source(&work.id, source, &work.content_hash)
            .unwrap();
        work.id
    }

    fn open_persistent_library(root: &tempfile::TempDir) -> Library {
        let library_root = root.path().join("portable-library");
        fs::create_dir_all(&library_root).unwrap();
        let cache_file = root.path().join("cache/library-index.json");
        Library::open_with_cache(library_root, Some(cache_file)).unwrap()
    }

    fn search_with_shared_metadata(
        library: &Library,
        query: &str,
        headings_by_id: &HashMap<String, Vec<(String, u64)>>,
        aliases_by_id: &HashMap<String, Vec<String>>,
    ) -> Vec<WorkSearchHit> {
        let mut metadata_by_id = HashMap::<String, SearchWorkMetadata>::new();
        let mut partial_hits = Vec::new();
        loop {
            let metadata = metadata_by_id.values().cloned().collect::<Vec<_>>();
            match library
                .search_work_folders_with_metadata(query, 30, &metadata)
                .unwrap()
            {
                SearchLibraryResult::Complete {
                    hits,
                    metadata_hits,
                    ..
                } => {
                    partial_hits.extend(metadata_hits);
                    return merge_search_hits(hits, partial_hits, 30);
                }
                SearchLibraryResult::NeedsMetadata {
                    works,
                    metadata_hits,
                    ..
                } => {
                    partial_hits.extend(metadata_hits);
                    for work in works {
                        let heading_lines = headings_by_id
                            .get(&work.work_id)
                            .into_iter()
                            .flatten()
                            .cloned()
                            .collect::<Vec<_>>();
                        let mut heading_text = String::new();
                        let mut heading_checkpoints =
                            Vec::with_capacity(work.source.len() / (16 * 1024) + 1);
                        let mut next_source_checkpoint = 16 * 1024;
                        for (line, source_offset) in heading_lines {
                            if !heading_text.is_empty() {
                                heading_text.push('\n');
                            }
                            if heading_checkpoints.is_empty()
                                || source_offset >= next_source_checkpoint
                            {
                                heading_checkpoints.push(SearchHeadingOffsetCheckpoint {
                                    heading_text_offset: heading_text.len() as u64,
                                    source_offset,
                                });
                                next_source_checkpoint =
                                    (source_offset / (16 * 1024) + 1) * (16 * 1024);
                            }
                            heading_text.push_str(&line);
                        }
                        let aliases = aliases_by_id
                            .get(&work.work_id)
                            .cloned()
                            .unwrap_or_default();
                        metadata_by_id.insert(
                            work.work_id.clone(),
                            SearchWorkMetadata {
                                work_id: work.work_id,
                                fingerprint: work.fingerprint,
                                heading_text,
                                heading_checkpoints,
                                source_removed_ranges: Vec::new(),
                                comment_projection_complete: !work.source.contains("<!--"),
                                aliases,
                            },
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn needs_metadata_uses_camel_case_for_host_batch_replay() {
        let value = serde_json::to_value(SearchLibraryResult::NeedsMetadata {
            epoch: 0,
            works: Vec::new(),
            include_prior_metadata: true,
            next_cursor: 4,
            metadata_hits: Vec::new(),
        })
        .unwrap();
        assert_eq!(value["status"], "needs_metadata");
        assert_eq!(value["includePriorMetadata"], true);
        assert_eq!(value["nextCursor"], 4);
        assert!(value.get("include_prior_metadata").is_none());
    }

    #[test]
    fn search_ranking_matches_host_weights_clauses_phrases_and_contexts() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let content = add_work(&library, "General Notes", "# Section\n\nRankTerm here");
        let heading = add_work(&library, "Outline", "# RankTerm\n\nBody");
        let title = add_work(&library, "RankTerm Guide", "# Details\n\nBody");

        let hits = search_with_shared_metadata(
            &library,
            "RankTerm",
            &HashMap::from([(heading.clone(), vec![("# RankTerm".to_owned(), 0)])]),
            &HashMap::new(),
        );
        assert_eq!(
            hits.iter()
                .map(|hit| hit.work_folder.id.as_str())
                .collect::<Vec<_>>(),
            [title, heading, content]
        );
        assert_eq!(hits[0].excerpt, "RankTerm Guide");
        assert!(hits[1].excerpt.contains("RankTerm"));
        assert!(hits[2].excerpt.contains("RankTerm"));

        let phrase_id = add_work(
            &library,
            "Survey Notes",
            "# Survey\n\nA memorable\nphrase from field research.",
        );
        let phrase = library
            .search_work_folders("\"memorable phrase\"", 30)
            .unwrap();
        assert_eq!(phrase[0].work_folder.id, phrase_id);
        assert!(phrase[0].excerpt.contains("memorable phrase"));
    }

    #[test]
    fn portable_alias_matches_rank_above_headings_and_keep_alias_context() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let source = "# PortableAliasNeedle\n\nBody";
        let id = add_work(&library, "Current title", source);
        let hits = search_with_shared_metadata(
            &library,
            "PortableAliasNeedle",
            &HashMap::from([(id.clone(), vec![("# PortableAliasNeedle".to_owned(), 0)])]),
            &HashMap::from([(id.clone(), vec!["PortableAliasNeedle".to_owned()])]),
        );

        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].work_folder.id, id);
        assert!(hits[0].excerpt.contains("PortableAliasNeedle"));
        let fields = crate::derived_index::build_search_fields(
            source.to_owned(),
            "# PortableAliasNeedle",
            &[SearchHeadingOffsetCheckpoint {
                heading_text_offset: 0,
                source_offset: 0,
            }],
            &["PortableAliasNeedle".to_owned()],
        );
        assert_eq!(
            rank_fields("Current title", &fields, &["portablealiasneedle".into()]),
            Some((SearchField::Aliases.weight(), SearchField::Aliases))
        );
    }

    #[test]
    fn evicted_live_works_are_source_scanned_and_keep_their_search_hits() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        library.enable_watching().unwrap();
        let evicted = add_work(
            &library,
            "A evicted",
            "# Notes\n\nEvictionNeedle appears here",
        );
        add_work(
            &library,
            "Z replacement",
            "# Notes\n\nOther replacement body",
        );
        let first = library.search_work_folders("EvictionNeedle", 30).unwrap();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].work_folder.id, evicted);
        assert!(library.cached_search_snapshot().is_some());
        let full_scans_before_eviction = library
            .search_full_scan_count
            .load(std::sync::atomic::Ordering::Acquire);

        // A warm summary snapshot starts with the scan cursor at the end. A
        // bounded index eviction must still discover the omitted earlier row.
        library
            .search_index
            .lock()
            .unwrap()
            .remove_work_for_fallback(&evicted);

        let results = library.search_work_folders("EvictionNeedle", 30).unwrap();

        assert_eq!(results.len(), 1);
        assert_eq!(results[0].work_folder.id, evicted);
        assert!(results[0].excerpt.contains("EvictionNeedle"));
        assert_eq!(
            library
                .search_full_scan_count
                .load(std::sync::atomic::Ordering::Acquire),
            full_scans_before_eviction
        );
    }

    #[test]
    fn large_content_excerpt_reads_only_a_bounded_source_slice() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let source = format!(
            "# Large source\n\n{}RÉSUMÉ NeedleTail\n",
            "évidence ".repeat(220_000)
        );
        let id = add_work(&library, "Large indexed source", &source);

        let results = library.search_work_folders("needletail", 30).unwrap();

        assert_eq!(results[0].work_folder.id, id);
        assert!(results[0].excerpt.contains("NeedleTail"));
        assert!(results[0].excerpt.len() < 240);
    }

    #[test]
    fn bounded_content_excerpt_keeps_a_match_after_a_long_collapsed_whitespace_run() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let source = format!("needle{}tail", " ".repeat(64 * 1024));
        let id = add_work(&library, "Whitespace excerpt", &source);

        let results = library.search_work_folders("tail", 30).unwrap();

        assert_eq!(results[0].work_folder.id, id);
        assert!(results[0].excerpt.contains("tail"));
        assert!(results[0].excerpt.len() < 240);
    }

    #[test]
    fn legacy_source_above_the_authoring_limit_remains_searchable() {
        use std::io::Write as _;

        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let work = library
            .create_work_folder("Legacy oversized source", "document")
            .unwrap();
        let summary = library
            .list_work_folders()
            .unwrap()
            .into_iter()
            .find(|summary| summary.id == work.id)
            .unwrap();
        let source_path = PathBuf::from(summary.path).join(summary.source_file);
        let mut file = File::create(source_path).unwrap();
        let filler = vec![b'x'; 1024 * 1024];
        for _ in 0..=(MAX_SOURCE_BYTES / filler.len()) {
            file.write_all(&filler).unwrap();
        }
        file.write_all(b"\nLegacyOverLimitSearchNeedle\n").unwrap();
        drop(file);

        let results = library
            .search_work_folders("LegacyOverLimitSearchNeedle", 30)
            .unwrap();

        assert_eq!(results.len(), 1);
        assert_eq!(results[0].work_folder.id, work.id);
        assert!(results[0].excerpt.contains("LegacyOverLimitSearchNeedle"));
    }

    #[test]
    fn sources_above_search_ceiling_are_excluded_without_blocking_healthy_results() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let healthy_id = add_work(&library, "Meeting notes", "# Quarterly Review");
        let work = library
            .create_work_folder("Quarterly Review", "document")
            .unwrap();
        let source_path = library.record(&work.id).unwrap().source_path;
        let previous_key = crate::derived_index::FileMetadataKey::read(&source_path).unwrap();
        File::create(&source_path)
            .unwrap()
            .set_len(MAX_SEARCH_SOURCE_BYTES + 1)
            .unwrap();
        let summary = library
            .list_work_folders()
            .unwrap()
            .into_iter()
            .find(|summary| summary.id == work.id)
            .unwrap();
        assert!(matches!(
            read_search_source(&summary, &source_path, &previous_key),
            Err(CoreError::TooLarge)
        ));

        let results = library.search_work_folders("Quarterly Review", 30).unwrap();

        assert_eq!(results.len(), 1);
        assert_eq!(results[0].work_folder.id, healthy_id);
        assert!(results[0].excerpt.contains("Quarterly Review"));
        assert!(results.iter().all(|hit| hit.work_folder.id != work.id));
    }

    #[test]
    fn normalized_content_overflow_keeps_suffix_matches_and_excerpts() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        // U+FDFA expands elevenfold under compatibility normalization, pushing
        // the derived text beyond its 64 MiB cap while leaving the source small.
        let source = format!(
            "{}\nOverflowNeedleTail{}Tail",
            "ﷺ".repeat(2_100_000),
            "\u{2003}".repeat(700)
        );
        let id = add_work(&library, "Overflow source", &source);

        let results = library
            .search_work_folders("OverflowNeedleTail", 30)
            .unwrap();

        assert_eq!(results.len(), 1);
        assert_eq!(results[0].work_folder.id, id);
        assert_eq!(results[0].excerpt, "…OverflowNeedleTail Tail");
        assert!(results[0].excerpt.contains("OverflowNeedleTail"));
        assert!(results[0].excerpt.starts_with('…'));
        assert!(results[0].excerpt.len() < 240);
    }

    #[test]
    fn heading_excerpt_uses_the_heading_occurrence_after_large_body_text() {
        let root = tempfile::tempdir().unwrap();
        let library = open_persistent_library(&root);
        let source = format!(
            "# Intro\n\nneedle in body\n\n{}\n\n# Needle in heading\n",
            "body filler ".repeat(4_000)
        );
        let id = add_work(&library, "Heading excerpt", &source);

        let results = search_with_shared_metadata(
            &library,
            "needle",
            &HashMap::from([(
                id.clone(),
                vec![(
                    "# Needle in heading".to_owned(),
                    source.find("# Needle in heading").unwrap() as u64,
                )],
            )]),
            &HashMap::new(),
        );

        assert_eq!(results[0].work_folder.id, id);
        assert!(results[0].excerpt.contains("Needle in heading"));
        assert!(!results[0].excerpt.contains("needle in body"));

        drop(library);
        let library = open_persistent_library(&root);
        reset_source_excerpt_read_bytes();
        let warm = library
            .search_work_folders_with_metadata("needle", 30, &[])
            .unwrap();
        let SearchLibraryResult::Complete { hits, .. } = warm else {
            panic!("a warm heading index should not request source metadata");
        };
        assert_eq!(hits[0].work_folder.id, id);
        assert_eq!(hits[0].excerpt, results[0].excerpt);
        assert!(hits[0].excerpt.contains("Needle in heading"));
        assert!(!hits[0].excerpt.contains("needle in body"));
        assert_eq!(source_excerpt_read_bytes(), 0);
    }

    #[test]
    fn warm_restart_excerpts_use_the_shared_heading_projection() {
        let root = tempfile::tempdir().unwrap();
        let library = open_persistent_library(&root);
        let source = "~~~markdown\n# RawFenceHeadingNeedle\n~~~\n# Visible source heading\n";
        let id = add_work(&library, "Projection source", source);
        let worker_projection = "# ﬃWorkerProjectionNeedle café";
        let headings = HashMap::from([(id.clone(), vec![(worker_projection.to_owned(), 0)])]);

        let initial = search_with_shared_metadata(
            &library,
            "ffiworkerprojectionneedle",
            &headings,
            &HashMap::new(),
        );
        assert_eq!(initial[0].work_folder.id, id);
        assert!(initial[0].excerpt.contains("ﬃWorkerProjectionNeedle"));
        assert!(!initial[0].excerpt.contains("RawFenceHeadingNeedle"));

        drop(library);
        let reopened = open_persistent_library(&root);
        reset_source_excerpt_read_bytes();
        let result = reopened
            .search_work_folders_with_metadata("ffiworkerprojectionneedle", 30, &[])
            .unwrap();
        let SearchLibraryResult::Complete { hits, .. } = result else {
            panic!("a warm heading index should not request source metadata");
        };

        assert_eq!(hits[0].work_folder.id, id);
        assert_eq!(hits[0].excerpt, initial[0].excerpt);
        assert!(hits[0].excerpt.contains("ﬃWorkerProjectionNeedle"));
        assert!(!hits[0].excerpt.contains("RawFenceHeadingNeedle"));
        assert_eq!(source_excerpt_read_bytes(), 0);
    }

    #[test]
    fn warm_projection_offset_after_a_long_body_gap_preserves_exact_context() {
        let root = tempfile::tempdir().unwrap();
        let library = open_persistent_library(&root);
        let first_heading = format!("# {}", "Earlier heading context ".repeat(5));
        let target_heading = format!("# {}CheckpointGapNeedle", "x".repeat(100));
        let source = format!(
            "{first_heading}\n\n{}\n\n{target_heading}\n",
            "body filler ".repeat(2_000)
        );
        let id = add_work(&library, "Checkpoint context", &source);
        let headings = vec![
            (first_heading, 0),
            (
                target_heading.clone(),
                source.find(&target_heading).unwrap() as u64,
            ),
        ];
        let initial = search_with_shared_metadata(
            &library,
            "checkpointgapneedle",
            &HashMap::from([(id.clone(), headings)]),
            &HashMap::new(),
        );
        assert_eq!(initial[0].work_folder.id, id);

        drop(library);
        let reopened = open_persistent_library(&root);
        reset_source_excerpt_read_bytes();
        let result = reopened
            .search_work_folders_with_metadata("checkpointgapneedle", 30, &[])
            .unwrap();
        let SearchLibraryResult::Complete { hits, .. } = result else {
            panic!("a warm heading index should not request source metadata");
        };

        assert_eq!(hits[0].work_folder.id, id);
        assert_eq!(hits[0].excerpt, initial[0].excerpt);
        assert_eq!(source_excerpt_read_bytes(), 0);
    }

    #[test]
    fn heading_excerpt_excludes_short_body_gaps_between_headings() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let source =
            "# Overview\nbody text that must not appear in a heading excerpt\n# Needle heading\n";
        let id = add_work(&library, "Short gap heading", source);
        let headings = vec![
            (
                "# Overview".to_owned(),
                source.find("# Overview").unwrap() as u64,
            ),
            (
                "# Needle heading".to_owned(),
                source.find("# Needle heading").unwrap() as u64,
            ),
        ];
        let results = search_with_shared_metadata(
            &library,
            "needle",
            &HashMap::from([(id.clone(), headings)]),
            &HashMap::new(),
        );

        assert_eq!(results.len(), 1);
        assert!(results[0].excerpt.contains("Needle heading"));
        assert!(!results[0].excerpt.contains("body text"));
    }

    #[test]
    fn indexed_heading_excerpt_uses_a_bounded_projection_without_reading_source() {
        let root = tempfile::tempdir().unwrap();
        let library = open_persistent_library(&root);
        let mut source = String::new();
        let mut headings = Vec::with_capacity(180_001);
        for index in 0..180_000 {
            let line = if index == 179_999 {
                "# UniqueTailHeadingNeedle"
            } else {
                "# Repeated heading"
            };
            headings.push((line.to_owned(), source.len() as u64));
            source.push_str(line);
            source.push('\n');
        }
        let id = add_work(&library, "Large heading projection", &source);

        let initial = search_with_shared_metadata(
            &library,
            "uniquetailheadingneedle",
            &HashMap::from([(id.clone(), headings)]),
            &HashMap::new(),
        );
        assert_eq!(initial[0].work_folder.id, id);

        drop(library);
        let library = open_persistent_library(&root);
        reset_source_excerpt_read_bytes();
        let result = library
            .search_work_folders_with_metadata("uniquetailheadingneedle", 30, &[])
            .unwrap();
        let SearchLibraryResult::Complete { hits, .. } = result else {
            panic!("a warm heading index should not request source metadata");
        };

        assert_eq!(hits[0].work_folder.id, id);
        assert_eq!(hits[0].excerpt, initial[0].excerpt);
        assert!(hits[0].excerpt.contains("UniqueTailHeadingNeedle"));
        assert!(hits[0].excerpt.starts_with('…'));
        assert_eq!(source_excerpt_read_bytes(), 0);
    }

    #[test]
    fn fenced_code_headings_rank_as_content_not_headings() {
        let fields = crate::derived_index::build_search_fields(
            "```markdown\n# HiddenNeedle\n```\n\n# VisibleSection\n".to_owned(),
            "# VisibleSection",
            &[SearchHeadingOffsetCheckpoint {
                heading_text_offset: 0,
                source_offset: 32,
            }],
            &[],
        );

        assert_eq!(
            rank_fields("Code sample", &fields, &["hiddenneedle".into()]),
            Some((SearchField::Content.weight(), SearchField::Content))
        );
        assert_eq!(
            rank_fields("Code sample", &fields, &["visiblesection".into()]),
            Some((SearchField::Headings.weight(), SearchField::Headings))
        );
    }

    #[test]
    fn context_uses_first_query_clause_present_in_the_selected_field() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let gap = "far away ".repeat(24);
        let source = format!("# Notes\n\nAlpha {gap}Beta Gamma");
        let id = add_work(&library, "Alpha Term", &source);

        let result = library.search_work_folders("Alpha Beta Gamma", 30).unwrap();

        assert_eq!(result[0].work_folder.id, id);
        assert!(result[0].excerpt.contains("Alpha"));
        assert!(!result[0].excerpt.contains("Beta"));
    }

    #[test]
    fn bounded_projection_context_tracks_markers_separately_from_real_ellipses() {
        let text = "…needle…";
        let normalized = normalize_search_text(text);

        let excerpt = context_for_projection_window(text, &normalized, "needle", true, true);

        assert_eq!(excerpt, "……needle……");
    }

    #[test]
    fn quoted_search_clauses_trim_boundary_whitespace() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let id = add_work(&library, "Alphabet Notes", "# Notes\n\nBody");

        let result = library.search_work_folders("\" alpha \"", 30).unwrap();

        assert_eq!(result[0].work_folder.id, id);
    }

    #[test]
    fn quoted_search_uses_ecmascript_whitespace_for_bom_but_not_nel() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let bom_id = add_work(&library, "BOM Source", "alpha beta");
        add_work(&library, "NEL Source", "alpha\u{0085}beta");

        let bom = library
            .search_work_folders("\"alpha\u{feff}beta\"", 30)
            .unwrap();
        assert_eq!(bom.len(), 1);
        assert_eq!(bom[0].work_folder.id, bom_id);

        let phrase = library.search_work_folders("\"alpha beta\"", 30).unwrap();
        assert_eq!(phrase.len(), 1);
        assert_eq!(phrase[0].work_folder.id, bom_id);
    }

    #[test]
    fn query_length_and_clause_count_are_bounded_like_the_web_host() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        add_work(&library, "Many terms", "# Source");

        assert!(
            library
                .search_work_folders(&"x".repeat(MAX_QUERY_CHARS + 1), 30)
                .unwrap()
                .is_empty()
        );
        let too_many_clauses = (1..=MAX_QUERY_CLAUSES + 1)
            .map(|index| format!("term{index}"))
            .collect::<Vec<_>>()
            .join(" ");
        assert!(
            library
                .search_work_folders(&too_many_clauses, 30)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn normalization_matches_contextual_greek_final_sigma_case_mapping() {
        assert_eq!(normalize_search_text("ΟΣ"), "ος");
        assert_eq!(normalize_search_text("ΟΣΑ"), "οσα");
        assert_eq!(normalize_search_text("ΟΣ'"), "ος'");
        assert_eq!(normalize_search_text("ΟΣ:Α"), "οσ:α");

        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let id = add_work(&library, "Greek source", "ΟΣ");
        assert_eq!(
            library.search_work_folders("ος", 30).unwrap()[0]
                .work_folder
                .id,
            id
        );
        assert!(library.search_work_folders("οσ", 30).unwrap().is_empty());
    }

    #[test]
    fn case_ignorable_characters_keep_their_order_after_pending_sigma() {
        use crate::derived_index::is_case_ignorable;

        assert!(is_case_ignorable(':'));
        assert!(is_case_ignorable('\u{02b0}'));
        assert!(!is_case_ignorable('A'));
        assert_eq!(normalize_search_text("AΣ'B"), "aσ'b");
        assert_eq!(normalize_search_text("AΣ:B"), "aσ:b");
    }

    #[test]
    fn excerpts_map_expansions_and_ecmascript_whitespace_and_avoid_false_suffixes() {
        let exact = "a".repeat(180);
        let normalized_exact = normalize_search_text(&exact);
        assert_eq!(context_for(&exact, &normalized_exact, "a"), exact);

        let expanded = format!("{} Needle", "ﬃ".repeat(100));
        let normalized_expanded = normalize_search_text(&expanded);
        assert!(context_for(&expanded, &normalized_expanded, "needle").contains("Needle"));

        assert_eq!(
            collapse_excerpt("alpha\u{feff}beta", 0, 180).0,
            "alpha beta"
        );
        assert_eq!(
            collapse_excerpt("alpha\u{0085}beta", 0, 180).0,
            "alpha\u{0085}beta"
        );
    }

    #[test]
    fn id_ties_use_full_lexical_order_for_uuid_ids() {
        let make_hit = |id: &str| RankedHit {
            summary: WorkFolderSummary {
                id: id.into(),
                name: String::new(),
                path: String::new(),
                modified_ms: 0,
                preview_version: String::new(),
                source_file: String::new(),
                kind: "document".into(),
                warnings: Vec::new(),
            },
            source_path: PathBuf::new(),
            excerpt_field: SearchField::Title,
            score: 0,
            updated_ns: 0,
            title_lower: String::new(),
            id: id.into(),
            original_position: 0,
            excerpt_clause: String::new(),
            source_byte_offset: None,
            prebuilt_excerpt: None,
        };

        assert_eq!(
            compare_id_desc(&make_hit("20000000-0000"), &make_hit("10000000-0000")),
            Ordering::Less
        );
        assert_eq!(
            compare_id_desc(&make_hit("a0000000-0000"), &make_hit("20000000-0000")),
            Ordering::Less
        );
        assert_eq!(
            compare_id_desc(&make_hit("20000000-0000"), &make_hit("20000000-0000")),
            Ordering::Equal
        );
    }

    #[test]
    fn ranking_uses_submillisecond_source_mtime_before_title() {
        let make_hit = |name: &str, updated_ns: u128| RankedHit {
            summary: WorkFolderSummary {
                id: name.into(),
                name: name.into(),
                path: String::new(),
                modified_ms: updated_ns / 1_000_000,
                preview_version: String::new(),
                source_file: String::new(),
                kind: "document".into(),
                warnings: Vec::new(),
            },
            source_path: PathBuf::new(),
            excerpt_field: SearchField::Title,
            score: 100,
            updated_ns,
            title_lower: name.to_lowercase(),
            id: name.into(),
            original_position: 0,
            excerpt_clause: String::new(),
            source_byte_offset: None,
            prebuilt_excerpt: None,
        };

        let later = make_hit("z later", 1_999_999);
        let earlier = make_hit("a earlier", 1_000_001);
        assert_eq!(later.summary.modified_ms, earlier.summary.modified_ms);
        assert_eq!(ranked_hit_order(&later, &earlier), Ordering::Less);
    }

    #[test]
    fn search_normalizes_diacritics_requires_all_clauses_and_caps_results() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let id = add_work(
            &library,
            "Café au Lait Report",
            "# Résumé\n\nNotes from Zürich",
        );
        assert_eq!(
            library
                .search_work_folders("cafe resume zurich", 30)
                .unwrap()[0]
                .work_folder
                .id,
            id
        );
        assert!(
            library
                .search_work_folders("cafe missing", 30)
                .unwrap()
                .is_empty()
        );

        for number in 0..35 {
            let source = format!("# Source\n\nCommonKeyword {number}");
            add_work(&library, &format!("Batch Document {number}"), &source);
        }
        assert_eq!(
            library
                .search_work_folders("CommonKeyword", 100)
                .unwrap()
                .len(),
            MAX_LIMIT
        );
    }

    #[test]
    fn shared_comment_projection_controls_desktop_search_and_excerpts() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let source = "# Visible <!-- secretheadingneedle --> section\n\nVisible<!-- secretbodyneedle -->Tail";
        let work_id = add_work(&library, "Projected comments", source);
        let SearchLibraryResult::NeedsMetadata { works, .. } = library
            .search_work_folders_with_metadata("secretbodyneedle", 30, &[])
            .unwrap()
        else {
            panic!("a cold work needs shared projection metadata");
        };
        let work = works
            .into_iter()
            .find(|work| work.work_id == work_id)
            .unwrap();
        let comment_range = |needle: &str| {
            let marker = source.find(needle).unwrap();
            let start = source[..marker].rfind("<!--").unwrap();
            let end = source[start..]
                .find("-->")
                .map(|offset| start + offset + 3)
                .unwrap();
            crate::types::SearchSourceRange {
                from: source[..start].chars().count() as u64,
                to: source[..end].chars().count() as u64,
            }
        };
        let metadata = SearchWorkMetadata {
            work_id: work.work_id,
            fingerprint: work.fingerprint,
            heading_text: "# Visible section".into(),
            heading_checkpoints: vec![SearchHeadingOffsetCheckpoint {
                heading_text_offset: 0,
                source_offset: 0,
            }],
            source_removed_ranges: vec![
                comment_range("secretheadingneedle"),
                comment_range("secretbodyneedle"),
            ],
            comment_projection_complete: true,
            aliases: Vec::new(),
        };

        let indexed = library
            .search_work_folders_with_metadata(
                "secretbodyneedle",
                30,
                std::slice::from_ref(&metadata),
            )
            .unwrap();
        assert!(matches!(indexed, SearchLibraryResult::Complete { .. }));
        let SearchLibraryResult::Complete { hits, .. } = library
            .search_work_folders_with_metadata("secretheadingneedle", 30, &[metadata])
            .unwrap()
        else {
            panic!("a warm index completes without requesting projection metadata");
        };
        assert!(hits.is_empty());

        let visible = library
            .search_work_folders_with_metadata("visibletail", 30, &[])
            .unwrap();
        let SearchLibraryResult::Complete { hits, .. } = visible else {
            panic!("the projected source should be searchable from the warm index");
        };
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].work_folder.id, work_id);
        assert!(hits[0].excerpt.to_lowercase().contains("visibletail"));
        assert!(!hits[0].excerpt.contains("secretbodyneedle"));
    }

    #[test]
    fn search_strips_decomposed_spacing_marks_like_the_web_host() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let id = add_work(&library, "Indic text", "# Indic\n\nकि");

        assert_eq!(
            library.search_work_folders("क", 30).unwrap()[0]
                .work_folder
                .id,
            id
        );
        assert_eq!(
            library.search_work_folders("कि", 30).unwrap()[0]
                .work_folder
                .id,
            id
        );
    }

    #[test]
    fn search_index_refreshes_after_external_source_changes() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let work = library.create_work_folder("Mutable", "document").unwrap();
        assert!(
            library
                .search_work_folders("beforetoken", 30)
                .unwrap()
                .is_empty()
        );
        let source_path = root.path().join("Mutable").join("document.md");
        fs::write(source_path, "# Mutable\n\naftertoken").unwrap();
        assert!(
            library
                .search_work_folders("beforetoken", 30)
                .unwrap()
                .is_empty()
        );
        let found = library.search_work_folders("aftertoken", 30).unwrap();
        assert_eq!(found[0].work_folder.id, work.id);
    }

    #[test]
    fn corrupted_search_sidecar_is_discarded_and_rebuilt() {
        let root = tempfile::tempdir().unwrap();
        let library_root = root.path().join("portable-library");
        fs::create_dir(&library_root).unwrap();
        let cache_file = root.path().join("derived/library-index.json");
        let library = Library::open_with_cache(&library_root, Some(cache_file.clone())).unwrap();
        let work_id = add_work(
            &library,
            "Integrity",
            "# Integrity\n\nneedle-survives-cache-tampering",
        );
        assert_eq!(
            library
                .search_work_folders("needle-survives-cache-tampering", 30)
                .unwrap()
                .len(),
            1
        );
        let search_file = cache_file.with_extension("search.sqlite3");
        assert!(search_file.exists());
        drop(library);

        fs::write(&search_file, b"not a SQLite search sidecar").unwrap();

        let reopened = Library::open_with_cache(&library_root, Some(cache_file)).unwrap();
        let hits = reopened
            .search_work_folders("needle-survives-cache-tampering", 30)
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].work_folder.id, work_id);
    }

    #[test]
    fn worker_projection_is_not_cached_under_a_newer_source_fingerprint() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let work_id = add_work(&library, "Revision race", "# Old heading\n\nOldBody");
        let path = library.record(&work_id).unwrap().source_path;
        library.derived_index.invalidate_path(&path);
        let old_key = crate::derived_index::FileMetadataKey::read(&path).unwrap();
        let old_fingerprint = serde_json::to_string(&old_key).unwrap();
        let changed_path = path.clone();
        *library.search_fields_after_read_hook.lock().unwrap() = Some(Box::new(move || {
            fs::write(&changed_path, "# New heading\n\nNewBody").unwrap();
        }));

        let stale_projection = library
            .cached_search_fields_for_metadata(
                &path,
                &crate::types::SearchWorkMetadata {
                    work_id: work_id.clone(),
                    fingerprint: old_fingerprint,
                    heading_text: "# Old heading".into(),
                    heading_checkpoints: Vec::new(),
                    source_removed_ranges: Vec::new(),
                    comment_projection_complete: true,
                    aliases: Vec::new(),
                },
            )
            .unwrap();
        assert!(stale_projection.is_none());

        let current_key = crate::derived_index::FileMetadataKey::read(&path).unwrap();
        assert!(
            library
                .derived_index
                .cached_search_fields(&current_key)
                .is_none()
        );
        let current_fingerprint = serde_json::to_string(&current_key).unwrap();
        let current_projection = library
            .cached_search_fields_for_metadata(
                &path,
                &crate::types::SearchWorkMetadata {
                    work_id,
                    fingerprint: current_fingerprint,
                    heading_text: "# New heading".into(),
                    heading_checkpoints: Vec::new(),
                    source_removed_ranges: Vec::new(),
                    comment_projection_complete: true,
                    aliases: Vec::new(),
                },
            )
            .unwrap()
            .unwrap()
            .0;
        assert_eq!(current_projection.headings.as_ref(), "# New heading");
    }

    #[test]
    fn unavailable_disposable_cache_falls_back_to_authoritative_markdown() {
        let root = tempfile::tempdir().unwrap();
        let library_root = root.path().join("portable-library");
        fs::create_dir(&library_root).unwrap();
        let cache_blocker = root.path().join("cache-is-a-file");
        fs::write(&cache_blocker, "not a directory").unwrap();
        let cache_file = cache_blocker.join("library-index.json");
        let library = Library::open_with_cache(&library_root, Some(cache_file)).unwrap();
        let work_id = add_work(&library, "Source fallback", "# Notes\n\nFallbackNeedle");

        let results = library.search_work_folders("FallbackNeedle", 30).unwrap();

        assert_eq!(results.len(), 1);
        assert_eq!(results[0].work_folder.id, work_id);
        assert!(results[0].excerpt.contains("FallbackNeedle"));
    }

    #[test]
    fn warm_search_snapshot_falls_back_when_the_runtime_index_disables() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let work_id = add_work(
            &library,
            "Warm cache runtime failure",
            "# Notes\n\nRuntimeFallbackNeedle",
        );

        let initial = library
            .search_work_folders("RuntimeFallbackNeedle", 30)
            .unwrap();
        assert_eq!(initial[0].work_folder.id, work_id);
        library.search_index.lock().unwrap().disable_for_tests();

        let fallback = library
            .search_work_folders("RuntimeFallbackNeedle", 30)
            .unwrap();

        assert_eq!(fallback.len(), 1);
        assert_eq!(fallback[0].work_folder.id, work_id);
        assert!(fallback[0].excerpt.contains("RuntimeFallbackNeedle"));
    }

    #[test]
    fn alias_excerpt_cache_failure_does_not_suppress_later_content_excerpts() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let alias_id = add_work(&library, "Alias result", "# Alias result");
        let content_id = add_work(&library, "Content result", "# Plain\n\nNeedle in body");
        library
            .search_index
            .lock()
            .unwrap()
            .fail_raw_aliases_for_tests();

        let hits = search_with_shared_metadata(
            &library,
            "Needle",
            &HashMap::new(),
            &HashMap::from([(alias_id.clone(), vec!["Needle alias".to_owned()])]),
        );

        let alias_hit = hits
            .iter()
            .find(|hit| hit.work_folder.id == alias_id)
            .unwrap();
        let content_hit = hits
            .iter()
            .find(|hit| hit.work_folder.id == content_id)
            .unwrap();
        assert!(alias_hit.excerpt.is_empty());
        assert!(content_hit.excerpt.contains("Needle in body"));
    }

    #[test]
    fn overflow_excerpt_keeps_a_match_across_a_collapsed_whitespace_gap() {
        let source = format!("left{}right", " ".repeat(1_000));

        assert_eq!(
            context_for_overflow_match(&source, "left right"),
            "left right"
        );
    }

    #[test]
    fn overflow_excerpt_keeps_a_short_phrase_across_a_very_large_whitespace_gap() {
        let source = format!("LEFT{}RIGHT", " ".repeat(1_000_000));

        assert_eq!(
            context_for_overflow_match(&source, "left right"),
            "LEFT RIGHT"
        );
    }

    #[test]
    fn tiny_index_and_zero_source_cache_converge_across_metadata_batches() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        library.derived_index.set_source_cache_limit_for_tests(0);
        library
            .search_index
            .lock()
            .unwrap()
            .set_max_bytes_for_tests(1_200_000);

        let body = "convergence-needle ".repeat(11_000);
        for index in 0..60 {
            let source = format!("# Work {index}\n\n{body}");
            add_work(&library, &format!("Work {index:02}"), &source);
        }

        let mut metadata_hits = Vec::new();
        let mut request_metadata = Vec::new();
        let mut cursor = 0;
        let mut rounds = 0;
        let mut metadata_work_count = 0;
        loop {
            match library
                .search_work_folders_with_metadata_cursor(
                    "convergence-needle",
                    30,
                    &request_metadata,
                    cursor,
                )
                .unwrap()
            {
                SearchLibraryResult::Complete {
                    hits,
                    metadata_hits: final_metadata_hits,
                    ..
                } => {
                    assert!(
                        rounds >= 3,
                        "large corpus should cross three source batches"
                    );
                    assert_eq!(
                        metadata_work_count, 60,
                        "each source batch is transferred once"
                    );
                    assert_eq!(
                        library
                            .search_full_scan_count
                            .load(std::sync::atomic::Ordering::Acquire),
                        1,
                        "summary discovery should happen once across metadata batches"
                    );
                    metadata_hits.extend(final_metadata_hits);
                    let merged_hits = merge_search_hits(hits, metadata_hits, 30);
                    assert_eq!(merged_hits.len(), 30);
                    assert!(
                        merged_hits
                            .iter()
                            .all(|hit| hit.excerpt.contains("convergence-needle"))
                    );
                    assert_eq!(library.derived_index.source_cache_bytes_for_tests(), 0);
                    break;
                }
                SearchLibraryResult::NeedsMetadata {
                    works,
                    next_cursor,
                    metadata_hits: current_metadata_hits,
                    ..
                } => {
                    metadata_hits.extend(current_metadata_hits);
                    assert!(!works.is_empty());
                    assert!(
                        next_cursor >= cursor,
                        "search cursor must not move backwards"
                    );
                    rounds += 1;
                    cursor = next_cursor;
                    request_metadata = works
                        .into_iter()
                        .map(|work| {
                            let comment_projection_complete = !work.source.contains("<!--");
                            SearchWorkMetadata {
                                work_id: work.work_id,
                                fingerprint: work.fingerprint,
                                heading_text: String::new(),
                                heading_checkpoints: Vec::new(),
                                source_removed_ranges: Vec::new(),
                                comment_projection_complete,
                                aliases: Vec::new(),
                            }
                        })
                        .collect::<Vec<_>>();
                    metadata_work_count += request_metadata.len();
                }
            }
        }
    }

    #[test]
    fn metadata_batches_check_the_next_source_before_crossing_the_budget() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let first = add_work(&library, "Batch 1", &"a".repeat(3_500_000));
        add_work(&library, "Batch 2", &"b".repeat(1_000_000));

        let SearchLibraryResult::NeedsMetadata { works, .. } = library
            .search_work_folders_with_metadata("no-match", 30, &[])
            .unwrap()
        else {
            panic!("a cold library should request source metadata");
        };

        assert_eq!(works.len(), 1);
        assert_eq!(works[0].work_id, first);
        assert!(works[0].source.len() < MAX_SEARCH_SOURCE_BATCH_BYTES);
    }

    #[test]
    fn a_single_source_larger_than_the_metadata_budget_is_streamed_by_itself() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let large = add_work(&library, "Batch 1", &"a".repeat(4_500_000));
        add_work(&library, "Batch 2", &"b".repeat(1_000_000));

        let SearchLibraryResult::NeedsMetadata { works, .. } = library
            .search_work_folders_with_metadata("no-match", 30, &[])
            .unwrap()
        else {
            panic!("a cold library should request source metadata");
        };

        assert_eq!(works.len(), 1);
        assert_eq!(works[0].work_id, large);
        assert!(works[0].source.is_empty());
        assert_eq!(works[0].source_bytes, 4_500_000);
        assert!(works[0].source_stream_required);
    }

    #[test]
    fn large_search_source_streams_utf8_in_bounded_chunks() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let source = format!(
            "{}😀{}",
            "x".repeat(MAX_SEARCH_SOURCE_BATCH_BYTES - 1),
            "y".repeat(1_000_000)
        );
        add_work(&library, "Streamed source", &source);
        let SearchLibraryResult::NeedsMetadata { works, .. } = library
            .search_work_folders_with_metadata("no-match", 30, &[])
            .unwrap()
        else {
            panic!("a cold library should request source metadata");
        };
        let work = works.first().unwrap();
        assert!(work.source_stream_required);
        let mut chunks = Vec::new();

        assert!(
            library
                .stream_search_source(&work.work_id, &work.fingerprint, |chunk| {
                    assert!(chunk.len() <= SEARCH_SOURCE_STREAM_CHUNK_BYTES + 3);
                    chunks.push(chunk.to_owned());
                    Ok(())
                })
                .unwrap()
        );
        assert_eq!(chunks.concat(), source);
    }

    #[test]
    fn cancelled_search_source_stops_before_reading_the_next_chunk() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let source =
            "x".repeat(MAX_SEARCH_SOURCE_BATCH_BYTES + 2 * SEARCH_SOURCE_STREAM_CHUNK_BYTES);
        let work_id = add_work(&library, "Cancelled stream", &source);
        let SearchLibraryResult::NeedsMetadata { works, .. } = library
            .search_work_folders_with_metadata("no-match", 30, &[])
            .unwrap()
        else {
            panic!("a cold library should request source metadata");
        };
        let work = works
            .iter()
            .find(|work| work.work_id == work_id)
            .expect("the large work should be included");
        let cancelled = std::cell::Cell::new(false);
        let mut forwarded_bytes = 0;

        let result = library
            .stream_search_source_cancellable(
                &work.work_id,
                &work.fingerprint,
                || cancelled.get(),
                |chunk| {
                    forwarded_bytes += chunk.len();
                    cancelled.set(true);
                    Ok(())
                },
            )
            .unwrap();

        assert_eq!(result, None);
        assert!(forwarded_bytes <= SEARCH_SOURCE_STREAM_CHUNK_BYTES + 3);
    }

    #[test]
    fn streamed_search_stops_forwarding_when_source_grows_past_its_limit() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let source = "x".repeat(MAX_SEARCH_SOURCE_BATCH_BYTES + 128 * 1024);
        let work_id = add_work(&library, "Growing stream", &source);
        let source_path = library.record(&work_id).unwrap().source_path;
        let key = crate::derived_index::FileMetadataKey::read(&source_path).unwrap();
        let fingerprint = serde_json::to_string(&key).unwrap();
        let max_source_bytes = key.size + 1024;
        let mut grew = false;
        let mut forwarded_bytes = 0_u64;

        let result = library.stream_search_source_with_limit(
            &work_id,
            &fingerprint,
            max_source_bytes,
            |chunk| {
                forwarded_bytes += chunk.len() as u64;
                if !grew {
                    let file = std::fs::OpenOptions::new()
                        .write(true)
                        .open(&source_path)
                        .map_err(CoreError::Io)?;
                    file.set_len(max_source_bytes + 1).map_err(CoreError::Io)?;
                    grew = true;
                }
                Ok(())
            },
        );

        assert!(grew);
        assert!(matches!(result, Err(CoreError::TooLarge)));
        assert!(forwarded_bytes <= max_source_bytes);
    }

    #[test]
    fn oversized_source_growth_during_metadata_verification_does_not_abort_healthy_hits() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let unique_symbols = (0..100_001)
            .map(|index| {
                let mut symbol = char::from_u32(0xF0000 + index).unwrap().to_string();
                symbol.push(' ');
                symbol
            })
            .collect::<String>();
        let growing_id = add_work(
            &library,
            "Growing candidate",
            &format!("# Growing candidate\n\nab {unique_symbols}"),
        );
        let healthy_id = add_work(&library, "Healthy candidate", "# Healthy candidate\n\nab");
        library.search_work_folders("ab", 30).unwrap();

        let source_path = library.record(&growing_id).unwrap().source_path;
        library.derived_index.invalidate_path(&source_path);
        let key = crate::derived_index::FileMetadataKey::read(&source_path).unwrap();
        let fingerprint = serde_json::to_string(&key).unwrap();
        let grow_path = source_path.clone();
        *library
            .search_fields_before_source_read_hook
            .lock()
            .unwrap() = Some(Box::new(move || {
            let file = std::fs::OpenOptions::new()
                .write(true)
                .open(grow_path)
                .unwrap();
            file.set_len(MAX_SEARCH_SOURCE_BYTES + 1).unwrap();
        }));

        let response = library
            .search_work_folders_with_metadata(
                "ab",
                30,
                &[crate::types::SearchWorkMetadata {
                    work_id: growing_id,
                    fingerprint,
                    heading_text: String::new(),
                    heading_checkpoints: Vec::new(),
                    aliases: Vec::new(),
                    source_removed_ranges: Vec::new(),
                    comment_projection_complete: true,
                }],
            )
            .unwrap();
        let SearchLibraryResult::Complete { hits, .. } = response else {
            panic!("the over-limit candidate should not request more metadata");
        };

        assert_eq!(
            std::fs::metadata(&source_path).unwrap().len(),
            MAX_SEARCH_SOURCE_BYTES + 1
        );
        assert_eq!(
            hits.iter()
                .map(|hit| hit.work_folder.id.as_str())
                .collect::<Vec<_>>(),
            [healthy_id.as_str()]
        );
    }

    #[test]
    fn warm_zero_hit_search_reuses_the_watch_validated_library_snapshot() {
        use std::time::{Duration, Instant};

        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        for index in 0..1_000 {
            library
                .create_work_folder(&format!("Work {index:04}"), "document")
                .unwrap();
        }
        library.enable_watching().unwrap();
        library.list_work_folders().unwrap();
        let settle_deadline = Instant::now() + Duration::from_secs(30);
        while Instant::now() < settle_deadline {
            let mut last_epoch = library
                .search_watch_epoch
                .load(std::sync::atomic::Ordering::Acquire);
            let mut stable_since = Instant::now();
            while Instant::now() < settle_deadline
                && stable_since.elapsed() < Duration::from_millis(750)
            {
                let _ = library.poll_file_events();
                let epoch = library
                    .search_watch_epoch
                    .load(std::sync::atomic::Ordering::Acquire);
                if epoch != last_epoch {
                    last_epoch = epoch;
                    stable_since = Instant::now();
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            assert!(
                library
                    .search_work_folders("warm-no-hit-needle", 30)
                    .unwrap()
                    .is_empty()
            );
            if library.cached_search_snapshot().is_some() {
                break;
            }
        }
        assert!(
            library.cached_search_snapshot().is_some(),
            "watcher startup events should settle before the reusable snapshot is asserted"
        );
        let reconciliations = library
            .search_full_scan_count
            .load(std::sync::atomic::Ordering::Acquire);
        let started = Instant::now();
        for _ in 0..20 {
            assert!(
                library
                    .search_work_folders("warm-no-hit-needle", 30)
                    .unwrap()
                    .is_empty()
            );
        }
        let elapsed = started.elapsed();
        assert_eq!(
            library
                .search_full_scan_count
                .load(std::sync::atomic::Ordering::Acquire),
            reconciliations,
            "unchanged watcher epoch must avoid re-discovery and per-work freshness checks"
        );
        eprintln!("1,000-work warm zero-hit searches: 20 queries in {elapsed:?}");

        let prior_epoch = library
            .search_watch_epoch
            .load(std::sync::atomic::Ordering::Acquire);
        let source_path = root.path().join("Work 0000").join("document.md");
        fs::write(&source_path, "external-change-needle").unwrap();
        let wait_until = Instant::now() + Duration::from_secs(5);
        while library
            .search_watch_epoch
            .load(std::sync::atomic::Ordering::Acquire)
            == prior_epoch
            && Instant::now() < wait_until
        {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_ne!(
            library
                .search_watch_epoch
                .load(std::sync::atomic::Ordering::Acquire),
            prior_epoch,
            "source watcher should invalidate the warm search snapshot"
        );
        let changed = library
            .search_work_folders("external-change-needle", 30)
            .unwrap();
        assert_eq!(changed.len(), 1);
        assert_eq!(changed[0].work_folder.name, "Work 0000");
    }

    #[test]
    fn search_retries_when_a_work_folder_disappears_after_the_summary_snapshot() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let id = add_work(&library, "Race", "# Race\n\ntransient-search-term");
        library.list_work_folders().unwrap();
        let work_folder = root.path().join("Race");
        *library.search_after_list_hook.lock().unwrap() = Some(Box::new(move || {
            fs::remove_dir_all(work_folder).unwrap();
        }));

        let result = library
            .search_work_folders_with_metadata("transient-search-term", 30, &[])
            .unwrap();

        assert!(
            matches!(result, SearchLibraryResult::Complete { ref hits, .. } if hits.is_empty())
        );
        assert!(library.record(&id).is_err());
    }

    #[test]
    fn watcher_mutation_after_discovery_cannot_bless_stale_search_summaries() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        library.list_work_folders().unwrap();
        library.enable_watching().unwrap();
        let watched_root = root.path().to_path_buf();
        let epoch = Arc::clone(&library.search_watch_epoch);
        *library.search_after_list_hook.lock().unwrap() = Some(Box::new(move || {
            let work = watched_root.join("Created during search");
            fs::create_dir_all(&work).unwrap();
            fs::write(
                work.join("document.md"),
                "# Created during search\n\nlate-search-needle",
            )
            .unwrap();
            epoch.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        }));

        let first = library
            .search_work_folders_with_metadata("late-search-needle", 30, &[])
            .unwrap();
        assert!(matches!(
            first,
            SearchLibraryResult::NeedsMetadata { ref works, .. }
                if works.iter().any(|work| work.source.contains("late-search-needle"))
        ));
        assert!(library.cached_search_snapshot().is_none());

        let hits = library
            .search_work_folders("late-search-needle", 30)
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].work_folder.name, "Created during search");
    }

    #[test]
    fn unreadable_source_does_not_block_healthy_results_and_is_retried_after_repair() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let unreadable = add_work(&library, "A unreadable title", "# A unreadable title");
        let healthy = add_work(
            &library,
            "Healthy document",
            "# Healthy document\n\nHealthyNeedle",
        );
        let unreadable_path = root.path().join("A unreadable title").join("document.md");
        fs::write(&unreadable_path, [0xff, 0xfe, 0xfd]).unwrap();

        let healthy_hits = library.search_work_folders("HealthyNeedle", 30).unwrap();
        assert!(healthy_hits.iter().any(|hit| hit.work_folder.id == healthy));
        let title_hits = library.search_work_folders("unreadable", 30).unwrap();
        assert!(
            title_hits
                .iter()
                .any(|hit| hit.work_folder.id == unreadable)
        );

        fs::write(&unreadable_path, "# A unreadable title\n\nRepairedNeedle").unwrap();
        let repaired_hits = library.search_work_folders("RepairedNeedle", 30).unwrap();
        assert!(
            repaired_hits
                .iter()
                .any(|hit| hit.work_folder.id == unreadable)
        );
    }

    #[test]
    fn search_index_refreshes_after_snapshot_restore() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let work = add_work(&library, "Restored", "# Restored\n\nbeforemarker");
        let snapshot = library.take_snapshot(&work, "before-edit", None).unwrap();
        let opened = library.open_work_folder(&work).unwrap();
        library
            .save_source(&work, "# Restored\n\naftermarker", &opened.content_hash)
            .unwrap();
        assert!(
            library
                .search_work_folders("beforemarker", 30)
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            library
                .search_work_folders("aftermarker", 30)
                .unwrap()
                .len(),
            1
        );

        library.restore_snapshot(&work, &snapshot.id).unwrap();

        assert_eq!(
            library
                .search_work_folders("beforemarker", 30)
                .unwrap()
                .len(),
            1
        );
        assert!(
            library
                .search_work_folders("aftermarker", 30)
                .unwrap()
                .is_empty()
        );
    }
}
