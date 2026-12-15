//! Disposable indexes derived from the files in a library.
//!
//! The Markdown folders remain authoritative. Persisted entries contain only
//! file fingerprints and content digests; source text is held in a bounded
//! process cache and rebuilt from disk when its path, modification time, size,
//! or available file-identity/change-time metadata changes.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::types::CoreError;

const CACHE_VERSION: u32 = 8;
const MAX_HASH_ENTRIES: usize = 50_000;
const MAX_SOURCE_CACHE_BYTES: usize = 256 * 1024 * 1024;
// Persisted data is disposable. Keep startup's encoded and decoded copies
// small; entries omitted here are rebuilt from the authoritative files.
const MAX_CACHE_FILE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_INVALIDATION_PATHS: usize = 10_000;
const MAX_INVALIDATION_FILE_BYTES: u64 = 1024 * 1024;
const SEARCH_CACHE_ENTRY_OVERHEAD: usize = 256;
const SEARCH_SOURCE_OFFSET_STRIDE_BYTES: u64 = 16 * 1024;
pub(crate) const MAX_NORMALIZED_SEARCH_BYTES: usize = 64 * 1024 * 1024;
const NORMALIZED_SCAN_CHUNK_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, Hash, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct FileMetadataKey {
    path: String,
    pub(crate) modified_ns: u128,
    changed_ns: u128,
    identity: u128,
    cacheable: bool,
    pub(crate) size: u64,
}

impl FileMetadataKey {
    pub(crate) fn path(&self) -> &str {
        &self.path
    }

    pub(crate) fn cache_identity(&self) -> String {
        let encoded = serde_json::to_vec(self).expect("file metadata key serializes");
        hex::encode(Sha256::digest(encoded))
    }

    pub(crate) fn is_cacheable(&self) -> bool {
        self.cacheable
    }

    pub(crate) fn preview_version(&self) -> String {
        if !self.cacheable {
            static GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let generation = GENERATION.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            return format!("uncacheable:{generation:x}:{:x}", self.size);
        }
        format!(
            "{:x}:{:x}:{:x}:{:x}:{}",
            self.modified_ns, self.changed_ns, self.identity, self.size, self.cacheable
        )
    }

    pub(crate) fn read(path: &Path) -> Result<Self, CoreError> {
        let metadata = fs::symlink_metadata(path)?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err(CoreError::PathRejected);
        }
        let modified_ns = metadata
            .modified()
            .ok()
            .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_nanos())
            .unwrap_or_default();
        #[cfg(unix)]
        let (changed_ns, identity, cacheable) = {
            use std::os::unix::fs::MetadataExt as _;
            let changed_ns = (metadata.ctime().max(0) as u128)
                .saturating_mul(1_000_000_000)
                .saturating_add(metadata.ctime_nsec().max(0) as u128);
            let identity = ((metadata.dev() as u128) << 64) | metadata.ino() as u128;
            (changed_ns, identity, true)
        };
        #[cfg(windows)]
        let (changed_ns, identity, cacheable) = windows_file_fingerprint(path)
            .map(|(changed_ns, identity)| (changed_ns, identity, true))
            .unwrap_or((modified_ns, 0, false));
        #[cfg(all(not(unix), not(windows)))]
        let (changed_ns, identity, cacheable) = (modified_ns, 0, true);
        Ok(Self {
            path: path.to_string_lossy().into_owned(),
            modified_ns,
            changed_ns,
            identity,
            cacheable,
            size: metadata.len(),
        })
    }

    #[cfg(test)]
    pub(crate) fn test_key(path: String, size: u64) -> Self {
        Self {
            path,
            modified_ns: size as u128,
            changed_ns: size as u128 + 1,
            identity: size as u128 + 2,
            cacheable: true,
            size,
        }
    }
}

#[cfg(windows)]
fn windows_file_fingerprint(path: &Path) -> Option<(u128, u128)> {
    use std::fs::File;
    use std::os::windows::io::AsRawHandle as _;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_BASIC_INFO, FILE_ID_INFO, FileBasicInfo, FileIdInfo, GetFileInformationByHandleEx,
    };

    let file = File::open(path).ok()?;
    let handle = file.as_raw_handle() as HANDLE;
    let mut basic = FILE_BASIC_INFO::default();
    let mut file_id = FILE_ID_INFO::default();
    // Both structures are initialized and sized to the corresponding Win32
    // declarations; the file handle remains open for both queries.
    let basic_read = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileBasicInfo,
            (&mut basic as *mut FILE_BASIC_INFO).cast(),
            std::mem::size_of::<FILE_BASIC_INFO>() as u32,
        )
    };
    let id_read = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileIdInfo,
            (&mut file_id as *mut FILE_ID_INFO).cast(),
            std::mem::size_of::<FILE_ID_INFO>() as u32,
        )
    };
    if basic_read == 0 || id_read == 0 {
        return None;
    }
    let identity = u128::from_le_bytes(file_id.FileId.Identifier)
        ^ (u128::from(file_id.VolumeSerialNumber) << 64);
    Some((basic.ChangeTime.max(0) as u128, identity))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedHash {
    key: FileMetadataKey,
    digest: String,
    last_used: u64,
}

struct CachedHash {
    value: String,
    last_used: u64,
    verified_this_process: bool,
}

#[derive(Debug, Serialize, Deserialize)]
struct CacheFile {
    version: u32,
    hashes: Vec<PersistedHash>,
    integrity: String,
}

#[derive(Serialize)]
struct CacheIntegrityPayload<'a> {
    version: u32,
    hashes: &'a [PersistedHash],
}

struct Sha256Writer(Sha256);

