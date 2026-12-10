//! Disposable on-disk substring postings for desktop Work search.
//!
//! The index is keyed by source file metadata and lives beside the app-cache
//! JSON index, never in the portable library. FTS5 stores only trigram
//! postings; one- and two-character queries use a compact exact gram table.
//! Markdown remains authoritative and is read again for changed sources and
//! bounded content excerpts. Heading excerpts use bounded shared projections.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, ErrorCode, OptionalExtension, params};

use crate::types::CoreError;

const SEARCH_INDEX_SCHEMA_VERSION: u32 = 11;
const SEARCH_INDEX_MAX_PAGES: u32 = 2_097_152; // 8 GiB with 4 KiB pages.
const SEARCH_INDEX_MAX_BYTES: u64 = 8 * 1024 * 1024 * 1024;
const MAX_HEADING_EXCERPT_WINDOW_BYTES: usize = 128 * 1024;
const MAX_SHORT_GRAMS_PER_FIELD: usize = 100_000;
const FIELD_TITLE: u8 = 0;
const FIELD_ALIASES: u8 = 1;
const FIELD_HEADINGS: u8 = 2;
const FIELD_CONTENT: u8 = 3;

#[derive(Debug)]
pub(crate) struct SearchIndexHit {
    pub(crate) work_id: String,
    pub(crate) updated_ns: u128,
    /// One field bit mask per query clause; bits are title, headings, content.
    pub(crate) clause_fields: Vec<u8>,
    /// Short-gram overflow fields are possible matches that need exact source
    /// verification before they can affect ranking.
    pub(crate) uncertain_fields: Vec<u8>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct SourceExcerptOffset {
    pub(crate) source_offset: u64,
    pub(crate) removed_ranges: Vec<(u64, u64)>,
}

pub(crate) struct SearchIndexWork<'a> {
    pub(crate) work_id: &'a str,
    pub(crate) fingerprint: &'a str,
    pub(crate) path: &'a str,
    pub(crate) updated_ns: u128,
    pub(crate) normalized_title: &'a str,
    pub(crate) raw_aliases: &'a str,
    pub(crate) normalized_aliases: &'a str,
    pub(crate) heading_projection: &'a str,
    pub(crate) normalized_headings: &'a str,
    pub(crate) normalized_content: &'a str,
    pub(crate) source_offsets: &'a [(u64, u64)],
    pub(crate) source_removed_ranges: &'a [(u64, u64)],
    pub(crate) heading_text_offsets: &'a [(u64, u64)],
}

struct CandidateMasks {
    work_id: String,
    updated_ns: u128,
    clause_fields: Vec<u8>,
    uncertain_fields: Vec<u8>,
}

pub(crate) struct SearchIndex {
    connection: Connection,
    enabled: bool,
    pending_disable: bool,
    max_bytes: u64,
    #[cfg(test)]
    fail_raw_aliases_for_tests: bool,
}

impl SearchIndex {
    pub(crate) fn open(cache_path: Option<PathBuf>) -> Result<Self, CoreError> {
        if let Some(path) = &cache_path
            && let Some(parent) = path.parent()
            && fs::create_dir_all(parent).is_err()
        {
            // The persistent index is disposable. If its app-cache directory
            // is unavailable, preserve search correctness through source scans.
            return Self::open_memory(false);
        }

        let connection = match open_connection(cache_path.as_deref()) {
            Ok(connection) => connection,
            Err(_) if cache_path.is_some() => return Self::open_memory(false),
            Err(error) => return Err(error),
        };
        if let Err(error) = initialize(&connection) {
            if let Some(path) = &cache_path {
                if is_cache_corruption(&error) {
                    drop(connection);
                    remove_cache_files(path);
                    if let Ok(connection) = open_connection(Some(path))
                        && initialize(&connection).is_ok()
                    {
                        return Ok(Self {
                            connection,
                            enabled: true,
                            pending_disable: false,
                            max_bytes: SEARCH_INDEX_MAX_BYTES,
                            #[cfg(test)]
                            fail_raw_aliases_for_tests: false,
                        });
                    }
                } else {
                    drop(connection);
                }
                // Busy, full, permission, and I/O errors leave a shared cache
                // untouched. The in-memory index is disabled so search falls
                // back to authoritative Markdown for this request.
                return Self::open_memory(false);
            }
            return Err(sql_error(error));
        }
        Ok(Self {
            connection,
            enabled: true,
            pending_disable: false,
            max_bytes: SEARCH_INDEX_MAX_BYTES,
            #[cfg(test)]
            fail_raw_aliases_for_tests: false,
        })
    }

    fn open_memory(enabled: bool) -> Result<Self, CoreError> {
        let connection = open_connection(None)?;
        initialize(&connection).map_err(sql_error)?;
        Ok(Self {
            connection,
            enabled,
            pending_disable: false,
            max_bytes: SEARCH_INDEX_MAX_BYTES,
            #[cfg(test)]
            fail_raw_aliases_for_tests: false,
        })
    }

    #[cfg(test)]
    pub(crate) fn set_max_bytes_for_tests(&mut self, max_bytes: u64) {
        self.max_bytes = max_bytes;
    }

    #[cfg(test)]
    pub(crate) fn disable_for_tests(&mut self) {
        self.enabled = false;
    }

