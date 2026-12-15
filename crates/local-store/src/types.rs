//! Public data types, error type, and shared record types.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::Deserialize;
use serde::Serialize;
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkFolderManifest {
    pub id: Uuid,
    pub schema_version: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Fingerprint {
    pub modified_ms: u128,
    pub size: u64,
    pub content_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkFolderSummary {
    pub id: String,
    pub name: String,
    pub path: String,
    pub modified_ms: u128,
    pub preview_version: String,
    pub source_file: String,
    pub kind: String,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DocumentGraphDocument {
    pub id: String,
    pub name: String,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OpenWorkFolder {
    pub id: String,
    pub name: String,
    pub source: String,
    pub source_file: String,
    pub content_hash: String,
    pub fingerprint: Fingerprint,
    pub manifest: Option<WorkFolderManifest>,
    pub notices: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SourceSnapshot {
    pub source: String,
    pub source_file: String,
    pub content_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkFolderPreview {
    pub source: String,
    pub source_file: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkSearchHit {
    pub work_folder: WorkFolderSummary,
    pub excerpt: String,
    pub ranking: SearchRanking,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SearchRanking {
    pub score: i64,
    pub updated_ns: String,
    pub title_sort_key: String,
    pub id_sort_key: String,
    pub original_position: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SearchWorkMetadata {
    pub work_id: String,
    pub fingerprint: String,
    #[serde(default)]
    pub heading_text: String,
    #[serde(default)]
    pub heading_checkpoints: Vec<SearchHeadingOffsetCheckpoint>,
    /// Unicode codepoint ranges removed by the shared Markdown comment
    /// projection. These are derived from the source and never persisted as
    /// authoritative work data.
    #[serde(default)]
    pub source_removed_ranges: Vec<SearchSourceRange>,
    /// False means the shared parser could not safely project this source.
    /// In that case body, heading, and alias search must remain unavailable.
    #[serde(default)]
    pub comment_projection_complete: bool,
    pub aliases: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SearchHeadingOffsetCheckpoint {
    pub heading_text_offset: u64,
    pub source_offset: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SearchSourceRange {
    pub from: u64,
    pub to: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SearchWorkSource {
    pub work_id: String,
    pub title: String,
    pub kind: String,
    pub fingerprint: String,
    pub source: String,
    pub source_bytes: u64,
    pub source_stream_required: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(
    tag = "status",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum SearchLibraryResult {
    NeedsMetadata {
        epoch: u64,
        works: Vec<SearchWorkSource>,
        include_prior_metadata: bool,
        next_cursor: usize,
        metadata_hits: Vec<WorkSearchHit>,
    },
    Complete {
        epoch: u64,
        hits: Vec<WorkSearchHit>,
        metadata_hits: Vec<WorkSearchHit>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SaveResult {
    pub ok: bool,
    pub saved_at_ms: u128,
    pub content_hash: String,
    pub fingerprint: Fingerprint,
    #[serde(skip)]
    pub check_to_rename_us: u128,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SnapshotInfo {
    pub id: String,
    pub taken_at_ms: u128,
    pub reason: String,
    pub byte_len: usize,
    pub content_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RestoreOutcome {
    pub content_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UploadedAsset {
    pub digest: String,
    pub content_type: String,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StoredAsset {
    pub digest: String,
    pub content_type: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AssetOwner {
    pub work_id: String,
    pub asset: StoredAsset,
}

fn default_library_typography() -> String {
    "book".into()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LibraryConfig {
    pub schema_version: u32,
    pub theme: String,
    #[serde(default = "default_library_typography")]
    pub typography: String,
    #[serde(default)]
    pub hotkeys: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AuthoringRegistries {
    pub snippets: Vec<serde_json::Value>,
    pub math_shortcuts: Vec<serde_json::Value>,
    pub hashes: AuthoringRegistryHashes,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AuthoringRegistryHashes {
    pub snippets: String,
    pub math_shortcuts: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ImportResult {
    pub work_folder: WorkFolderSummary,
    pub replaced: bool,
    pub name_collision: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportResolution {
    Replace,
    KeepBoth,
}

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("The library root is unavailable.")]
    InvalidLibrary,
    #[error("The Work could not be found.")]
    NotFound,
    #[error("The requested name or source is invalid.")]
    InvalidInput,
    #[error("The requested path is outside the library or is a symbolic link.")]
    PathRejected,
    #[error("The source is too large.")]
    TooLarge,
    #[error("The file changed outside Elef. Reload it or resolve the conflict before saving.")]
    Conflict {
        disk_hash: String,
        disk_source: Option<String>,
        disk_source_file: String,
    },
    #[error("Authoring settings changed outside Elef. Reload them before saving.")]
    AuthoringConflict,
    #[error("A Work with this identity already exists in the library.")]
    ImportConflict {
        incoming_name: String,
        existing_name: String,
    },
    #[error("The file operation failed.")]
    Io(#[source] std::io::Error),
}

impl CoreError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidLibrary => "invalid_library",
            Self::NotFound => "not_found",
            Self::InvalidInput => "invalid_input",
            Self::PathRejected => "path_rejected",
            Self::TooLarge => "too_large",
            Self::Conflict { .. } => "conflict",
            Self::AuthoringConflict => "conflict",
            Self::ImportConflict { .. } => "import_conflict",
            Self::Io(_) => "io_error",
        }
    }
}

impl From<std::io::Error> for CoreError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error)
    }
}

#[derive(Debug, Clone)]
pub(crate) struct WorkFolderRecord {
    pub(crate) id: String,
    pub(crate) path: PathBuf,
    pub(crate) source_path: PathBuf,
    pub(crate) source_file: String,
    pub(crate) manifest: Option<WorkFolderManifest>,
    pub(crate) notices: Vec<String>,
    pub(crate) identity_repair: bool,
    /// Last persisted source text known to this process, used as the merge
    /// ancestor. `None` until the work folder is opened or saved here; a crash loses
    /// it, and merging without an ancestor always takes the conflict path.
    pub(crate) persisted_source: Option<String>,
}

/// A coalesced external filesystem change affecting one work folder's source file.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FileEvent {
    /// The Work id; values equal the WorkId 1:1 (one Work per work folder).
    pub work_id: String,
    pub kind: FileEventKind,
}

/// Source content changed (create/modify/rename-over) or the source vanished.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub enum FileEventKind {
    SourceChanged,
    SourceRemoved,
}