impl std::io::Write for Sha256Writer {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.update(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn cache_integrity(cache: &CacheFile) -> Option<String> {
    let payload = CacheIntegrityPayload {
        version: cache.version,
        hashes: &cache.hashes,
    };
    let mut writer = Sha256Writer(Sha256::new());
    serde_json::to_writer(&mut writer, &payload).ok()?;
    Some(hex::encode(writer.0.finalize()))
}

#[derive(Debug, Serialize, Deserialize)]
struct InvalidationFile {
    paths: Vec<String>,
}

struct CachedValue<T> {
    value: T,
    last_used: u64,
}

#[derive(Clone)]
pub(crate) struct SearchFields {
    /// Comment-projected Markdown retained only for bounded, in-memory
    /// excerpts. `source_bytes` validates against the authoritative file even
    /// when the projection removes bytes.
    pub(crate) source: Arc<str>,
    pub(crate) source_bytes: u64,
    pub(crate) normalized_source: Arc<str>,
    pub(crate) source_overflow: bool,
    pub(crate) source_offsets: Arc<Vec<(u64, u64)>>,
    /// Removed ranges in original UTF-8 byte offsets, for bounded disk reads.
    pub(crate) source_removed_ranges: Arc<Vec<(u64, u64)>>,
    /// False for an unavailable or malformed worker projection. Such a value
    /// is safe to use as title-only output but must not poison the path cache.
    pub(crate) source_projection_complete: bool,
    pub(crate) aliases: Arc<str>,
    pub(crate) normalized_aliases: Arc<str>,
    pub(crate) aliases_overflow: bool,
    pub(crate) headings: Arc<str>,
    pub(crate) normalized_headings: Arc<str>,
    pub(crate) headings_overflow: bool,
    /// Sparse normalized heading offsets into the shared worker's projection.
    /// These let the disposable SQLite index return bounded heading excerpts
    /// without reparsing Markdown or reading intervening body text.
    pub(crate) heading_text_offsets: Arc<Vec<(u64, u64)>>,
}

impl SearchFields {
    fn cache_size(&self, key: &FileMetadataKey) -> usize {
        self.source
            .len()
            .saturating_add(self.normalized_source.len())
            .saturating_add(self.source_offsets.len().saturating_mul(16))
            .saturating_add(self.source_removed_ranges.len().saturating_mul(16))
            .saturating_add(self.aliases.len())
            .saturating_add(self.normalized_aliases.len())
            .saturating_add(self.headings.len())
            .saturating_add(self.normalized_headings.len())
            .saturating_add(self.heading_text_offsets.len().saturating_mul(16))
            .saturating_add(key.path.len())
            .saturating_add(SEARCH_CACHE_ENTRY_OVERHEAD)
    }
}

pub(crate) fn build_search_fields(
    source: String,
    heading_text: &str,
    heading_checkpoints: &[crate::types::SearchHeadingOffsetCheckpoint],
    aliases: &[String],
) -> SearchFields {
    build_search_fields_with_projection(
        source,
        heading_text,
        heading_checkpoints,
        aliases,
        &[],
        true,
    )
}

pub(crate) fn build_search_fields_with_projection(
    source: String,
    heading_text: &str,
    heading_checkpoints: &[crate::types::SearchHeadingOffsetCheckpoint],
    aliases: &[String],
    removed_ranges: &[crate::types::SearchSourceRange],
    projection_complete: bool,
) -> SearchFields {
    let source_bytes = source.len() as u64;
    if !projection_complete {
        return empty_search_fields(source_bytes);
    }
    let Some(source_removed_ranges) = codepoint_ranges_to_bytes(&source, removed_ranges) else {
        return empty_search_fields(source_bytes);
    };
    let projected_source = remove_source_ranges(&source, &source_removed_ranges);
    let headings = heading_text.to_owned();
    let aliases = aliases.join(" ");
    let (normalized_source, source_overflow) =
        normalize_search_text_bounded(&projected_source, MAX_NORMALIZED_SEARCH_BYTES);
    let source_offsets = if source_overflow {
        vec![(0, 0)]
    } else {
        build_search_source_offsets_with_ranges(&source, &source_removed_ranges)
    };
    drop(source);
    let (normalized_aliases, aliases_overflow) =
        normalize_search_text_bounded(&aliases, MAX_NORMALIZED_SEARCH_BYTES);
    let (normalized_headings, headings_overflow) =
        normalize_search_text_bounded(&headings, MAX_NORMALIZED_SEARCH_BYTES);
    let heading_text_offsets = if headings_overflow {
        vec![(0, 0)]
    } else {
        build_heading_text_offsets(source_bytes, &headings, heading_checkpoints)
    };
    SearchFields {
        source: Arc::from(projected_source),
        source_bytes,
        normalized_source: Arc::from(normalized_source),
        source_overflow,
        source_offsets: Arc::new(source_offsets),
        source_removed_ranges: Arc::new(source_removed_ranges),
        source_projection_complete: true,
        aliases: Arc::from(aliases),
        normalized_aliases: Arc::from(normalized_aliases),
        aliases_overflow,
        headings: Arc::from(headings),
        normalized_headings: Arc::from(normalized_headings),
        headings_overflow,
        heading_text_offsets: Arc::new(heading_text_offsets),
    }
}

fn empty_search_fields(source_bytes: u64) -> SearchFields {
    SearchFields {
        source: Arc::from(""),
        source_bytes,
        normalized_source: Arc::from(""),
        source_overflow: false,
        source_offsets: Arc::new(vec![(0, 0)]),
        source_removed_ranges: Arc::new(Vec::new()),
        source_projection_complete: false,
        aliases: Arc::from(""),
        normalized_aliases: Arc::from(""),
        aliases_overflow: false,
        headings: Arc::from(""),
        normalized_headings: Arc::from(""),
        headings_overflow: false,
        heading_text_offsets: Arc::new(vec![(0, 0)]),
    }
}

fn codepoint_ranges_to_bytes(
    source: &str,
    ranges: &[crate::types::SearchSourceRange],
) -> Option<Vec<(u64, u64)>> {
    let mut previous_end = 0_u64;
    for range in ranges {
        if range.from >= range.to || range.from < previous_end {
            return None;
        }
        previous_end = range.to;
    }
    let mut byte_ranges = Vec::with_capacity(ranges.len());
    let mut range_index = 0usize;
    let mut from_byte = None;
    let mut codepoint_offset = 0_u64;
    for (byte_offset, _) in source.char_indices() {
        while let Some(range) = ranges.get(range_index) {
            if codepoint_offset == range.from {
                from_byte = Some(byte_offset as u64);
            }
            if codepoint_offset == range.to {
                byte_ranges.push((from_byte.take()?, byte_offset as u64));
                range_index += 1;
                continue;
            }
            break;
        }
        codepoint_offset += 1;
    }
    while let Some(range) = ranges.get(range_index) {
        if codepoint_offset == range.from {
            from_byte = Some(source.len() as u64);
        }
        if codepoint_offset != range.to {
            return None;
        }
        byte_ranges.push((from_byte.take()?, source.len() as u64));
        range_index += 1;
    }
    (range_index == ranges.len()).then_some(byte_ranges)
}

fn remove_source_ranges(source: &str, ranges: &[(u64, u64)]) -> String {
    if ranges.is_empty() {
        return source.to_owned();
    }
    let mut projected = String::with_capacity(source.len());
    let mut cursor = 0usize;
    for (from, to) in ranges {
        let Ok(from) = usize::try_from(*from) else {
            continue;
        };
        let Ok(to) = usize::try_from(*to) else {
            continue;
        };
        if from < cursor
            || to > source.len()
            || !source.is_char_boundary(from)
            || !source.is_char_boundary(to)
        {
            continue;
        }
        projected.push_str(&source[cursor..from]);
        cursor = to;
    }
    projected.push_str(&source[cursor..]);
    projected
}

fn build_heading_text_offsets(
    source_len: u64,
    heading_text: &str,
    heading_checkpoints: &[crate::types::SearchHeadingOffsetCheckpoint],
) -> Vec<(u64, u64)> {
    use unicode_normalization::UnicodeNormalization as _;

    if heading_text.is_empty() || heading_checkpoints.is_empty() {
        return vec![(0, 0)];
    }
    let mut previous_source_offset = None;
    let mut previous_text_offset = None;
    for checkpoint in heading_checkpoints {
        let Ok(text_offset) = usize::try_from(checkpoint.heading_text_offset) else {
            return Vec::new();
        };
        if checkpoint.source_offset > source_len
            || checkpoint.heading_text_offset > heading_text.len() as u64
            || !heading_text.is_char_boundary(text_offset)
            || previous_source_offset.is_some_and(|previous| checkpoint.source_offset < previous)
            || previous_text_offset
                .is_some_and(|previous| checkpoint.heading_text_offset < previous)
        {
            return Vec::new();
        }
        previous_source_offset = Some(checkpoint.source_offset);
        previous_text_offset = Some(checkpoint.heading_text_offset);
    }
    let checkpoint_capacity = source_len / SEARCH_SOURCE_OFFSET_STRIDE_BYTES + 1;
    let mut offsets = Vec::with_capacity(usize::try_from(checkpoint_capacity).unwrap_or_default());
    let mut normalized_count = 0_u64;
    let mut pending_space = false;
    let mut checkpoint_index = 0usize;
    let mut prior_source_offset = None;
    for (heading_text_offset, character) in heading_text.char_indices() {
        while let Some(checkpoint) = heading_checkpoints.get(checkpoint_index)
            && checkpoint.heading_text_offset == heading_text_offset as u64
        {
            if checkpoint.source_offset > source_len
                || prior_source_offset.is_some_and(|prior| checkpoint.source_offset < prior)
            {
                return Vec::new();
            }
            // A slice starting here omits whitespace before or at this
            // checkpoint. The full projection's normal form emits one
            // collapsed separator before the next non-whitespace character.
            let omitted_separator =
                normalized_count > 0 && (pending_space || is_ecmascript_whitespace(character));
            offsets.push((
                normalized_count.saturating_add(u64::from(omitted_separator)),
                heading_text_offset as u64,
            ));
            prior_source_offset = Some(checkpoint.source_offset);
            checkpoint_index += 1;
        }
        for compatible in std::iter::once(character).nfkd() {
            if !unicode_normalization::char::is_combining_mark(compatible) {
                consume_normalized_search_character(
                    compatible,
                    &mut normalized_count,
                    &mut pending_space,
                );
            }
        }
    }
    while let Some(checkpoint) = heading_checkpoints.get(checkpoint_index)
        && checkpoint.heading_text_offset == heading_text.len() as u64
    {
        if checkpoint.source_offset > source_len
            || prior_source_offset.is_some_and(|prior| checkpoint.source_offset < prior)
        {
            return Vec::new();
        }
        offsets.push((normalized_count, heading_text.len() as u64));
        prior_source_offset = Some(checkpoint.source_offset);
        checkpoint_index += 1;
    }
    if offsets.is_empty() {
        offsets.push((0, 0));
    }
    offsets
}

fn consume_normalized_search_character(character: char, count: &mut u64, pending_space: &mut bool) {
    for lowered in character.to_lowercase() {
        if is_ecmascript_whitespace(lowered) {
            *pending_space = *count > 0;
        } else {
            if *pending_space {
                *count = count.saturating_add(1);
            }
            *pending_space = false;
            *count = count.saturating_add(1);
        }
    }
}

/// Sparse checkpoints from normalized codepoint positions to source bytes.
/// They are derived from Markdown and persisted only in the disposable SQLite
/// search index so result excerpts can read a small range from disk.
fn build_search_source_offsets_with_ranges(
    source: &str,
    removed_ranges: &[(u64, u64)],
) -> Vec<(u64, u64)> {
    use unicode_normalization::UnicodeNormalization as _;

    let mut offsets = vec![(0, 0)];
    let mut normalized_count = 0_u64;
    let mut pending_space = false;
    let mut next_checkpoint = SEARCH_SOURCE_OFFSET_STRIDE_BYTES;
    let mut range_index = 0usize;
    for (byte_offset, character) in source.char_indices() {
        let byte_offset = byte_offset as u64;
        while byte_offset >= next_checkpoint {
            offsets.push((normalized_count, byte_offset));
            next_checkpoint = next_checkpoint.saturating_add(SEARCH_SOURCE_OFFSET_STRIDE_BYTES);
        }
        while removed_ranges
            .get(range_index)
            .is_some_and(|(_, to)| *to <= byte_offset)
        {
            range_index += 1;
        }
        if removed_ranges
            .get(range_index)
            .is_some_and(|(from, to)| *from <= byte_offset && byte_offset < *to)
        {
            continue;
        }
        for compatible in std::iter::once(character).nfkd() {
            if unicode_normalization::char::is_combining_mark(compatible) {
                continue;
            }
            for lowered in compatible.to_lowercase() {
                if is_ecmascript_whitespace(lowered) {
                    pending_space = normalized_count > 0;
                } else {
                    if pending_space {
                        normalized_count = normalized_count.saturating_add(1);
                    }
                    pending_space = false;
                    normalized_count = normalized_count.saturating_add(1);
                }
            }
        }
    }
    offsets
}

pub(crate) fn is_ecmascript_whitespace(character: char) -> bool {
    matches!(
        character,
        '\u{0009}'
            | '\u{000a}'
            | '\u{000b}'
            | '\u{000c}'
            | '\u{000d}'
            | '\u{0020}'
            | '\u{00a0}'
            | '\u{1680}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    ) || ('\u{2000}'..='\u{200a}').contains(&character)
}

pub(crate) fn normalize_search_text(value: &str) -> String {
    use unicode_normalization::UnicodeNormalization as _;

    let mut normalized = String::with_capacity(value.len());
    let mut pending_space = false;
    let mut has_cased_before = false;
    let mut pending_sigma = None;
    for character in value.nfkd() {
        if unicode_normalization::char::is_combining_mark(character) {
            continue;
        }
        if is_ecmascript_whitespace(character) {
            resolve_pending_sigma(&mut normalized, character, &mut pending_sigma);
            if !is_case_ignorable(character) {
                has_cased_before = false;
            }
            pending_space = !normalized.is_empty();
            continue;
        }
        if pending_space {
            normalized.push(' ');
        }
        pending_space = false;
        append_contextual_lowercase(
            &mut normalized,
            character,
            &mut has_cased_before,
            &mut pending_sigma,
        );
    }
    if let Some(offset) = pending_sigma {
        normalized.replace_range(offset..offset + 'σ'.len_utf8(), "ς");
    }
    normalized
}

pub(crate) fn normalize_search_text_bounded(value: &str, max_bytes: usize) -> (String, bool) {
    use unicode_normalization::UnicodeNormalization as _;

    let mut normalized = String::with_capacity(value.len().min(max_bytes));
    let mut pending_space = false;
    let mut has_cased_before = false;
    let mut pending_sigma = None;
    for character in value.nfkd() {
        if unicode_normalization::char::is_combining_mark(character) {
            continue;
        }
        if is_ecmascript_whitespace(character) {
            resolve_pending_sigma(&mut normalized, character, &mut pending_sigma);
            if !is_case_ignorable(character) {
                has_cased_before = false;
            }
            pending_space = !normalized.is_empty();
            continue;
        }
        if pending_space {
            normalized.push(' ');
        }
        pending_space = false;
        append_contextual_lowercase(
            &mut normalized,
            character,
            &mut has_cased_before,
            &mut pending_sigma,
        );
        if normalized.len() > max_bytes {
            truncate_utf8(&mut normalized, max_bytes);
            return (normalized, true);
        }
    }
    if let Some(offset) = pending_sigma {
        normalized.replace_range(offset..offset + 'σ'.len_utf8(), "ς");
    }
    (normalized, false)
}

fn truncate_utf8(value: &mut String, max_bytes: usize) {
    let mut end = value.len().min(max_bytes);
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    value.truncate(end);
}

pub(crate) fn find_normalized_search_context_offset(value: &str, clause: &str) -> Option<usize> {
    find_normalized_search_offsets(value, clause, 70).map(|offsets| offsets.2)
}

pub(crate) fn find_normalized_search_match_offsets(
    value: &str,
    clause: &str,
) -> Option<(usize, usize)> {
    find_normalized_search_offsets(value, clause, 70).map(|offsets| (offsets.0, offsets.1))
}

fn find_normalized_search_offsets(
    value: &str,
    clause: &str,
    leading_characters: usize,
) -> Option<(usize, usize, usize)> {
    if clause.is_empty() {
        return Some((0, 0, 0));
    }
    find_normalized_search_offsets_for_clauses(value, &[clause.to_owned()], leading_characters)
        .remove(clause)
}

pub(crate) fn find_normalized_search_offsets_for_clauses(
    value: &str,
    clauses: &[String],
    leading_characters: usize,
) -> HashMap<String, (usize, usize, usize)> {
    find_normalized_search_offsets_for_clauses_with_observer(
        value,
        clauses,
        leading_characters,
        |_| {},
    )
}

#[derive(Clone)]
struct SearchMatcherNode {
    edges: HashMap<char, usize>,
    failure: usize,
    outputs: Vec<(usize, usize)>,
}

#[derive(Clone)]
struct SearchMatcherState {
    node: usize,
    normalized_offset: usize,
    offsets: Arc<Vec<Option<(usize, usize, usize)>>>,
}

struct OverflowSearchScanner {
    targets: Vec<String>,
    nodes: Vec<SearchMatcherNode>,
    states: Vec<SearchMatcherState>,
    ring: Vec<Option<usize>>,
    leading_characters: usize,
    pending_space: bool,
    pending_sigma: bool,
    has_cased_before: bool,
}

impl OverflowSearchScanner {
    fn new(clauses: &[String], leading_characters: usize) -> Self {
        let mut targets = Vec::new();
        for clause in clauses.iter().filter(|clause| !clause.is_empty()) {
            if !targets.contains(clause) {
                targets.push(clause.clone());
            }
        }
        let max_target_characters = targets
            .iter()
            .map(|target| target.chars().count())
            .max()
            .unwrap_or(0);
        let ring_size = max_target_characters + leading_characters + 1;
        let mut scanner = Self {
            states: vec![SearchMatcherState {
                node: 0,
                normalized_offset: 0,
                offsets: Arc::new(vec![None; targets.len()]),
            }],
            ring: vec![None; ring_size],
            targets,
            nodes: vec![SearchMatcherNode {
                edges: HashMap::new(),
                failure: 0,
                outputs: Vec::new(),
            }],
            leading_characters,
            pending_space: false,
            pending_sigma: false,
            has_cased_before: false,
        };
        scanner.build_matcher();
        scanner
    }

    fn feed_source_chunk(&mut self, source: &str, base_byte_offset: usize) {
        use unicode_normalization::UnicodeNormalization as _;

        for (byte_offset, character) in source.char_indices() {
            let source_start = base_byte_offset + byte_offset;
            let source_end = source_start + character.len_utf8();
            for compatible in std::iter::once(character).nfkd() {
                if unicode_normalization::char::is_combining_mark(compatible) {
                    continue;
                }
                self.normalize_character(compatible, source_start, source_end);
            }
        }
    }

    fn finish(mut self) -> HashMap<String, (usize, usize, usize)> {
        self.resolve_pending_sigma(false);
        let offsets = self.states.remove(0).offsets;
        self.targets
            .into_iter()
            .zip(offsets.iter().copied())
            .filter_map(|(target, offsets)| offsets.map(|offsets| (target, offsets)))
            .collect()
    }

    fn is_complete(&self) -> bool {
        self.states
            .iter()
            .all(|state| state.offsets.iter().all(Option::is_some))
    }

    fn normalize_character(
        &mut self,
        character: char,
        source_byte_offset: usize,
        source_byte_end: usize,
    ) {
        let cased = is_cased(character);
        let ignorable =
            (self.pending_sigma || self.has_cased_before || cased) && is_case_ignorable(character);
        if is_ecmascript_whitespace(character) {
            if !ignorable {
                self.resolve_pending_sigma(false);
            }
            self.pending_space = self.states[0].normalized_offset > 0;
            if !ignorable {
                self.has_cased_before = false;
            }
            return;
        }

        if self.pending_sigma && ignorable {
            if self.pending_space {
                self.emit(' ', source_byte_offset, source_byte_end);
                self.pending_space = false;
            }
            self.emit(character, source_byte_offset, source_byte_end);
            return;
        }
        if self.pending_sigma {
            self.resolve_pending_sigma(is_cased(character));
        }
        if self.pending_space {
            self.emit(' ', source_byte_offset, source_byte_end);
            self.pending_space = false;
        }

        if character == '\u{03a3}' && self.has_cased_before {
            self.pending_sigma = true;
            self.begin_pending_sigma(source_byte_offset, source_byte_end);
        } else {
            for lowered in character.to_lowercase() {
                self.emit(lowered, source_byte_offset, source_byte_end);
            }
        }
        if !ignorable {
            self.has_cased_before = cased;
        }
    }

    fn resolve_pending_sigma(&mut self, next_is_cased: bool) {
        if self.pending_sigma {
            let branch = if next_is_cased { 1 } else { 0 };
            self.states = vec![self.states[branch].clone()];
            self.pending_sigma = false;
        }
    }

    fn begin_pending_sigma(&mut self, source_byte_offset: usize, source_byte_end: usize) {
        let mut final_sigma = self.states[0].clone();
        let mut medial_sigma = self.states[0].clone();
        let ring_index = final_sigma.normalized_offset % self.ring.len();
        self.ring[ring_index] = Some(source_byte_offset);
        Self::emit_to_state(
            &self.nodes,
            &self.ring,
            &mut final_sigma,
            'ς',
            source_byte_end,
            self.leading_characters,
        );
        Self::emit_to_state(
            &self.nodes,
            &self.ring,
            &mut medial_sigma,
            'σ',
            source_byte_end,
            self.leading_characters,
        );
        self.states = vec![final_sigma, medial_sigma];
    }

    fn emit(&mut self, character: char, source_byte_offset: usize, source_byte_end: usize) {
        let normalized_offset = self.states[0].normalized_offset;
        let ring_index = normalized_offset % self.ring.len();
        self.ring[ring_index] = Some(source_byte_offset);
        for state in &mut self.states {
            Self::emit_to_state(
                &self.nodes,
                &self.ring,
                state,
                character,
                source_byte_end,
                self.leading_characters,
            );
        }
    }

    fn emit_to_state(
        nodes: &[SearchMatcherNode],
        ring: &[Option<usize>],
        state: &mut SearchMatcherState,
        character: char,
        source_byte_end: usize,
        leading_characters: usize,
    ) {
        while state.node > 0 && !nodes[state.node].edges.contains_key(&character) {
            state.node = nodes[state.node].failure;
        }
        state.node = nodes[state.node]
            .edges
            .get(&character)
            .copied()
            .unwrap_or(0);
        for &(target_index, target_length) in &nodes[state.node].outputs {
            if state.offsets[target_index].is_some() {
                continue;
            }
            let first = state.normalized_offset + 1 - target_length;
            let context = first.saturating_sub(leading_characters);
            let match_offset = ring[first % ring.len()];
            let context_offset = ring[context % ring.len()];
            if let (Some(match_offset), Some(context_offset)) = (match_offset, context_offset) {
                Arc::make_mut(&mut state.offsets)[target_index] =
                    Some((match_offset, source_byte_end, context_offset));
            }
        }
        state.normalized_offset += 1;
    }

    fn build_matcher(&mut self) {
        for (target_index, target) in self.targets.iter().enumerate() {
            let mut node_index = 0;
            for character in target.chars() {
                let next_index =
                    if let Some(next_index) = self.nodes[node_index].edges.get(&character) {
                        *next_index
                    } else {
                        let next_index = self.nodes.len();
                        self.nodes[node_index].edges.insert(character, next_index);
                        self.nodes.push(SearchMatcherNode {
                            edges: HashMap::new(),
                            failure: 0,
                            outputs: Vec::new(),
                        });
                        next_index
                    };
                node_index = next_index;
            }
            self.nodes[node_index]
                .outputs
                .push((target_index, target.chars().count()));
        }

        let mut queue = self.nodes[0].edges.values().copied().collect::<Vec<_>>();
        let mut queue_index = 0;
        while queue_index < queue.len() {
            let parent = queue[queue_index];
            queue_index += 1;
            let children = self.nodes[parent]
                .edges
                .iter()
                .map(|(character, child)| (*character, *child))
                .collect::<Vec<_>>();
            for (character, child) in children {
                let mut fallback = self.nodes[parent].failure;
                while fallback > 0 && !self.nodes[fallback].edges.contains_key(&character) {
                    fallback = self.nodes[fallback].failure;
                }
                let failure = self.nodes[fallback]
                    .edges
                    .get(&character)
                    .copied()
                    .unwrap_or(0);
                let inherited = self.nodes[failure].outputs.clone();
                self.nodes[child].failure = failure;
                self.nodes[child].outputs.extend(inherited);
                queue.push(child);
            }
        }
    }
}

fn find_normalized_search_offsets_for_clauses_with_observer(
    value: &str,
    clauses: &[String],
    leading_characters: usize,
    mut on_window: impl FnMut(usize),
) -> HashMap<String, (usize, usize, usize)> {
    if clauses.iter().all(String::is_empty) {
        return HashMap::new();
    }
    let mut scanner = OverflowSearchScanner::new(clauses, leading_characters);
    let mut cursor = 0usize;
    while cursor < value.len() {
        let mut end = (cursor + NORMALIZED_SCAN_CHUNK_BYTES).min(value.len());
        while !value.is_char_boundary(end) {
            end -= 1;
        }
        scanner.feed_source_chunk(&value[cursor..end], cursor);
        on_window(end - cursor);
        cursor = end;
        if scanner.is_complete() {
            break;
        }
    }
    scanner.finish()
}

pub(crate) fn lowercase_unicode(value: &str) -> String {
    let mut lowered = String::with_capacity(value.len());
    let mut has_cased = false;
    let mut pending_sigma = None;
    for character in value.chars() {
        append_contextual_lowercase(&mut lowered, character, &mut has_cased, &mut pending_sigma);
    }
    if let Some(offset) = pending_sigma {
        lowered.replace_range(offset..offset + 'σ'.len_utf8(), "ς");
    }
    lowered
}

fn append_contextual_lowercase(
    output: &mut String,
    character: char,
    has_cased_before: &mut bool,
    pending_sigma: &mut Option<usize>,
) {
    resolve_pending_sigma(output, character, pending_sigma);
    let ignorable = is_case_ignorable(character);
    if character == '\u{03a3}' && *has_cased_before {
        let offset = output.len();
        output.push('\u{03c3}');
        *pending_sigma = Some(offset);
    } else {
        output.extend(character.to_lowercase());
    }
    if !ignorable {
        *has_cased_before = is_cased(character);
    }
}

fn resolve_pending_sigma(output: &mut String, next: char, pending_sigma: &mut Option<usize>) {
    let Some(offset) = *pending_sigma else { return };
    if is_case_ignorable(next) {
        return;
    }
    if !is_cased(next) {
        output.replace_range(offset..offset + 'σ'.len_utf8(), "ς");
    }
    *pending_sigma = None;
}

fn is_cased(character: char) -> bool {
    character.is_lowercase() || character.is_uppercase()
}

pub(crate) fn is_case_ignorable(character: char) -> bool {
    use regex_syntax::hir::{Class, HirKind};
    use std::sync::OnceLock;

    const CODE_POINT_COUNT: usize = char::MAX as usize + 1;
    static CASE_IGNORABLE: OnceLock<Box<[u64]>> = OnceLock::new();
    let bits = CASE_IGNORABLE.get_or_init(|| {
        let expression = regex_syntax::Parser::new()
            .parse(r"\p{Case_Ignorable}")
            .expect("the Unicode Case_Ignorable property is supported");
        let HirKind::Class(Class::Unicode(ranges)) = expression.kind() else {
            unreachable!("the Case_Ignorable property compiles to a Unicode character class")
        };
        let mut bits = vec![0_u64; CODE_POINT_COUNT.div_ceil(u64::BITS as usize)];
        for range in ranges.iter() {
            for code_point in (range.start() as u32)..=(range.end() as u32) {
                bits[code_point as usize / u64::BITS as usize] |=
                    1_u64 << (code_point as usize % u64::BITS as usize);
            }
        }
        bits.into_boxed_slice()
    });
    let code_point = character as usize;
    bits[code_point / u64::BITS as usize] & (1_u64 << (code_point % u64::BITS as usize)) != 0
}

#[derive(Default)]
struct CacheState {
    hashes: HashMap<FileMetadataKey, CachedHash>,
    hash_lru: BTreeSet<(u64, FileMetadataKey)>,
    search: HashMap<FileMetadataKey, CachedValue<Arc<SearchFields>>>,
    search_lru: BTreeSet<(u64, FileMetadataKey)>,
    source_bytes: usize,
    source_cache_limit: usize,
    clock: u64,
    dirty: bool,
    invalidated_paths: HashSet<String>,
}

impl CacheState {
    fn tick(&mut self) -> u64 {
        self.clock = self.clock.wrapping_add(1).max(1);
        self.clock
    }

    fn prune_hashes(&mut self) {
        self.prune_hashes_to(MAX_HASH_ENTRIES);
    }

    fn prune_hashes_to(&mut self, max_entries: usize) {
        while self.hashes.len() > max_entries {
            let Some((last_used, oldest)) = self.hash_lru.pop_first() else {
                break;
            };
            if self
                .hashes
                .get(&oldest)
                .is_some_and(|entry| entry.last_used == last_used)
            {
                self.hashes.remove(&oldest);
            }
        }
    }

    fn prune_sources(&mut self) {
        self.prune_sources_to(self.source_cache_limit);
    }

    fn prune_sources_to(&mut self, max_bytes: usize) {
        while self.source_bytes > max_bytes {
            let Some((last_used, oldest)) = self.search_lru.pop_first() else {
                break;
            };
            if self
                .search
                .get(&oldest)
                .is_some_and(|entry| entry.last_used == last_used)
                && let Some(entry) = self.search.remove(&oldest)
            {
                self.source_bytes = self
                    .source_bytes
                    .saturating_sub(entry.value.cache_size(&oldest));
            }
        }
    }

    fn touch_hash(&mut self, key: &FileMetadataKey, used_at: u64) {
        let Some(previous) = self.hashes.get(key).map(|entry| entry.last_used) else {
            return;
        };
        self.hash_lru.remove(&(previous, key.clone()));
        if let Some(entry) = self.hashes.get_mut(key) {
            entry.last_used = used_at;
        }
        self.hash_lru.insert((used_at, key.clone()));
    }

    fn touch_search(&mut self, key: &FileMetadataKey, used_at: u64) {
        let Some(previous) = self.search.get(key).map(|entry| entry.last_used) else {
            return;
        };
        self.search_lru.remove(&(previous, key.clone()));
        if let Some(entry) = self.search.get_mut(key) {
            entry.last_used = used_at;
        }
        self.search_lru.insert((used_at, key.clone()));
    }
}

pub(crate) struct DerivedIndex {
    file: Option<PathBuf>,
    state: Mutex<CacheState>,
}

impl DerivedIndex {
    pub(crate) fn new(file: Option<PathBuf>) -> Self {
        let mut state = CacheState {
            source_cache_limit: MAX_SOURCE_CACHE_BYTES,
            ..CacheState::default()
        };
        if let Some(path) = file.as_deref() {
            load_cache(path, &mut state);
        }
        Self {
            file,
            state: Mutex::new(state),
        }
    }

    pub(crate) fn cached_hash(&self, key: &FileMetadataKey) -> Option<String> {
        if !key.cacheable {
            return None;
        }
        let mut state = self.state.lock().expect("derived index lock poisoned");
        let used_at = state.tick();
        state.touch_hash(key, used_at);
        state.hashes.get(key).map(|entry| entry.value.clone())
    }

    pub(crate) fn cached_verified_hash(&self, key: &FileMetadataKey) -> Option<String> {
        if !key.cacheable {
            return None;
        }
        let mut state = self.state.lock().expect("derived index lock poisoned");
        let used_at = state.tick();
        state.touch_hash(key, used_at);
        state
            .hashes
            .get(key)
            .filter(|entry| entry.verified_this_process)
            .map(|entry| entry.value.clone())
    }

    pub(crate) fn cache_hash(&self, key: FileMetadataKey, digest: String) {
        if !key.cacheable {
            return;
        }
        let mut state = self.state.lock().expect("derived index lock poisoned");
        let used_at = state.tick();
        if let Some(previous_used_at) = state.hashes.get(&key).map(|entry| entry.last_used) {
            state.hash_lru.remove(&(previous_used_at, key.clone()));
        }
        state.hashes.insert(
            key.clone(),
            CachedHash {
                value: digest,
                last_used: used_at,
                verified_this_process: true,
            },
        );
        state.invalidated_paths.remove(&key.path);
        state.hash_lru.insert((used_at, key));
        state.prune_hashes();
        state.dirty = true;
    }

    pub(crate) fn cached_search_fields(&self, key: &FileMetadataKey) -> Option<Arc<SearchFields>> {
        if !key.cacheable {
            return None;
        }
        let mut state = self.state.lock().expect("derived index lock poisoned");
        let used_at = state.tick();
        state.touch_search(key, used_at);
        state.search.get(key).map(|entry| Arc::clone(&entry.value))
    }

    pub(crate) fn cache_search_fields(&self, key: FileMetadataKey, fields: SearchFields) {
        if !key.cacheable {
            return;
        }
        let cache_size = fields.cache_size(&key);
        let mut state = self.state.lock().expect("derived index lock poisoned");
        if cache_size > state.source_cache_limit {
            return;
        }
        if let Some(previous) = state.search.remove(&key) {
            state.search_lru.remove(&(previous.last_used, key.clone()));
            state.source_bytes = state
                .source_bytes
                .saturating_sub(previous.value.cache_size(&key));
        }
        let used_at = state.tick();
        state.source_bytes = state.source_bytes.saturating_add(cache_size);
        state.search.insert(
            key.clone(),
            CachedValue {
                value: Arc::new(fields),
                last_used: used_at,
            },
        );
        state.search_lru.insert((used_at, key));
        state.prune_sources();
    }

    #[cfg(test)]
    pub(crate) fn set_source_cache_limit_for_tests(&self, max_bytes: usize) {
        let mut state = self.state.lock().expect("derived index lock poisoned");
        state.source_cache_limit = max_bytes;
        state.prune_sources();
    }

    #[cfg(test)]
    pub(crate) fn source_cache_bytes_for_tests(&self) -> usize {
        self.state
            .lock()
            .expect("derived index lock poisoned")
            .source_bytes
    }

    pub(crate) fn invalidate_path(&self, path: &Path) {
        let path = path.to_string_lossy().into_owned();
        let mut state = self.state.lock().expect("derived index lock poisoned");
        state.hashes.retain(|key, _| key.path != path);
        state.hash_lru.retain(|(_, key)| key.path != path);
        let removed = state
            .search
            .iter()
            .filter(|(key, _)| key.path == path)
            .map(|(key, _)| key.clone())
            .collect::<Vec<_>>();
        for key in removed {
            if let Some(entry) = state.search.remove(&key) {
                state.search_lru.remove(&(entry.last_used, key.clone()));
                state.source_bytes = state
                    .source_bytes
                    .saturating_sub(entry.value.cache_size(&key));
            }
        }
        if let Some(cache_file) = self.file.as_deref() {
            state.invalidated_paths.insert(path);
            if state.invalidated_paths.len() > MAX_INVALIDATION_PATHS {
                let _ = fs::remove_file(cache_file);
                let _ = fs::remove_file(invalidation_file_path(cache_file));
                state.invalidated_paths.clear();
                state.dirty = false;
            } else {
                persist_invalidations(cache_file, &state);
            }
        }
    }

    pub(crate) fn persist(&self) {
        let Some(path) = &self.file else { return };
        let mut state = self.state.lock().expect("derived index lock poisoned");
        if !state.dirty {
            return;
        }
        let file = bounded_cache_file(&state, MAX_CACHE_FILE_BYTES as usize);
        if let Some(parent) = path.parent()
            && fs::create_dir_all(parent).is_err()
        {
            return;
        }
        let Some(parent) = path.parent() else { return };
        let Ok(mut temp) = tempfile::Builder::new()
            .prefix(".elef-derived-index-")
            .suffix(".tmp")
            .tempfile_in(parent)
        else {
            return;
        };
        if serde_json::to_writer(&mut temp, &file).is_err() {
            return;
        }
        if temp
            .as_file()
            .metadata()
            .map_or(true, |metadata| metadata.len() > MAX_CACHE_FILE_BYTES)
        {
            return;
        }
        if temp.persist(path).is_ok() {
            state.dirty = false;
            if fs::remove_file(invalidation_file_path(path)).is_ok()
                || !invalidation_file_path(path).exists()
            {
                state.invalidated_paths.clear();
            }
        }
    }
}

fn bounded_cache_file(state: &CacheState, max_bytes: usize) -> CacheFile {
    #[derive(Clone, Copy)]
    enum Entry<'a> {
        Hash(&'a FileMetadataKey, &'a CachedHash),
    }
    let mut candidates = state
        .hashes
        .iter()
        .map(|(key, entry)| (entry.last_used, key.path.clone(), Entry::Hash(key, entry)))
        .collect::<Vec<_>>();
    candidates.sort_by(|left, right| right.0.cmp(&left.0).then_with(|| left.1.cmp(&right.1)));

    let mut file = CacheFile {
        version: CACHE_VERSION,
        hashes: Vec::new(),
        integrity: "0".repeat(64),
    };
    let mut encoded_size = serde_json::to_vec(&file).map_or(max_bytes, |bytes| bytes.len());
    for (_, _, entry) in candidates {
        let (entry_size, separator_size) = match entry {
            Entry::Hash(key, cached) => (
                persisted_hash_size(key, &cached.value, cached.last_used),
                usize::from(!file.hashes.is_empty()),
            ),
        };
        if encoded_size
            .saturating_add(separator_size)
            .saturating_add(entry_size)
            > max_bytes
        {
            continue;
        }
        encoded_size += separator_size + entry_size;
        match entry {
            Entry::Hash(key, cached) => file.hashes.push(PersistedHash {
                key: key.clone(),
                digest: cached.value.clone(),
                last_used: cached.last_used,
            }),
        }
    }
    file.integrity = cache_integrity(&file).unwrap_or_default();
    file
}

fn persisted_hash_size(key: &FileMetadataKey, digest: &str, last_used: u64) -> usize {
    serde_json::to_vec(&PersistedHash {
        key: key.clone(),
        digest: digest.to_owned(),
        last_used,
    })
    .map_or(usize::MAX, |bytes| bytes.len())
}

fn invalidation_file_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(".invalidations");
    PathBuf::from(name)
}

fn persist_invalidations(cache_file: &Path, state: &CacheState) {
    let invalidation_file = invalidation_file_path(cache_file);
    let mut paths = state.invalidated_paths.iter().cloned().collect::<Vec<_>>();
    paths.sort();
    let Ok(bytes) = serde_json::to_vec(&InvalidationFile { paths }) else {
        let _ = fs::remove_file(cache_file);
        return;
    };
    if bytes.len() as u64 > MAX_INVALIDATION_FILE_BYTES {
        let _ = fs::remove_file(cache_file);
        let _ = fs::remove_file(invalidation_file);
        return;
    }
    let Some(parent) = invalidation_file.parent() else {
        let _ = fs::remove_file(cache_file);
        return;
    };
    if fs::create_dir_all(parent).is_err() {
        let _ = fs::remove_file(cache_file);
        return;
    }
    let Ok(mut temp) = tempfile::Builder::new()
        .prefix(".elef-derived-index-invalidations-")
        .suffix(".tmp")
        .tempfile_in(parent)
    else {
        let _ = fs::remove_file(cache_file);
        return;
    };
    use std::io::Write as _;
    if temp.write_all(&bytes).is_err() || temp.persist(&invalidation_file).is_err() {
        let _ = fs::remove_file(cache_file);
    }
}

fn load_cache(path: &Path, state: &mut CacheState) {
    let invalidation_path = invalidation_file_path(path);
    match fs::symlink_metadata(&invalidation_path) {
        Ok(metadata)
            if metadata.file_type().is_symlink()
                || !metadata.is_file()
                || metadata.len() > MAX_INVALIDATION_FILE_BYTES =>
        {
            return;
        }
        Ok(_) => {
            let Ok(bytes) = fs::read(&invalidation_path) else {
                return;
            };
            let Ok(invalidated) = serde_json::from_slice::<InvalidationFile>(&bytes) else {
                return;
            };
            state.invalidated_paths.extend(invalidated.paths);
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return,
    }
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return;
    };
    if metadata.file_type().is_symlink()
        || !metadata.is_file()
        || metadata.len() > MAX_CACHE_FILE_BYTES
    {
        return;
    }
    let Ok(file) = fs::File::open(path) else {
        return;
    };
    let Ok(cache) = serde_json::from_reader::<_, CacheFile>(std::io::BufReader::new(file)) else {
        return;
    };
    if cache.version != CACHE_VERSION
        || cache_integrity(&cache).as_deref() != Some(cache.integrity.as_str())
    {
        return;
    }
    for entry in cache.hashes {
        if state.invalidated_paths.contains(&entry.key.path) {
            continue;
        }
        if entry.digest.len() != 64 || !entry.digest.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            continue;
        }
        state.clock = state.clock.max(entry.last_used);
        if let Some(previous_used_at) = state.hashes.get(&entry.key).map(|cached| cached.last_used)
        {
            state
                .hash_lru
                .remove(&(previous_used_at, entry.key.clone()));
        }
        state.hashes.insert(
            entry.key.clone(),
            CachedHash {
                value: entry.digest,
                last_used: entry.last_used,
                verified_this_process: false,
            },
        );
        state.hash_lru.insert((entry.last_used, entry.key));
    }
    state.prune_hashes();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn bounded_search_normalization_respects_utf8_byte_limits_and_host_semantics() {
        let (prefix, overflow) = normalize_search_text_bounded("a😀b", 2);

        assert_eq!(prefix, "a");
        assert!(overflow);
        assert!(prefix.len() <= 2);
        assert_eq!(
            normalize_search_text("A\u{feff}Σ café\u{0085}X"),
            "a ς cafe\u{0085}x"
        );
    }