    #[cfg(test)]
    pub(crate) fn fail_raw_aliases_for_tests(&mut self) {
        self.fail_raw_aliases_for_tests = true;
    }

    pub(crate) fn is_current(
        &mut self,
        work_id: &str,
        fingerprint: &str,
        normalized_title: &str,
    ) -> Result<bool, CoreError> {
        if !self.enabled {
            return Ok(false);
        }
        let current = self
            .connection
            .query_row(
                "SELECT fingerprint, title FROM search_documents WHERE work_id = ?1",
                [work_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional();
        let current = match current {
            Ok(current) => current,
            Err(_) => {
                self.enabled = false;
                return Ok(false);
            }
        };
        Ok(current.is_some_and(|(key, title)| key == fingerprint && title == normalized_title))
    }

    pub(crate) fn indexed_work_ids(&mut self) -> Result<HashSet<String>, CoreError> {
        if !self.enabled {
            return Ok(HashSet::new());
        }
        let result = self
            .connection
            .prepare("SELECT work_id FROM search_documents")
            .and_then(|mut statement| {
                statement
                    .query_map([], |row| row.get::<_, String>(0))?
                    .collect::<Result<HashSet<_>, _>>()
            });
        match result {
            Ok(ids) => Ok(ids),
            Err(_) => {
                self.enabled = false;
                Ok(HashSet::new())
            }
        }
    }

    /// Adds or replaces one derived row. `false` means this Work is too large
    /// for the bounded cache or the cache has reached its disk limit; callers
    /// must keep the original-source scan fallback for that Work.
    pub(crate) fn index_work(&mut self, work: SearchIndexWork<'_>) -> Result<bool, CoreError> {
        let SearchIndexWork {
            work_id,
            fingerprint,
            path,
            updated_ns,
            normalized_title,
            raw_aliases,
            normalized_aliases,
            heading_projection,
            normalized_headings,
            normalized_content,
            source_offsets,
            source_removed_ranges,
            heading_text_offsets,
        } = work;
        if !self.enabled {
            return Ok(false);
        }
        let estimated_bytes = normalized_title
            .len()
            .saturating_add(raw_aliases.len())
            .saturating_add(normalized_aliases.len())
            .saturating_add(heading_projection.len())
            .saturating_add(normalized_headings.len())
            .saturating_add(normalized_content.len())
            .saturating_add(source_offsets.len().saturating_mul(16))
            .saturating_add(source_removed_ranges.len().saturating_mul(16))
            .saturating_add(heading_text_offsets.len().saturating_mul(16))
            .saturating_mul(2)
            .saturating_add(64 * 1024) as u64;
        if estimated_bytes > SEARCH_INDEX_MAX_BYTES / 2 {
            if self.remove_work(work_id).is_err() {
                self.enabled = false;
            }
            return Ok(false);
        }
        if self.make_room(estimated_bytes).is_err() {
            self.enabled = false;
            return Ok(false);
        }

        let short_title = short_grams(normalized_title);
        let short_aliases = short_grams(normalized_aliases);
        let short_headings = short_grams(normalized_headings);
        let short_content = short_grams(normalized_content);
        let overflow_mask = u8::from(short_title.overflow) << FIELD_TITLE
            | u8::from(short_aliases.overflow) << FIELD_ALIASES
            | u8::from(short_headings.overflow) << FIELD_HEADINGS
            | u8::from(short_content.overflow) << FIELD_CONTENT;
        let encoded_source_offsets = encode_source_offsets(source_offsets);
        let encoded_source_removed_ranges = encode_source_offsets(source_removed_ranges);
        let encoded_heading_text_offsets = encode_source_offsets(heading_text_offsets);

        // Keep every write in one transaction so SQLITE_FULL at any insert
        // point rolls back cleanly and falls back to Markdown for this Work.
        let result = (|| -> Result<(), rusqlite::Error> {
            let transaction = self.connection.unchecked_transaction()?;
            let existing_id = transaction
                .query_row(
                    "SELECT id FROM search_documents WHERE work_id = ?1",
                    [work_id],
                    |row| row.get::<_, i64>(0),
                )
                .optional()?;
            let document_id = if let Some(id) = existing_id {
                transaction.execute("DELETE FROM search_fts WHERE rowid = ?1", [id])?;
                transaction.execute("DELETE FROM search_grams WHERE document_id = ?1", [id])?;
                transaction.execute(
                    "DELETE FROM search_short_overflow WHERE document_id = ?1",
                    [id],
                )?;
                transaction.execute(
                    "UPDATE search_documents
                     SET path = ?2, fingerprint = ?3, updated_ns = ?4,
                         title = ?5, aliases_raw = ?6, short_overflow = ?7, last_used = ?8,
                         aliases_normalized = ?11, heading_projection = ?12,
                         source_offsets = ?9, heading_text_offsets = ?10,
                         source_removed_ranges = ?13
                     WHERE id = ?1",
                    params![
                        id,
                        path,
                        fingerprint,
                        updated_ns.to_string(),
                        normalized_title,
                        raw_aliases,
                        overflow_mask,
                        timestamp_now(),
                        encoded_source_offsets,
                        encoded_heading_text_offsets,
                        normalized_aliases,
                        heading_projection,
                        encoded_source_removed_ranges
                    ],
                )?;
                id
            } else {
                transaction.execute(
                    "INSERT INTO search_documents
                     (work_id, path, fingerprint, updated_ns, title, aliases_raw, short_overflow, last_used, source_offsets, heading_text_offsets, aliases_normalized, heading_projection, source_removed_ranges)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                    params![
                        work_id,
                        path,
                        fingerprint,
                        updated_ns.to_string(),
                        normalized_title,
                        raw_aliases,
                        overflow_mask,
                        timestamp_now(),
                        encoded_source_offsets,
                        encoded_heading_text_offsets,
                        normalized_aliases,
                        heading_projection,
                        encoded_source_removed_ranges
                    ],
                )?;
                transaction.last_insert_rowid()
            };

            transaction.execute(
                "INSERT INTO search_fts(rowid, title, aliases, headings, content)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    document_id,
                    normalized_title,
                    normalized_aliases,
                    normalized_headings,
                    normalized_content
                ],
            )?;
            {
                let mut statement = transaction.prepare_cached(
                    "INSERT INTO search_short_overflow(document_id, field) VALUES (?1, ?2)",
                )?;
                for field in 0..4 {
                    if overflow_mask & (1 << field) != 0 {
                        statement.execute(params![document_id, field])?;
                    }
                }
            }
            {
                let mut statement = transaction.prepare_cached(
                    "INSERT INTO search_grams(document_id, field, gram, position) VALUES (?1, ?2, ?3, ?4)",
                )?;
                for (field, grams) in [
                    (FIELD_TITLE, short_title.grams),
                    (FIELD_ALIASES, short_aliases.grams),
                    (FIELD_HEADINGS, short_headings.grams),
                    (FIELD_CONTENT, short_content.grams),
                ] {
                    for (gram, position) in grams {
                        statement.execute(params![document_id, field, gram, position as i64])?;
                    }
                }
            }
            transaction.commit()
        })();
        match result {
            Ok(()) => Ok(true),
            Err(error) if is_disk_full(&error) => {
                self.enabled = false;
                Ok(false)
            }
            Err(_) => {
                self.enabled = false;
                Ok(false)
            }
        }
    }

    pub(crate) fn remove_missing(&mut self, work_ids: &HashSet<String>) -> Result<(), CoreError> {
        if !self.enabled {
            return Ok(());
        }
        let stored_ids = {
            let statement = self
                .connection
                .prepare("SELECT work_id FROM search_documents");
            let Ok(mut statement) = statement else {
                self.enabled = false;
                return Ok(());
            };
            match statement
                .query_map([], |row| row.get::<_, String>(0))
                .and_then(|rows| rows.collect::<Result<Vec<_>, _>>())
            {
                Ok(ids) => ids,
                Err(_) => {
                    self.enabled = false;
                    return Ok(());
                }
            }
        };
        for id in stored_ids {
            if !work_ids.contains(&id) && self.remove_work(&id).is_err() {
                self.enabled = false;
                return Ok(());
            }
        }
        Ok(())
    }

    pub(crate) fn search(&mut self, clauses: &[String]) -> Result<Vec<SearchIndexHit>, CoreError> {
        if !self.enabled {
            return Ok(Vec::new());
        }
        match self.search_inner(clauses) {
            Ok(hits) => Ok(hits),
            Err(_) => {
                self.enabled = false;
                Ok(Vec::new())
            }
        }
    }

    fn search_inner(&self, clauses: &[String]) -> Result<Vec<SearchIndexHit>, CoreError> {
        let mut candidate_masks = HashMap::<i64, CandidateMasks>::new();
        for (clause_index, clause) in clauses.iter().enumerate() {
            let mut clause_matches = HashMap::<i64, (u8, u8, String, u128)>::new();
            for field in [FIELD_TITLE, FIELD_ALIASES, FIELD_HEADINGS, FIELD_CONTENT] {
                let mut statement = if clause.chars().count() >= 3 {
                    self.connection
                        .prepare_cached(
                            "SELECT search_fts.rowid, 1, documents.work_id, documents.updated_ns
                             FROM search_fts
                             JOIN search_documents AS documents ON documents.id = search_fts.rowid
                             WHERE search_fts MATCH ?1",
                        )
                        .map_err(sql_error)?
                } else {
                    self.connection
                        .prepare_cached(
                            "SELECT grams.document_id, 1, documents.work_id, documents.updated_ns
                             FROM search_grams AS grams
                             JOIN search_documents AS documents ON documents.id = grams.document_id
                             WHERE grams.gram = ?1 AND grams.field = ?2
                             UNION
                             SELECT documents.id, 0, documents.work_id, documents.updated_ns
                             FROM search_short_overflow AS overflow
                             JOIN search_documents AS documents ON documents.id = overflow.document_id
                             WHERE overflow.field = ?3",
                        )
                        .map_err(sql_error)?
                };
                let rows = if clause.chars().count() >= 3 {
                    let field_name = match field {
                        FIELD_TITLE => "title",
                        FIELD_ALIASES => "aliases",
                        FIELD_HEADINGS => "headings",
                        _ => "content",
                    };
                    let query = format!("{field_name} : \"{}\"", clause.replace('"', "\"\""));
                    statement
                        .query_map([query], |row| {
                            Ok((
                                row.get::<_, i64>(0)?,
                                row.get::<_, bool>(1)?,
                                row.get::<_, String>(2)?,
                                row.get::<_, String>(3)?.parse::<u128>().unwrap_or_default(),
                            ))
                        })
                        .map_err(sql_error)?
                        .collect::<Result<Vec<_>, _>>()
                        .map_err(sql_error)?
                } else {
                    statement
                        .query_map(params![clause, field, field], |row| {
                            Ok((
                                row.get::<_, i64>(0)?,
                                row.get::<_, bool>(1)?,
                                row.get::<_, String>(2)?,
                                row.get::<_, String>(3)?.parse::<u128>().unwrap_or_default(),
                            ))
                        })
                        .map_err(sql_error)?
                        .collect::<Result<Vec<_>, _>>()
                        .map_err(sql_error)?
                };
                for (id, is_exact, work_id, updated_ns) in rows {
                    let entry = clause_matches
                        .entry(id)
                        .or_insert_with(|| (0, 0, work_id, updated_ns));
                    if is_exact {
                        entry.0 |= 1 << field;
                    } else {
                        // Overflow rows have no indexed short grams for this
                        // field and are verified against Markdown by the caller.
                        entry.1 |= 1 << field;
                    }
                }
            }
            for (id, (exact, uncertain, work_id, updated_ns)) in clause_matches {
                let masks = candidate_masks.entry(id).or_insert_with(|| CandidateMasks {
                    work_id,
                    updated_ns,
                    clause_fields: vec![0; clauses.len()],
                    uncertain_fields: vec![0; clauses.len()],
                });
                masks.clause_fields[clause_index] = exact;
                masks.uncertain_fields[clause_index] = uncertain;
            }
        }

        let mut hits = Vec::new();
        for masks in candidate_masks.into_values() {
            if masks
                .clause_fields
                .iter()
                .zip(&masks.uncertain_fields)
                .all(|(exact, uncertain)| exact != &0 || uncertain != &0)
            {
                hits.push(SearchIndexHit {
                    work_id: masks.work_id,
                    updated_ns: masks.updated_ns,
                    clause_fields: masks.clause_fields,
                    uncertain_fields: masks.uncertain_fields,
                });
            }
        }
        Ok(hits)
    }

    /// Fetch normalized aliases only for short-query overflow candidates.
    /// The common search path never copies alias text for the whole library.
    pub(crate) fn alias_matches(&self, work_id: &str, clause: &str) -> Result<bool, CoreError> {
        if !self.enabled {
            return Ok(false);
        }
        self.connection
            .query_row(
                "SELECT instr(aliases_normalized, ?2) > 0 FROM search_documents WHERE work_id = ?1",
                params![work_id, clause],
                |row| row.get(0),
            )
            .optional()
            .map(|value| value.unwrap_or(false))
            .map_err(sql_error)
    }

    /// Raw display aliases are read only for final alias excerpts.
    pub(crate) fn raw_aliases(&mut self, work_id: &str) -> Result<String, CoreError> {
        if !self.enabled {
            return Ok(String::new());
        }
        #[cfg(test)]
        if self.fail_raw_aliases_for_tests {
            self.pending_disable = true;
            return Ok(String::new());
        }
        let aliases = self
            .connection
            .query_row(
                "SELECT aliases_raw FROM search_documents WHERE work_id = ?1",
                [work_id],
                |row| row.get(0),
            )
            .optional()
            .map(|value| value.unwrap_or_default());
        match aliases {
            Ok(aliases) => Ok(aliases),
            Err(_) => {
                // This display-only read comes from a disposable sidecar. A
                // damaged cache must not fail this search's remaining
                // excerpts. Defer disabling until its excerpt pass completes.
                self.pending_disable = true;
                Ok(String::new())
            }
        }
    }

    pub(crate) fn finish_excerpt_pass(&mut self) {
        if self.pending_disable {
            self.enabled = false;
            self.pending_disable = false;
        }
    }

    /// Maps a matched normalized content position back to a nearby byte
    /// offset in the authoritative Markdown file for a bounded content slice.
    pub(crate) fn source_excerpt_offset(
        &self,
        work_id: &str,
        clause: &str,
    ) -> Result<Option<SourceExcerptOffset>, CoreError> {
        if !self.enabled {
            return Ok(None);
        }
        let Some((document_id, source_offsets, removed_ranges)) = self
            .connection
            .query_row(
                "SELECT id, source_offsets, source_removed_ranges FROM search_documents WHERE work_id = ?1",
                [work_id],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, Vec<u8>>(1)?,
                        row.get::<_, Vec<u8>>(2)?,
                    ))
                },
            )
            .optional()
            .map_err(sql_error)?
        else {
            return Ok(None);
        };
        let Some(normalized_position) =
            self.normalized_match_position(document_id, FIELD_CONTENT, "content", clause)?
        else {
            return Ok(None);
        };
        // The excerpt read is byte-bounded, so start near the match itself.
        // A context checkpoint can be far away in raw Markdown when a long
        // whitespace run collapses to one normalized separator.
        Ok(
            nearest_encoded_offset(&source_offsets, normalized_position).map(|(_, source)| {
                SourceExcerptOffset {
                    source_offset: source,
                    removed_ranges: decode_source_offsets(&removed_ranges),
                }
            }),
        )
    }

    /// Returns a bounded slice of the shared heading projection around its
    /// first indexed match. The projection was produced by work-model, so this
    /// path preserves heading/fence semantics without reparsing Markdown.
    pub(crate) fn heading_excerpt_window(
        &self,
        work_id: &str,
        clause: &str,
    ) -> Result<Option<(String, bool, bool)>, CoreError> {
        if !self.enabled {
            return Ok(None);
        }
        let Some((document_id, heading_text_offsets)) = self
            .connection
            .query_row(
                "SELECT id, heading_text_offsets
                 FROM search_documents WHERE work_id = ?1",
                [work_id],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, Vec<u8>>(1)?)),
            )
            .optional()
            .map_err(sql_error)?
        else {
            return Ok(None);
        };
        let Some(normalized_position) =
            self.normalized_match_position(document_id, FIELD_HEADINGS, "headings", clause)?
        else {
            return Ok(None);
        };
        let Some((_, projection_offset)) = nearest_encoded_offset(
            &heading_text_offsets,
            normalized_position.saturating_sub(70),
        ) else {
            return Ok(None);
        };
        let Ok(start) = i64::try_from(projection_offset.saturating_add(1)) else {
            return Ok(None);
        };
        let (window, projection_len) = self
            .connection
            .query_row(
                "SELECT substr(CAST(heading_projection AS BLOB), ?2, ?3),
                        length(CAST(heading_projection AS BLOB))
                 FROM search_documents WHERE id = ?1",
                params![document_id, start, MAX_HEADING_EXCERPT_WINDOW_BYTES as i64],
                |row| Ok((row.get::<_, Vec<u8>>(0)?, row.get::<_, i64>(1)?)),
            )
            .optional()
            .map_err(sql_error)?
            .unwrap_or_default();
        let valid_len = match std::str::from_utf8(&window) {
            Ok(_) => window.len(),
            Err(error) if error.error_len().is_none() => error.valid_up_to(),
            Err(_) => return Ok(None),
        };
        let Ok(window) = std::str::from_utf8(&window[..valid_len]) else {
            return Ok(None);
        };
        if window.is_empty() {
            return Ok(None);
        }
        let window_end = projection_offset.saturating_add(valid_len as u64);
        Ok(Some((
            window.to_owned(),
            projection_offset > 0,
            window_end < projection_len.max(0) as u64,
        )))
    }

    fn normalized_match_position(
        &self,
        document_id: i64,
        selected_field: u8,
        column_name: &str,
        clause: &str,
    ) -> Result<Option<u64>, CoreError> {
        let normalized_position = if clause.chars().count() >= 3 {
            let grams = clause.chars().collect::<Vec<_>>();
            let grams = grams
                .windows(3)
                .map(|window| window.iter().collect::<String>())
                .collect::<Vec<_>>();
            let values = grams
                .iter()
                .enumerate()
                .map(|(index, _)| format!("({index}, ?{})", index + 3))
                .collect::<Vec<_>>()
                .join(", ");
            let sql = format!(
                "WITH query_grams(position, term) AS (VALUES {values})
                 SELECT v.offset - q.position AS match_position
                 FROM search_fts_vocab AS v JOIN query_grams AS q ON q.term = v.term
                 WHERE v.doc = ?1 AND v.col = ?2
                 GROUP BY match_position
                 HAVING count(*) = (SELECT count(*) FROM query_grams)
                 ORDER BY match_position LIMIT 1"
            );
            let mut values = Vec::with_capacity(grams.len() + 2);
            values.push(rusqlite::types::Value::Integer(document_id));
            values.push(rusqlite::types::Value::Text(column_name.to_owned()));
            values.extend(grams.into_iter().map(rusqlite::types::Value::Text));
            self.connection
                .query_row(&sql, rusqlite::params_from_iter(values), |row| {
                    row.get::<_, i64>(0)
                })
                .optional()
                .map_err(sql_error)?
                .map(|position| position.max(0) as u64)
        } else {
            self.connection
                .query_row(
                    "SELECT position FROM search_grams
                     WHERE document_id = ?1 AND field = ?2 AND gram = ?3",
                    params![document_id, selected_field, clause],
                    |row| row.get::<_, i64>(0),
                )
                .optional()
                .map_err(sql_error)?
                .map(|position| position.max(0) as u64)
        };
        Ok(normalized_position)
    }

    pub(crate) fn remove_work_for_fallback(&mut self, work_id: &str) {
        if self.enabled && self.remove_work(work_id).is_err() {
            self.enabled = false;
        }
    }

    pub(crate) fn is_enabled(&self) -> bool {
        self.enabled
    }

    pub(crate) fn touch(&mut self, work_ids: &[String]) -> Result<(), CoreError> {
        if !self.enabled {
            return Ok(());
        }
        let result = (|| -> Result<(), rusqlite::Error> {
            let transaction = self.connection.unchecked_transaction()?;
            {
                let mut statement = transaction.prepare_cached(
                    "UPDATE search_documents SET last_used = ?2 WHERE work_id = ?1",
                )?;
                let timestamp = timestamp_now();
                for id in work_ids {
                    statement.execute(params![id, timestamp])?;
                }
            }
            transaction.commit()
        })();
        if result.is_err() {
            self.enabled = false;
        }
        Ok(())
    }

    fn make_room(&mut self, estimated_bytes: u64) -> Result<(), CoreError> {
        loop {
            let (page_count, page_size, free_pages) = self
                .connection
                .query_row(
                    "SELECT
                       (SELECT page_count FROM pragma_page_count),
                       (SELECT page_size FROM pragma_page_size),
                       (SELECT freelist_count FROM pragma_freelist_count)",
                    [],
                    |row| {
                        Ok((
                            row.get::<_, i64>(0)?.max(0) as u64,
                            row.get::<_, i64>(1)?.max(0) as u64,
                            row.get::<_, i64>(2)?.max(0) as u64,
                        ))
                    },
                )
                .map_err(sql_error)?;
            let allocated = page_count
                .saturating_sub(free_pages)
                .saturating_mul(page_size);
            if allocated.saturating_add(estimated_bytes) <= self.max_bytes {
                return Ok(());
            }
            let oldest = self
                .connection
                .query_row(
                    "SELECT work_id FROM search_documents ORDER BY last_used, id LIMIT 1",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .optional()
                .map_err(sql_error)?;
            let Some(oldest) = oldest else {
                return Ok(());
            };
            self.remove_work(&oldest)?;
        }
    }

    fn remove_work(&mut self, work_id: &str) -> Result<(), CoreError> {
        if !self.enabled {
            return Ok(());
        }
        let transaction = self.connection.unchecked_transaction().map_err(sql_error)?;
        let document_id = transaction
            .query_row(
                "SELECT id FROM search_documents WHERE work_id = ?1",
                [work_id],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(sql_error)?;
        if let Some(document_id) = document_id {
            transaction
                .execute("DELETE FROM search_fts WHERE rowid = ?1", [document_id])
                .map_err(sql_error)?;
            transaction
                .execute(
                    "DELETE FROM search_grams WHERE document_id = ?1",
                    [document_id],
                )
                .map_err(sql_error)?;
            transaction
                .execute("DELETE FROM search_documents WHERE id = ?1", [document_id])
                .map_err(sql_error)?;
        }
        transaction.commit().map_err(sql_error)?;
        Ok(())
    }
}

struct ShortGrams {
    grams: Vec<(String, usize)>,
    overflow: bool,
}

fn short_grams(value: &str) -> ShortGrams {
    let mut grams = HashMap::new();
    let mut previous = None;
    for (position, character) in value.chars().enumerate() {
        grams.entry(character.to_string()).or_insert(position);
        if let Some(previous) = previous {
            let mut pair = String::new();
            pair.push(previous);
            pair.push(character);
            grams.entry(pair).or_insert(position - 1);
        }
        if grams.len() > MAX_SHORT_GRAMS_PER_FIELD {
            return ShortGrams {
                grams: Vec::new(),
                overflow: true,
            };
        }
        previous = Some(character);
    }
    let mut grams = grams.into_iter().collect::<Vec<_>>();
    grams.sort_by(|left, right| left.0.cmp(&right.0));
    ShortGrams {
        grams,
        overflow: false,
    }
}

fn encode_source_offsets(offsets: &[(u64, u64)]) -> Vec<u8> {
    let mut encoded = Vec::with_capacity(offsets.len().saturating_mul(16));
    for (normalized, source) in offsets {
        encoded.extend_from_slice(&normalized.to_le_bytes());
        encoded.extend_from_slice(&source.to_le_bytes());
    }
    encoded
}

fn decode_source_offsets(encoded: &[u8]) -> Vec<(u64, u64)> {
    encoded
        .as_chunks::<16>()
        .0
        .iter()
        .filter_map(|entry| {
            Some((
                u64::from_le_bytes(entry[0..8].try_into().ok()?),
                u64::from_le_bytes(entry[8..16].try_into().ok()?),
            ))
        })
        .collect()
}

fn nearest_encoded_offset(encoded: &[u8], target: u64) -> Option<(u64, u64)> {
    let mut nearest = None;
    for entry in encoded.as_chunks::<16>().0 {
        let normalized = u64::from_le_bytes(entry[0..8].try_into().ok()?);
        let offset = u64::from_le_bytes(entry[8..16].try_into().ok()?);
        if normalized > target {
            break;
        }
        nearest = Some((normalized, offset));
    }
    nearest
}

fn open_connection(path: Option<&Path>) -> Result<Connection, CoreError> {
    let connection = match path {
        Some(path) => Connection::open(path),
        None => Connection::open_in_memory(),
    }
    .map_err(sql_error)?;
    connection
        .busy_timeout(Duration::from_secs(5))
        .map_err(sql_error)?;
    connection
        .pragma_update(None, "foreign_keys", "ON")
        .map_err(sql_error)?;
    connection
        .pragma_update(None, "cache_size", -16_384)
        .map_err(sql_error)?;
    connection
        .pragma_update(None, "temp_store", "MEMORY")
        .map_err(sql_error)?;
    connection
        .pragma_update(None, "max_page_count", SEARCH_INDEX_MAX_PAGES)
        .map_err(sql_error)?;
    Ok(connection)
}

fn initialize(connection: &Connection) -> Result<(), rusqlite::Error> {
    let version =
        connection.pragma_query_value(None, "user_version", |row| row.get::<_, u32>(0))?;
    if version != SEARCH_INDEX_SCHEMA_VERSION {
        connection.execute_batch(
            "DROP TABLE IF EXISTS search_fts_vocab;
             DROP TABLE IF EXISTS search_fts;
             DROP TABLE IF EXISTS search_grams;
             DROP TABLE IF EXISTS search_documents;",
        )?;
    }
    let transaction = connection.unchecked_transaction()?;
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS search_documents (
           id INTEGER PRIMARY KEY,
           work_id TEXT NOT NULL UNIQUE,
           path TEXT NOT NULL,
           fingerprint TEXT NOT NULL,
           updated_ns TEXT NOT NULL,
           title TEXT NOT NULL,
           aliases_raw TEXT NOT NULL DEFAULT '',
           aliases_normalized TEXT NOT NULL DEFAULT '',
           heading_projection TEXT NOT NULL DEFAULT '',
           short_overflow INTEGER NOT NULL DEFAULT 0,
           last_used INTEGER NOT NULL,
           source_offsets BLOB NOT NULL DEFAULT X'',
           source_removed_ranges BLOB NOT NULL DEFAULT X'',
           heading_text_offsets BLOB NOT NULL DEFAULT X''
         );
         CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
           title, aliases, headings, content, content='', contentless_delete=1,
           tokenize='trigram'
         );
         CREATE VIRTUAL TABLE IF NOT EXISTS search_fts_vocab USING fts5vocab(search_fts, 'instance');
         CREATE TABLE IF NOT EXISTS search_grams (
           document_id INTEGER NOT NULL REFERENCES search_documents(id) ON DELETE CASCADE,
           field INTEGER NOT NULL,
           gram TEXT NOT NULL,
           position INTEGER NOT NULL,
           PRIMARY KEY(document_id, field, gram)
         ) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS search_grams_lookup
           ON search_grams(gram, field, document_id);
         CREATE TABLE IF NOT EXISTS search_short_overflow (
           document_id INTEGER NOT NULL REFERENCES search_documents(id) ON DELETE CASCADE,
           field INTEGER NOT NULL,
           PRIMARY KEY(field, document_id)
         ) WITHOUT ROWID;
         ",
    )?;
    transaction.pragma_update(None, "user_version", SEARCH_INDEX_SCHEMA_VERSION)?;
    transaction.commit()?;
    Ok(())
}

