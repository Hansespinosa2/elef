pub mod diagnostics;
pub mod update_install;

mod archives;
mod asset_hash_index;
mod assets;
mod config;
mod consts;
mod derived_index;
mod discovery;
mod io;
mod library;
mod manifest;
mod merge;
mod search;
mod search_index;
mod snapshots;
mod types;
mod watch;
mod work_folders;
mod writes;

#[cfg(test)]
mod test_support;

pub use consts::{
    MANIFEST_FILE, MANIFEST_SCHEMA_VERSION, MAX_ARCHIVE_ENTRIES, MAX_ARCHIVE_FILE_BYTES,
    MAX_ARCHIVE_UNCOMPRESSED_BYTES, MAX_ASSET_BYTES, MAX_LIBRARY_PREVIEW_SOURCE_BYTES,
    MAX_SOURCE_BYTES,
};
pub use io::sha256 as sha256_hex;
pub use library::Library;
pub use merge::MergeOutcome;
pub use types::{
    AssetOwner, AuthoringRegistries, AuthoringRegistryHashes, CoreError, DocumentGraphDocument,
    FileEvent, FileEventKind, Fingerprint, ImportResolution, ImportResult, LibraryConfig,
    OpenWorkFolder, RestoreOutcome, SaveResult, SearchLibraryResult, SearchRanking,
    SearchWorkMetadata, SearchWorkSource, SnapshotInfo, SourceSnapshot, StoredAsset, UploadedAsset,
    WorkFolderManifest, WorkFolderPreview, WorkFolderSummary, WorkSearchHit,
};