    #[test]
    fn search_projection_removes_comments_and_incomplete_projection_is_title_only() {
        let source = "before😀<!-- hidden-search-needle -->after";
        let start = source.find("<!--").unwrap();
        let end = source.find("-->").unwrap() + 3;
        let from = source[..start].chars().count() as u64;
        let to = source[..end].chars().count() as u64;
        let fields = build_search_fields_with_projection(
            source.to_owned(),
            "# visible heading",
            &[],
            &["visible alias".to_owned()],
            &[crate::types::SearchSourceRange { from, to }],
            true,
        );

        assert_eq!(fields.source.as_ref(), "before😀after");
        assert!(!fields.normalized_source.contains("hidden-search-needle"));
        assert_eq!(
            fields.source_removed_ranges.as_ref(),
            &[(start as u64, end as u64)]
        );
        assert_eq!(fields.source_bytes, source.len() as u64);

        let incomplete = build_search_fields_with_projection(
            source.to_owned(),
            "# hidden heading",
            &[],
            &["hidden alias".to_owned()],
            &[],
            false,
        );
        assert!(incomplete.source.is_empty());
        assert!(incomplete.normalized_source.is_empty());
        assert!(incomplete.headings.is_empty());
        assert!(incomplete.aliases.is_empty());
    }

    #[test]
    fn multi_clause_overflow_scan_streams_each_source_window_once() {
        let clauses = (0..16)
            .map(|index| format!("suffixneedle{index:02}"))
            .collect::<Vec<_>>();
        let source = format!(
            "{} {}",
            "x".repeat(NORMALIZED_SCAN_CHUNK_BYTES * 2),
            clauses.join(" ")
        );
        let mut scanned_windows = 0;
        let mut maximum_window_bytes = 0;
        let offsets = find_normalized_search_offsets_for_clauses_with_observer(
            &source,
            &clauses,
            70,
            |bytes| {
                scanned_windows += 1;
                maximum_window_bytes = maximum_window_bytes.max(bytes);
            },
        );

        assert_eq!(offsets.len(), clauses.len());
        assert_eq!(
            scanned_windows,
            source.len().div_ceil(NORMALIZED_SCAN_CHUNK_BYTES)
        );
        assert!(maximum_window_bytes <= NORMALIZED_SCAN_CHUNK_BYTES);
        assert!(
            clauses
                .iter()
                .all(|clause| source[offsets[clause].0..].starts_with(clause))
        );
    }