fn remove_cache_files(path: &Path) {
    let _ = fs::remove_file(path);
    let _ = fs::remove_file(path.with_extension("sqlite3-wal"));
    let _ = fs::remove_file(path.with_extension("sqlite3-shm"));
}

fn timestamp_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(i64::MAX as u128) as i64
}

fn is_disk_full(error: &rusqlite::Error) -> bool {
    matches!(error, rusqlite::Error::SqliteFailure(code, _) if code.code == ErrorCode::DiskFull)
}

fn is_cache_corruption(error: &rusqlite::Error) -> bool {
    matches!(
        error,
        rusqlite::Error::SqliteFailure(code, _)
            if matches!(code.code, ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase)
    )
}

fn sql_error(error: rusqlite::Error) -> CoreError {
    CoreError::Io(std::io::Error::other(error.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_excerpt_lookup_restores_comment_ranges_from_the_index() {
        let mut index = SearchIndex::open(None).unwrap();
        let source_offsets = [(0, 7)];
        let removed_ranges = [(19, 43)];
        assert!(
            index
                .index_work(SearchIndexWork {
                    work_id: "work-comment",
                    fingerprint: "fingerprint-comment",
                    path: "/work-comment/document.md",
                    updated_ns: 7,
                    normalized_title: "title",
                    raw_aliases: "",
                    normalized_aliases: "",
                    heading_projection: "",
                    normalized_headings: "",
                    normalized_content: "visiblebodyneedle",
                    source_offsets: &source_offsets,
                    source_removed_ranges: &removed_ranges,
                    heading_text_offsets: &[],
                })
                .unwrap()
        );

        assert_eq!(
            index
                .source_excerpt_offset("work-comment", "bodyneedle")
                .unwrap(),
            Some(SourceExcerptOffset {
                source_offset: 7,
                removed_ranges: removed_ranges.to_vec(),
            })
        );
    }

    #[test]
    fn raw_alias_display_failure_defers_disabling_until_excerpts_finish() {
        let mut index = SearchIndex::open(None).unwrap();
        index
            .connection
            .execute("DROP TABLE search_documents", [])
            .unwrap();

        assert_eq!(index.raw_aliases("work-1").unwrap(), "");
        assert!(index.is_enabled());
        index.finish_excerpt_pass();
        assert!(!index.is_enabled());
    }

    #[test]
    fn schema_version_and_postings_survive_reopen() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("search.sqlite3");
        let mut index = SearchIndex::open(Some(path.clone())).unwrap();
        assert!(
            index
                .index_work(SearchIndexWork {
                    work_id: "work-1",
                    fingerprint: "fingerprint-1",
                    path: "/work-1/document.md",
                    updated_ns: 7,
                    normalized_title: "title",
                    raw_aliases: "",
                    normalized_aliases: "",
                    heading_projection: "",
                    normalized_headings: "",
                    normalized_content: "persistedneedle",
                    source_offsets: &[],
                    source_removed_ranges: &[],
                    heading_text_offsets: &[],
                })
                .unwrap()
        );
        drop(index);

        let mut reopened = SearchIndex::open(Some(path)).unwrap();
        let version = reopened
            .connection
            .pragma_query_value(None, "user_version", |row| row.get::<_, u32>(0))
            .unwrap();
        assert_eq!(version, SEARCH_INDEX_SCHEMA_VERSION);
        assert!(
            reopened
                .is_current("work-1", "fingerprint-1", "title")
                .unwrap()
        );
        assert_eq!(
            reopened.search(&["persistedneedle".into()]).unwrap().len(),
            1
        );
    }

    #[test]
    fn heading_excerpt_window_reopens_from_the_bounded_shared_projection() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("search.sqlite3");
        let mut projection = String::from("# EarlierProjectionMarker\n");
        projection.push_str(&"ﬃ".repeat(80));
        projection.push_str(&"# Intermediate heading line\n".repeat(8_000));
        let checkpoint_offset = projection.len() - 128;
        let checkpoint_normalized =
            crate::derived_index::normalize_search_text(&projection[..checkpoint_offset])
                .chars()
                .count() as u64;
        projection.push_str(" UniqueWarmHeadingNeedle");
        let normalized = crate::derived_index::normalize_search_text(&projection);
        let heading_offsets = [(0, 0), (checkpoint_normalized, checkpoint_offset as u64)];

        let mut index = SearchIndex::open(Some(path.clone())).unwrap();
        assert!(
            index
                .index_work(SearchIndexWork {
                    work_id: "work-1",
                    fingerprint: "fingerprint-1",
                    path: "/work-1/document.md",
                    updated_ns: 7,
                    normalized_title: "title",
                    raw_aliases: "",
                    normalized_aliases: "",
                    heading_projection: &projection,
                    normalized_headings: &normalized,
                    normalized_content: "",
                    source_offsets: &[],
                    source_removed_ranges: &[],
                    heading_text_offsets: &heading_offsets,
                })
                .unwrap()
        );
        drop(index);

        let reopened = SearchIndex::open(Some(path)).unwrap();
        let (window, clipped_before, clipped_after) = reopened
            .heading_excerpt_window("work-1", "uniquewarmheadingneedle")
            .unwrap()
            .unwrap();

        assert!(window.len() <= MAX_HEADING_EXCERPT_WINDOW_BYTES);
        assert!(clipped_before);
        assert!(!clipped_after);
        assert!(!window.contains("EarlierProjectionMarker"));
        assert!(window.contains("# Intermediate heading line"));
        assert!(
            crate::derived_index::normalize_search_text(&window)
                .contains("uniquewarmheadingneedle")
        );
    }

    #[test]
    fn failed_postings_delete_rolls_back_the_entire_work_removal() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("search.sqlite3");
        let mut index = SearchIndex::open(Some(path.clone())).unwrap();
        assert!(
            index
                .index_work(SearchIndexWork {
                    work_id: "work-1",
                    fingerprint: "fingerprint-1",
                    path: "/work-1/document.md",
                    updated_ns: 7,
                    normalized_title: "title",
                    raw_aliases: "",
                    normalized_aliases: "",
                    heading_projection: "",
                    normalized_headings: "",
                    normalized_content: "persistedneedle",
                    source_offsets: &[],
                    source_removed_ranges: &[],
                    heading_text_offsets: &[],
                })
                .unwrap()
        );
        index
            .connection
            .execute_batch(
                "CREATE TRIGGER reject_gram_deletes BEFORE DELETE ON search_grams
                 BEGIN SELECT RAISE(ABORT, 'injected postings failure'); END;",
            )
            .unwrap();

        assert!(index.remove_work("work-1").is_err());
        index
            .connection
            .execute_batch("DROP TRIGGER reject_gram_deletes;")
            .unwrap();
        drop(index);

        let mut reopened = SearchIndex::open(Some(path)).unwrap();
        assert!(
            reopened
                .is_current("work-1", "fingerprint-1", "title")
                .unwrap()
        );
        assert_eq!(
            reopened.search(&["persistedneedle".into()]).unwrap().len(),
            1
        );
    }

    #[test]
    fn held_reader_disables_search_cache_without_unlinking_the_database() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("search.sqlite3");
        {
            let mut index = SearchIndex::open(Some(path.clone())).unwrap();
            assert!(
                index
                    .index_work(SearchIndexWork {
                        work_id: "work-1",
                        fingerprint: "fingerprint-1",
                        path: "/work-1/document.md",
                        updated_ns: 7,
                        normalized_title: "title",
                        raw_aliases: "",
                        normalized_aliases: "",
                        heading_projection: "",
                        normalized_headings: "",
                        normalized_content: "persistedneedle",
                        source_offsets: &[],
                        source_removed_ranges: &[],
                        heading_text_offsets: &[],
                    })
                    .unwrap()
            );
        }

        let holder = Connection::open(&path).unwrap();
        holder
            .execute_batch("PRAGMA journal_mode = DELETE;")
            .unwrap();
        holder
            .execute_batch("BEGIN; SELECT work_id FROM search_documents;")
            .unwrap();
        let file_before = fs::read(&path).unwrap();
        let fallback = SearchIndex::open(Some(path.clone())).unwrap();
        let file_after = fs::read(&path).unwrap();

        assert_eq!(file_after, file_before);
        assert_eq!(
            holder
                .query_row("SELECT COUNT(*) FROM search_documents", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert!(!fallback.is_enabled());
        let fallback_database_path = fallback
            .connection
            .query_row("PRAGMA database_list", [], |row| row.get::<_, String>(2))
            .unwrap();
        assert!(fallback_database_path.is_empty());
        holder.execute_batch("ROLLBACK;").unwrap();
    }
}