    #[test]
    fn overflow_scan_keeps_long_transparent_runs_bounded_and_matches_across_whitespace() {
        let source = "'".repeat(NORMALIZED_SCAN_CHUNK_BYTES * 3 + 17);
        let clauses = vec!["not-present".to_owned()];
        let mut maximum_window_bytes = 0;
        let offsets = find_normalized_search_offsets_for_clauses_with_observer(
            &source,
            &clauses,
            70,
            |bytes| maximum_window_bytes = maximum_window_bytes.max(bytes),
        );

        assert!(offsets.is_empty());
        assert!(maximum_window_bytes <= NORMALIZED_SCAN_CHUNK_BYTES);

        let ignorables = "'".repeat(NORMALIZED_SCAN_CHUNK_BYTES + 29);
        let medial_source = format!("AΣ{ignorables}B");
        let medial_clause = vec!["σ".to_owned(), "ς".to_owned()];
        let medial_offsets =
            find_normalized_search_offsets_for_clauses(&medial_source, &medial_clause, 70);
        assert_eq!(medial_offsets["σ"].0, 1);
        assert!(!medial_offsets.contains_key("ς"));

        let final_source = format!("AΣ{ignorables}");
        let final_clause = vec!["σ".to_owned(), "ς".to_owned()];
        let final_offsets =
            find_normalized_search_offsets_for_clauses(&final_source, &final_clause, 70);
        assert_eq!(final_offsets["ς"].0, 1);
        assert!(!final_offsets.contains_key("σ"));

        let phrase_source = format!("left{}right", " ".repeat(NORMALIZED_SCAN_CHUNK_BYTES * 2));
        let phrase = vec!["left right".to_owned()];
        let phrase_offsets =
            find_normalized_search_offsets_for_clauses(&phrase_source, &phrase, 70);

        assert_eq!(phrase_offsets["left right"].0, 0);
    }

    #[test]
    fn overflow_scan_preserves_pending_space_before_case_ignorable_punctuation() {
        let source = "AΣ\u{feff}'B";
        let clauses = vec!["σ 'b".to_owned()];

        assert_eq!(normalize_search_text(source), "aσ 'b");
        assert!(
            find_normalized_search_offsets_for_clauses(source, &clauses, 70).contains_key("σ 'b")
        );
    }

    #[test]
    fn repeated_contextual_sigma_shares_one_query_sized_offset_ring() {
        let sigma_pairs = 2_000;
        let query = format!("{}b", "aσ".repeat(sigma_pairs));
        let source = "AΣ".repeat(sigma_pairs);
        let mut scanner = OverflowSearchScanner::new(std::slice::from_ref(&query), 70);

        scanner.feed_source_chunk(&source, 0);

        assert_eq!(scanner.states.len(), 2);
        assert!(Arc::ptr_eq(
            &scanner.states[0].offsets,
            &scanner.states[1].offsets
        ));
        assert_eq!(scanner.ring.len(), query.chars().count() + 71);
        let source_bytes = source.len();
        scanner.feed_source_chunk("B", source_bytes);
        let offsets = scanner.finish();

        assert_eq!(offsets.get(&query), Some(&(0, source.len() + 1, 0)));
    }

    #[test]
    fn atomic_same_size_replacement_with_preserved_mtime_changes_the_cache_key() {
        use std::fs::{File, FileTimes};

        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("source.md");
        let replacement = directory.path().join("replacement.md");
        let previous_path = directory.path().join("previous.md");
        fs::write(&path, "old text").unwrap();
        let previous_key = FileMetadataKey::read(&path).unwrap();
        let previous_modified = fs::metadata(&path).unwrap().modified().unwrap();
        fs::write(&replacement, "new text").unwrap();
        File::open(&replacement)
            .unwrap()
            .set_times(FileTimes::new().set_modified(previous_modified))
            .unwrap();
        fs::rename(&path, &previous_path).unwrap();
        fs::rename(&replacement, &path).unwrap();

        let replacement_key = FileMetadataKey::read(&path).unwrap();

        assert_eq!(previous_key.size, replacement_key.size);
        assert_eq!(previous_key.modified_ns, replacement_key.modified_ns);
        assert_ne!(previous_key, replacement_key);
    }

    #[test]
    fn uncacheable_preview_versions_are_never_reused() {
        let key = FileMetadataKey {
            path: "source.md".into(),
            modified_ns: 7,
            changed_ns: 7,
            identity: 0,
            cacheable: false,
            size: 12,
        };

        assert_ne!(key.preview_version(), key.preview_version());
    }

    #[test]
    fn persisted_cache_keeps_recent_hashes_within_the_serialized_size_bound() {
        let mut state = CacheState::default();
        for (path, last_used) in [("older".repeat(10), 1), ("recent".to_owned(), 2)] {
            let key = FileMetadataKey {
                path: path.repeat(8),
                modified_ns: 1,
                changed_ns: 1,
                identity: 1,
                cacheable: true,
                size: 1,
            };
            state.hashes.insert(
                key.clone(),
                CachedHash {
                    value: path.repeat(32),
                    last_used,
                    verified_this_process: true,
                },
            );
            state.hash_lru.insert((last_used, key));
        }
        let recent = state
            .hashes
            .iter()
            .find(|(key, _)| key.path.starts_with("recent"))
            .map(|(key, entry)| PersistedHash {
                key: key.clone(),
                digest: entry.value.clone(),
                last_used: entry.last_used,
            })
            .unwrap();
        let base_size = serde_json::to_vec(&CacheFile {
            version: CACHE_VERSION,
            hashes: Vec::new(),
            integrity: "0".repeat(64),
        })
        .unwrap()
        .len();
        let max_bytes = base_size + serde_json::to_vec(&recent).unwrap().len();

        let retained = bounded_cache_file(&state, max_bytes);

        assert_eq!(retained.hashes.len(), 1);
        assert_eq!(retained.hashes[0].last_used, 2);
        assert!(serde_json::to_vec(&retained).unwrap().len() <= max_bytes);
    }

    #[test]
    fn hash_and_search_lru_keep_recently_used_entries() {
        let mut state = CacheState::default();
        let hash_old = FileMetadataKey {
            path: "hash-old".into(),
            modified_ns: 1,
            changed_ns: 1,
            identity: 1,
            cacheable: true,
            size: 1,
        };
        let hash_recent = FileMetadataKey {
            path: "hash-recent".into(),
            ..hash_old.clone()
        };
        for (key, last_used) in [(&hash_old, 1), (&hash_recent, 2)] {
            state.hashes.insert(
                key.clone(),
                CachedHash {
                    value: "a".repeat(64),
                    last_used,
                    verified_this_process: true,
                },
            );
            state.hash_lru.insert((last_used, key.clone()));
        }
        state.touch_hash(&hash_old, 3);
        state.prune_hashes_to(1);
        assert!(state.hashes.contains_key(&hash_old));
        assert!(!state.hashes.contains_key(&hash_recent));

        let search_old = FileMetadataKey {
            path: "search-old".into(),
            ..hash_old.clone()
        };
        let search_recent = FileMetadataKey {
            path: "search-recent".into(),
            ..hash_old
        };
        for (key, last_used, source) in [
            (&search_old, 1, "older source"),
            (&search_recent, 2, "recent source"),
        ] {
            let fields = Arc::new(build_search_fields(source.into(), "", &[], &[]));
            state.source_bytes += fields.cache_size(key);
            state.search.insert(
                key.clone(),
                CachedValue {
                    value: fields,
                    last_used,
                },
            );
            state.search_lru.insert((last_used, key.clone()));
        }
        state.touch_search(&search_old, 3);
        let retained_bytes = state.search[&search_old].value.cache_size(&search_old);
        state.prune_sources_to(retained_bytes);
        assert!(state.search.contains_key(&search_old));
        assert!(!state.search.contains_key(&search_recent));
        assert_eq!(state.source_bytes, retained_bytes);
    }

    #[test]
    fn derived_hashes_persist_and_change_when_file_metadata_changes() {
        let directory = tempfile::tempdir().unwrap();
        let file_path = directory.path().join("source.md");
        let cache_path = directory.path().join("app-cache/library-index.json");
        fs::write(&file_path, "first").unwrap();
        let first_key = FileMetadataKey::read(&file_path).unwrap();

        let index = DerivedIndex::new(Some(cache_path.clone()));
        index.cache_hash(first_key.clone(), "a".repeat(64));
        index.persist();
        assert_eq!(index.cached_hash(&first_key), Some("a".repeat(64)));

        let reopened = DerivedIndex::new(Some(cache_path));
        assert_eq!(reopened.cached_hash(&first_key), Some("a".repeat(64)));
        assert!(reopened.cached_verified_hash(&first_key).is_none());
        reopened.cache_hash(first_key.clone(), "a".repeat(64));
        assert_eq!(
            reopened.cached_verified_hash(&first_key),
            Some("a".repeat(64))
        );
        let mut file = fs::OpenOptions::new()
            .append(true)
            .open(&file_path)
            .unwrap();
        file.write_all(b" changed").unwrap();
        let changed_key = FileMetadataKey::read(&file_path).unwrap();
        assert_ne!(first_key, changed_key);
        assert_eq!(reopened.cached_hash(&changed_key), None);

        fs::write(&file_path, "other").unwrap();
        let overwritten_key = FileMetadataKey::read(&file_path).unwrap();
        #[cfg(unix)]
        assert_ne!(changed_key, overwritten_key);
    }

    #[test]
    fn search_cache_is_invalidated_by_path() {
        let directory = tempfile::tempdir().unwrap();
        let file_path = directory.path().join("source.md");
        fs::write(&file_path, "source").unwrap();
        let key = FileMetadataKey::read(&file_path).unwrap();
        let index = DerivedIndex::new(None);
        index.cache_search_fields(
            key.clone(),
            SearchFields {
                source: Arc::from("source"),
                source_bytes: 6,
                normalized_source: Arc::from("source"),
                source_overflow: false,
                source_offsets: Arc::new(vec![(0, 0)]),
                source_removed_ranges: Arc::new(Vec::new()),
                source_projection_complete: true,
                aliases: Arc::from(""),
                normalized_aliases: Arc::from(""),
                aliases_overflow: false,
                headings: Arc::from(""),
                normalized_headings: Arc::from(""),
                headings_overflow: false,
                heading_text_offsets: Arc::new(vec![(0, 0)]),
            },
        );
        assert_eq!(
            index.cached_search_fields(&key).unwrap().source.as_ref(),
            "source"
        );
        index.invalidate_path(&file_path);
        assert!(index.cached_search_fields(&key).is_none());
    }
}
