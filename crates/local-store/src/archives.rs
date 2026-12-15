//! Deterministic `.elef` archive export/import.

use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::io::Seek;
use std::io::Write;
use std::path::Path;
use std::path::PathBuf;

use tempfile::Builder as TempFileBuilder;
use uuid::Uuid;
use zip::CompressionMethod;
use zip::DateTime;
use zip::ZipArchive;
use zip::ZipWriter;
use zip::write::SimpleFileOptions;

use crate::consts::{
    MAX_ARCHIVE_COMPRESSION_RATIO, MAX_ARCHIVE_ENTRIES, MAX_ARCHIVE_FILE_BYTES,
    MAX_ARCHIVE_RATIO_CHECK_BYTES, MAX_ARCHIVE_UNCOMPRESSED_BYTES,
};
use crate::discovery::choose_source_file;
use crate::io::{
    create_new_file, file_name, move_to_trash, open_regular_file, read_regular_file,
    read_regular_file_handle,
};
use crate::library::Library;
use crate::manifest::{read_manifest, write_manifest_atomic};
use crate::types::{CoreError, ImportResolution, ImportResult};
use crate::work_folders::{normalized_name, validate_work_folder_name};

#[derive(Debug)]
pub(crate) struct ArchiveItem {
    pub(crate) name: String,
    pub(crate) path: PathBuf,
    pub(crate) is_directory: bool,
}

#[derive(Debug)]
pub(crate) struct ArchiveMember {
    pub(crate) index: usize,
    pub(crate) name: String,
    pub(crate) is_directory: bool,
    pub(crate) size: u64,
    pub(crate) compressed_size: u64,
}

pub(crate) fn collect_archive_items(
    work_folder_root: &Path,
    current: &Path,
    items: &mut Vec<ArchiveItem>,
) -> Result<(), CoreError> {
    let mut entries = fs::read_dir(current)?.collect::<Result<Vec<_>, _>>()?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let path = entry.path();
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            return Err(CoreError::PathRejected);
        }
        let relative = path
            .strip_prefix(work_folder_root)
            .map_err(|_| CoreError::PathRejected)?;
        let name = relative
            .to_str()
            .ok_or(CoreError::InvalidInput)?
            .replace('\\', "/");
        if name.split('/').any(|component| {
            component.is_empty() || component == "." || component == ".." || component.contains(':')
        }) {
            return Err(CoreError::PathRejected);
        }
        let leaf_name = Path::new(&name)
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or_default();
        if leaf_name.starts_with(".elef-save-") && leaf_name.ends_with(".tmp") {
            continue;
        }
        if file_type.is_dir() {
            items.push(ArchiveItem {
                name,
                path: path.clone(),
                is_directory: true,
            });
            collect_archive_items(work_folder_root, &path, items)?;
        } else if file_type.is_file() {
            items.push(ArchiveItem {
                name,
                path,
                is_directory: false,
            });
        } else {
            return Err(CoreError::PathRejected);
        }
    }
    Ok(())
}

pub(crate) fn extract_archive<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    staging_root: &Path,
) -> Result<Option<String>, CoreError> {
    if archive.is_empty() || archive.len() > MAX_ARCHIVE_ENTRIES {
        return Err(if archive.len() > MAX_ARCHIVE_ENTRIES {
            CoreError::TooLarge
        } else {
            CoreError::InvalidInput
        });
    }
    let mut members = Vec::with_capacity(archive.len());
    let mut seen = HashSet::new();
    let mut total_size = 0_u64;
    for index in 0..archive.len() {
        let file = archive
            .by_index(index)
            .map_err(|_| CoreError::InvalidInput)?;
        if file.encrypted() || file.is_symlink() {
            return Err(CoreError::PathRejected);
        }
        let raw_name = std::str::from_utf8(file.name_raw()).map_err(|_| CoreError::InvalidInput)?;
        let is_directory = file.is_dir() || raw_name.ends_with('/');
        let name = validate_archive_path(raw_name, is_directory)?;
        let collision_key = normalized_name(&name);
        if !seen.insert(collision_key) {
            return Err(CoreError::InvalidInput);
        }
        if let Some(mode) = file.unix_mode() {
            let file_kind = mode & 0o170000;
            if file_kind != 0 && !matches!(file_kind, 0o100000 | 0o040000)
                || is_directory && file_kind == 0o100000
                || !is_directory && file_kind == 0o040000
            {
                return Err(CoreError::PathRejected);
            }
        }
        if !is_directory {
            total_size = total_size
                .checked_add(file.size())
                .ok_or(CoreError::TooLarge)?;
            if total_size > MAX_ARCHIVE_UNCOMPRESSED_BYTES {
                return Err(CoreError::TooLarge);
            }
            if file.size() >= MAX_ARCHIVE_RATIO_CHECK_BYTES
                && (file.compressed_size() == 0
                    || file.size() / file.compressed_size().max(1) > MAX_ARCHIVE_COMPRESSION_RATIO)
            {
                return Err(CoreError::TooLarge);
            }
        } else if file.size() != 0 {
            return Err(CoreError::InvalidInput);
        }
        members.push(ArchiveMember {
            index,
            name,
            is_directory,
            size: file.size(),
            compressed_size: file.compressed_size(),
        });
    }

    let wrapper = single_wrapper_name(&members);
    let mut extracted_size = 0_u64;
    for member in members {
        let relative = if let Some(wrapper_name) = wrapper.as_deref() {
            if member.name == wrapper_name {
                continue;
            }
            member
                .name
                .strip_prefix(wrapper_name)
                .and_then(|tail| tail.strip_prefix('/'))
                .ok_or(CoreError::PathRejected)?
                .to_owned()
        } else {
            member.name.clone()
        };
        if relative.is_empty() {
            continue;
        }
        let relative_path = Path::new(&relative);
        let destination = staging_root.join(relative_path);
        if !destination.starts_with(staging_root) {
            return Err(CoreError::PathRejected);
        }
        if member.is_directory {
            fs::create_dir_all(&destination)?;
            continue;
        }
        let parent = destination.parent().ok_or(CoreError::PathRejected)?;
        fs::create_dir_all(parent)?;
        let canonical_parent = fs::canonicalize(parent)?;
        let canonical_root = fs::canonicalize(staging_root)?;
        if !canonical_parent.starts_with(&canonical_root) {
            return Err(CoreError::PathRejected);
        }
        let remaining_budget = MAX_ARCHIVE_UNCOMPRESSED_BYTES.saturating_sub(extracted_size);
        let read_cap = member.size.min(remaining_budget);
        let input = archive
            .by_index(member.index)
            .map_err(|_| CoreError::InvalidInput)?;
        let mut output = create_new_file(&destination)?;
        let mut limited = input.take(read_cap.saturating_add(1));
        let copied = std::io::copy(&mut limited, &mut output)?;
        if copied > remaining_budget {
            return Err(CoreError::TooLarge);
        }
        extracted_size = extracted_size
            .checked_add(copied)
            .ok_or(CoreError::TooLarge)?;
        if copied != member.size {
            return Err(CoreError::InvalidInput);
        }
        if copied >= MAX_ARCHIVE_RATIO_CHECK_BYTES
            && (member.compressed_size == 0
                || copied / member.compressed_size.max(1) > MAX_ARCHIVE_COMPRESSION_RATIO)
        {
            return Err(CoreError::TooLarge);
        }
        output.sync_all()?;
    }
    Ok(wrapper)
}

pub(crate) fn validate_archive_path(
    raw_name: &str,
    is_directory: bool,
) -> Result<String, CoreError> {
    if raw_name.is_empty()
        || raw_name.starts_with('/')
        || raw_name.starts_with('\\')
        || raw_name.contains('\\')
        || raw_name.contains('\0')
        || raw_name.as_bytes().get(1) == Some(&b':')
    {
        return Err(CoreError::PathRejected);
    }
    let trimmed = if is_directory {
        raw_name.strip_suffix('/').unwrap_or(raw_name)
    } else {
        raw_name
    };
    if trimmed.is_empty() {
        return Err(CoreError::PathRejected);
    }
    let components = trimmed.split('/').collect::<Vec<_>>();
    if components.iter().any(|component| {
        component.is_empty()
            || *component == "."
            || *component == ".."
            || component.contains(':')
            || component.chars().any(char::is_control)
    }) {
        return Err(CoreError::PathRejected);
    }
    Ok(components.join("/"))
}

pub(crate) fn single_wrapper_name(members: &[ArchiveMember]) -> Option<String> {
    let first_file = members.iter().find(|member| !member.is_directory)?;
    let first_component = first_file.name.split('/').next()?;
    if first_component.is_empty() {
        return None;
    }
    let every_file_nested = members
        .iter()
        .filter(|member| !member.is_directory)
        .all(|member| member.name.split('/').count() >= 2);
    let every_entry_under_wrapper = members.iter().all(|member| {
        member.name == first_component && member.is_directory
            || member.name.starts_with(&format!("{first_component}/"))
    });
    (every_file_nested && every_entry_under_wrapper).then(|| first_component.to_owned())
}

pub(crate) fn map_zip_error(error: zip::result::ZipError) -> CoreError {
    match error {
        zip::result::ZipError::Io(error) => CoreError::Io(error),
        _ => CoreError::InvalidInput,
    }
}

impl Library {
    /// Reads the manifest identity from an archive without extracting media,
    /// then returns the current folder name if that identity is still present.
    /// This keeps the replacement confirmation current for large archives.
    pub fn import_conflict_existing_name(
        &self,
        archive_path: impl AsRef<Path>,
    ) -> Result<Option<String>, CoreError> {
        let archive_path = archive_path.as_ref();
        let archive_metadata = fs::symlink_metadata(archive_path)?;
        if !archive_metadata.is_file() || archive_metadata.file_type().is_symlink() {
            return Err(CoreError::PathRejected);
        }
        if archive_metadata.len() > MAX_ARCHIVE_FILE_BYTES {
            return Err(CoreError::TooLarge);
        }
        let archive_file = open_regular_file(archive_path)?;
        let mut archive = ZipArchive::new(archive_file).map_err(|_| CoreError::InvalidInput)?;
        if archive.is_empty() || archive.len() > MAX_ARCHIVE_ENTRIES {
            return Err(if archive.len() > MAX_ARCHIVE_ENTRIES {
                CoreError::TooLarge
            } else {
                CoreError::InvalidInput
            });
        }

        let mut members = Vec::with_capacity(archive.len());
        let mut seen = HashSet::new();
        for index in 0..archive.len() {
            let file = archive
                .by_index(index)
                .map_err(|_| CoreError::InvalidInput)?;
            if file.encrypted() || file.is_symlink() {
                return Err(CoreError::PathRejected);
            }
            let raw_name =
                std::str::from_utf8(file.name_raw()).map_err(|_| CoreError::InvalidInput)?;
            let is_directory = file.is_dir() || raw_name.ends_with('/');
            let name = validate_archive_path(raw_name, is_directory)?;
            if !seen.insert(normalized_name(&name)) {
                return Err(CoreError::InvalidInput);
            }
            members.push(ArchiveMember {
                index,
                name,
                is_directory,
                size: file.size(),
                compressed_size: file.compressed_size(),
            });
        }
        let wrapper = single_wrapper_name(&members);
        let manifest_name = wrapper
            .map(|name| format!("{name}/elef.json"))
            .unwrap_or_else(|| "elef.json".to_owned());
        let Some(member) = members
            .iter()
            .find(|member| member.name == manifest_name && !member.is_directory)
        else {
            return Ok(None);
        };
        if member.size > 64 * 1024 {
            return Err(CoreError::TooLarge);
        }
        let manifest_file = archive
            .by_index(member.index)
            .map_err(|_| CoreError::InvalidInput)?;
        let mut manifest_bytes = Vec::with_capacity(member.size as usize);
        manifest_file
            .take(64 * 1024 + 1)
            .read_to_end(&mut manifest_bytes)?;
        if manifest_bytes.len() > 64 * 1024 {
            return Err(CoreError::TooLarge);
        }
        let manifest: serde_json::Value =
            serde_json::from_slice(&manifest_bytes).map_err(|_| CoreError::InvalidInput)?;
        let Some(id) = manifest
            .get("id")
            .and_then(serde_json::Value::as_str)
            .and_then(|value| Uuid::parse_str(value).ok())
        else {
            return Err(CoreError::InvalidInput);
        };

        self.list_work_folders()?;
        Ok(self
            .records
            .read()
            .expect("work folder index lock poisoned")
            .values()
            .find(|record| record.id == id.to_string())
            .map(|record| file_name(&record.path)))
    }

    pub fn export_elef<W: Write + Seek>(&self, id: &str, destination: W) -> Result<(), CoreError> {
        let record = self.record(id)?;
        self.validate_work_folder_path(&record.path)?;
        let mut items = Vec::new();
        collect_archive_items(&record.path, &record.path, &mut items)?;
        items.sort_by(|left, right| left.name.cmp(&right.name));

        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .compression_level(Some(6))
            .last_modified_time(DateTime::default())
            .unix_permissions(0o100644);
        let mut archive = ZipWriter::new(destination);
        let mut total_bytes = 0_u64;
        for item in items {
            if item.is_directory {
                archive
                    .add_directory(format!("{}/", item.name), options)
                    .map_err(map_zip_error)?;
                continue;
            }
            let metadata = fs::metadata(&item.path)?;
            total_bytes = total_bytes
                .checked_add(metadata.len())
                .ok_or(CoreError::TooLarge)?;
            if total_bytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES {
                return Err(CoreError::TooLarge);
            }
            archive
                .start_file(&item.name, options)
                .map_err(map_zip_error)?;
            let mut file = read_regular_file_handle(&item.path)?;
            std::io::copy(&mut file, &mut archive)?;
        }
        archive.finish().map_err(map_zip_error)?;
        Ok(())
    }

    pub fn import_elef(
        &self,
        archive_path: impl AsRef<Path>,
        resolution: Option<ImportResolution>,
    ) -> Result<ImportResult, CoreError> {
        self.import_elef_with_expected_existing_name(archive_path, resolution, None)
    }

    /// Imports an archive only if a replacement target still has the name the
    /// user confirmed. A concurrent rename returns a fresh conflict so the
    /// desktop can ask again before moving the folder to Trash.
    pub fn import_elef_with_expected_existing_name(
        &self,
        archive_path: impl AsRef<Path>,
        resolution: Option<ImportResolution>,
        expected_existing_name: Option<&str>,
    ) -> Result<ImportResult, CoreError> {
        let archive_path = archive_path.as_ref();
        let archive_metadata = fs::symlink_metadata(archive_path)?;
        if !archive_metadata.is_file() || archive_metadata.file_type().is_symlink() {
            return Err(CoreError::PathRejected);
        }
        if archive_metadata.len() > MAX_ARCHIVE_FILE_BYTES {
            return Err(CoreError::TooLarge);
        }
        let archive_file = open_regular_file(archive_path)?;
        if archive_file.metadata()?.len() > MAX_ARCHIVE_FILE_BYTES {
            return Err(CoreError::TooLarge);
        }
        let mut archive = ZipArchive::new(archive_file).map_err(|_| CoreError::InvalidInput)?;
        if archive.len() > MAX_ARCHIVE_ENTRIES {
            return Err(CoreError::TooLarge);
        }

        let staging = TempFileBuilder::new()
            .prefix(".elef-import-")
            .tempdir_in(&self.root)?;
        let archive_name = extract_archive(&mut archive, staging.path())?;
        let source_file = choose_source_file(staging.path())?.ok_or(CoreError::InvalidInput)?;
        let manifest = read_manifest(staging.path()).map_err(|_| CoreError::InvalidInput)?;
        let incoming_name = archive_name
            .or_else(|| {
                archive_path
                    .file_stem()
                    .and_then(|value| value.to_str())
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| "Imported Work".into());
        validate_work_folder_name(&incoming_name)?;

        self.list_work_folders()?;
        let name_collision = self.name_collision_exists(&incoming_name)?;
        let collision = manifest.as_ref().and_then(|manifest| {
            self.records
                .read()
                .expect("work folder index lock poisoned")
                .values()
                .find(|record| record.id == manifest.id.to_string())
                .cloned()
        });
        if matches!(resolution, Some(ImportResolution::Replace))
            && expected_existing_name.is_some()
            && collision.is_none()
        {
            return Err(CoreError::NotFound);
        }
        if let Some(existing) = &collision
            && resolution.is_none()
        {
            return Err(CoreError::ImportConflict {
                incoming_name,
                existing_name: file_name(&existing.path),
            });
        }

        let replaced = matches!(resolution, Some(ImportResolution::Replace)) && collision.is_some();

        if collision.is_some()
            && matches!(resolution, Some(ImportResolution::KeepBoth))
            && let Some(mut manifest) = manifest.clone()
        {
            manifest.id = Uuid::new_v4();
            write_manifest_atomic(staging.path(), &manifest)?;
        }

        // Serialize replacement against saves, renames, and deletes of the
        // deck being replaced: without the per-deck guard, our index removal
        // can land after another writer's refresh and vanish the deck (or a
        // concurrent refresh can resurrect the trashed record afterwards).
        // The guard is held through the final re-list below.
        let replace_id = collision
            .as_ref()
            .filter(|_| replaced)
            .map(|existing| existing.id.clone());
        let replace_lock = replace_id.as_deref().map(|id| self.write_lock(id));
        let _replace_guard = replace_lock
            .as_ref()
            .map(|lock| lock.lock().expect("work folder write lock poisoned"));
        // Re-resolve the deck under guard: the collision snapshot above
        // predates archive extraction, so the deck may have been renamed
        // (proceed with the fresh path) or deleted (abort — trashing the stale
        // path now could destroy a successor deck recreated at the same path).
        // Snapshot history is intentionally kept: replacing stays recoverable
        // through restore.
        let destination_name = if let Some(id) = replace_id.as_deref() {
            let fresh = self.record(id)?;
            self.validate_work_folder_path(&fresh.path)?;
            let fresh_name = file_name(&fresh.path);
            if expected_existing_name.is_some_and(|expected| expected != fresh_name) {
                return Err(CoreError::ImportConflict {
                    incoming_name: incoming_name.clone(),
                    existing_name: fresh_name,
                });
            }
            // The replacement reuses this source path. Remove persisted derived
            // metadata before the old folder leaves the library so a cache
            // keyed only by coarse mtime and size cannot survive the replace.
            self.derived_index.invalidate_path(&fresh.source_path);
            move_to_trash(&fresh.path)
                .map_err(|_| CoreError::Io(std::io::Error::other("trash failed")))?;
            self.records
                .write()
                .expect("work folder index lock poisoned")
                .remove(id);
            fresh_name
        } else {
            self.available_work_folder_name(&incoming_name)?
        };
        let destination = self.root.join(&destination_name);

        fs::rename(staging.path(), &destination)?;
        let canonical_path = fs::canonicalize(&destination)?;
        if canonical_path.parent() != Some(self.root.as_path()) {
            return Err(CoreError::PathRejected);
        }
        let source_path = canonical_path.join(source_file);
        if !source_path.is_file() {
            return Err(CoreError::InvalidInput);
        }
        self.list_work_folders()?;
        let work_folder = self
            .records
            .read()
            .expect("work folder index lock poisoned")
            .values()
            .find(|record| record.path == canonical_path)
            .map(|record| self.summary(record))
            .ok_or(CoreError::InvalidInput)?;
        if replaced {
            // The replaced deck's bytes are new: rebase its merge ancestor on
            // the imported bytes so the pre-replace text never becomes the
            // base for a future three-way merge.
            if let Ok(mut record) = self.record(&work_folder.id) {
                record.persisted_source = read_regular_file(&record.source_path)
                    .ok()
                    .and_then(|bytes| String::from_utf8(bytes).ok());
                self.refresh_record(record);
            }
        }
        self.invalidate_asset_owner_index();
        Ok(ImportResult {
            work_folder,
            replaced,
            name_collision: name_collision && !replaced,
        })
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::io::Cursor;
    use std::io::Write;
    use std::path::Path;

    use tempfile::TempDir;
    use uuid::Uuid;
    use zip::CompressionMethod;
    use zip::DateTime;
    use zip::ZipWriter;
    use zip::write::SimpleFileOptions;

    use crate::consts::{MANIFEST_FILE, MANIFEST_SCHEMA_VERSION, MAX_ARCHIVE_UNCOMPRESSED_BYTES};
    use crate::derived_index::FileMetadataKey;
    use crate::discovery::path_id;
    use crate::library::Library;
    use crate::test_support::{
        library, mark_first_central_entry_as_symlink, tree_bytes, write_work_folder,
    };
    use crate::types::{CoreError, ImportResolution, WorkFolderManifest};

    #[test]
    fn archive_export_is_deterministic_and_round_trips_all_file_bytes() {
        let (temp, library) = library();
        let work_folder = write_work_folder(
            temp.path(),
            "Source Work",
            &[(
                "document.md",
                "---\nelef_document_key: \"portable-key\"\nelef_aliases: [\"Earlier title\"]\n---\n# Notes",
            )],
        );
        fs::create_dir(work_folder.join("images")).unwrap();
        fs::write(work_folder.join("images/map.svg"), "<svg/>").unwrap();
        fs::write(work_folder.join("notes.txt"), "plain files").unwrap();
        library.list_work_folders().unwrap();
        let opened = library
            .open_work_folder(&path_id(&work_folder.canonicalize().unwrap()))
            .unwrap();

        let mut first = Cursor::new(Vec::new());
        let mut second = Cursor::new(Vec::new());
        library.export_elef(&opened.id, &mut first).unwrap();
        library.export_elef(&opened.id, &mut second).unwrap();
        assert_eq!(first.get_ref(), second.get_ref());
        let archive_path = temp.path().join("Portable Work.elef");
        fs::write(&archive_path, first.into_inner()).unwrap();

        let target_root = temp.path().join("target");
        fs::create_dir(&target_root).unwrap();
        let target = Library::open(&target_root).unwrap();
        let imported = target.import_elef(&archive_path, None).unwrap();
        assert_eq!(imported.work_folder.name, "Portable Work");
        assert_eq!(
            tree_bytes(&work_folder),
            tree_bytes(&target_root.join("Portable Work"))
        );
    }

    #[test]
    fn archive_import_accepts_one_finder_wrapper_and_keep_both_changes_identity() {
        let (temp, library) = library();
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .last_modified_time(DateTime::default());
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        let imported_id = Uuid::new_v4();
        zip.start_file("Wrapped Work/presentation.md", options)
            .unwrap();
        zip.write_all(b"# Wrapped").unwrap();
        zip.start_file("Wrapped Work/elef.json", options).unwrap();
        zip.write_all(
            &serde_json::to_vec(&WorkFolderManifest {
                id: imported_id,
                schema_version: MANIFEST_SCHEMA_VERSION,
            })
            .unwrap(),
        )
        .unwrap();
        let archive_path = temp.path().join("wrapped.elef");
        fs::write(&archive_path, zip.finish().unwrap().into_inner()).unwrap();

        let imported = library.import_elef(&archive_path, None).unwrap();
        assert_eq!(imported.work_folder.name, "Wrapped Work");
        let archive_path = temp.path().join("same.elef");
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        zip.start_file("presentation.md", options).unwrap();
        zip.write_all(b"# Changed copy").unwrap();
        zip.start_file(MANIFEST_FILE, options).unwrap();
        zip.write_all(
            &serde_json::to_vec(&WorkFolderManifest {
                id: imported_id,
                schema_version: MANIFEST_SCHEMA_VERSION,
            })
            .unwrap(),
        )
        .unwrap();
        fs::write(&archive_path, zip.finish().unwrap().into_inner()).unwrap();

        assert!(matches!(
            library.import_elef(&archive_path, None),
            Err(CoreError::ImportConflict { .. })
        ));
        let kept = library
            .import_elef(&archive_path, Some(ImportResolution::KeepBoth))
            .unwrap();
        assert_ne!(kept.work_folder.id, imported.work_folder.id);
        assert_eq!(kept.work_folder.name, "same");
        assert_eq!(library.list_work_folders().unwrap().len(), 2);
    }

    #[test]
    fn archive_import_replace_waits_for_the_per_work_folder_write_lock() {
        use std::sync::mpsc;
        use std::time::Duration;

        let (temp, library) = library();
        let work_folder =
            write_work_folder(temp.path(), "Replace Me", &[("presentation.md", "# Old")]);
        library.list_work_folders().unwrap();
        let opened = library
            .open_work_folder(&path_id(&work_folder.canonicalize().unwrap()))
            .unwrap();

        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .last_modified_time(DateTime::default());
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        zip.start_file("presentation.md", options).unwrap();
        zip.write_all(b"# New").unwrap();
        zip.start_file(MANIFEST_FILE, options).unwrap();
        zip.write_all(
            &serde_json::to_vec(&WorkFolderManifest {
                id: opened.id.parse().unwrap(),
                schema_version: MANIFEST_SCHEMA_VERSION,
            })
            .unwrap(),
        )
        .unwrap();
        let archive_path = temp.path().join("replacement.elef");
        fs::write(&archive_path, zip.finish().unwrap().into_inner()).unwrap();

        // Replacement removes the replaced deck's index record; without the
        // per-deck guard that removal can land after another writer's refresh
        // and vanish the deck until the next re-list.
        let lock = library.write_lock(&opened.id);
        let guard = lock.lock().expect("hold the write lock");
        std::thread::scope(|scope| {
            let (sender, receiver) = mpsc::channel();
            let (started_tx, started_rx) = mpsc::channel();
            let library_ref = &library;
            let archive = archive_path.clone();
            scope.spawn(move || {
                started_tx.send(()).expect("signal worker start");
                sender
                    .send(library_ref.import_elef(&archive, Some(ImportResolution::Replace)))
                    .expect("report the import result");
            });
            started_rx
                .recv_timeout(Duration::from_secs(20))
                .expect("worker attempted the import");
            assert!(
                receiver.recv_timeout(Duration::from_millis(500)).is_err(),
                "replace must wait for the per-work-folder write lock"
            );
            drop(guard);
            let imported = receiver
                .recv_timeout(Duration::from_secs(20))
                .expect("import completes once the lock is released")
                .unwrap();
            assert!(imported.replaced);
            assert_eq!(imported.work_folder.name, "Replace Me");
        });

        assert_eq!(
            fs::read_to_string(temp.path().join("Replace Me").join("presentation.md")).unwrap(),
            "# New"
        );
        // The merge ancestor is rebased on the imported bytes, not carried
        // over from the replaced deck.
        let record = library.record(&opened.id).unwrap();
        assert_eq!(record.persisted_source.as_deref(), Some("# New"));
    }

    #[test]
    fn archive_import_replace_invalidates_search_metadata_for_reused_source_path() {
        let (temp, library) = library();
        let folder = write_work_folder(
            temp.path(),
            "Replace Search Cache",
            &[("document.md", "oldsearchtoken")],
        );
        library.list_work_folders().unwrap();
        let opened = library
            .open_work_folder(&crate::discovery::path_id(&folder.canonicalize().unwrap()))
            .unwrap();
        // Use the canonical source path retained by the library. macOS commonly
        // exposes temporary directories through /var while canonical paths use
        // /private/var, and the derived cache key includes the path string.
        let source_path = library.record(&opened.id).unwrap().source_path;
        let old_key = FileMetadataKey::read(&source_path).unwrap();
        assert_eq!(
            library
                .search_work_folders("oldsearchtoken", 30)
                .unwrap()
                .len(),
            1
        );
        assert!(
            library
                .derived_index
                .cached_search_fields(&old_key)
                .is_some()
        );

        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .last_modified_time(DateTime::default());
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        zip.start_file("document.md", options).unwrap();
        // Same length as the previous text to exercise metadata-key reuse on
        // filesystems with coarse timestamps and no stable file identity.
        zip.write_all(b"newsearchtoken").unwrap();
        zip.start_file(MANIFEST_FILE, options).unwrap();
        zip.write_all(
            &serde_json::to_vec(&WorkFolderManifest {
                id: opened.id.parse().unwrap(),
                schema_version: MANIFEST_SCHEMA_VERSION,
            })
            .unwrap(),
        )
        .unwrap();
        let archive_path = temp.path().join("replacement.elef");
        fs::write(&archive_path, zip.finish().unwrap().into_inner()).unwrap();

        let replaced = library
            .import_elef(&archive_path, Some(ImportResolution::Replace))
            .unwrap();

        assert!(replaced.replaced);
        assert!(
            library
                .derived_index
                .cached_search_fields(&old_key)
                .is_none()
        );
        assert!(
            library
                .search_work_folders("oldsearchtoken", 30)
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            library
                .search_work_folders("newsearchtoken", 30)
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn archive_import_reports_unicode_casefold_name_collision() {
        let (temp, library) = library();
        let existing =
            write_work_folder(temp.path(), "Straße", &[("presentation.md", "# Existing")]);
        library.list_work_folders().unwrap();

        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .last_modified_time(DateTime::default());
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        zip.start_file("STRASSE/presentation.md", options).unwrap();
        zip.write_all(b"# Imported").unwrap();
        let archive_path = temp.path().join("strasse.elef");
        fs::write(&archive_path, zip.finish().unwrap().into_inner()).unwrap();

        let imported = library.import_elef(&archive_path, None).unwrap();

        assert!(imported.name_collision);
        assert_eq!(imported.work_folder.name, "STRASSE (2)");
        assert!(existing.join("presentation.md").exists());
    }

    #[test]
    fn archive_import_rejects_traversal_and_absurd_compression_ratios() {
        let (temp, library) = library();
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .last_modified_time(DateTime::default());
        let traversal = temp.path().join("traversal.elef");
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        zip.start_file("../outside.md", options).unwrap();
        zip.write_all(b"outside").unwrap();
        fs::write(&traversal, zip.finish().unwrap().into_inner()).unwrap();
        assert!(matches!(
            library.import_elef(&traversal, None),
            Err(CoreError::PathRejected)
        ));
        assert!(!temp.path().join("outside.md").exists());

        let bomb = temp.path().join("ratio.elef");
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        zip.start_file("presentation.md", options).unwrap();
        zip.write_all(&vec![b'A'; 20 * 1024 * 1024]).unwrap();
        fs::write(&bomb, zip.finish().unwrap().into_inner()).unwrap();
        assert!(matches!(
            library.import_elef(&bomb, None),
            Err(CoreError::TooLarge)
        ));
    }

    #[cfg(unix)]
    #[test]
    fn archive_import_rejects_symlink_entries() {
        let (temp, library) = library();
        let archive_path = temp.path().join("symlink.elef");
        let options = SimpleFileOptions::default()
            .unix_permissions(0o120777)
            .last_modified_time(DateTime::default());
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        zip.start_file("presentation.md", options.unix_permissions(0o777))
            .unwrap();
        zip.write_all(b"outside.md").unwrap();
        let mut bytes = zip.finish().unwrap().into_inner();
        mark_first_central_entry_as_symlink(&mut bytes);
        fs::write(archive_path, bytes).unwrap();
        assert!(matches!(
            library.import_elef(temp.path().join("symlink.elef"), None),
            Err(CoreError::PathRejected)
        ));
    }

    #[test]
    fn archive_import_rejects_oversized_extraction_before_writing_files() {
        let (temp, library) = library();
        let archive_path = temp.path().join("oversized.elef");
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .last_modified_time(DateTime::default());
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        zip.start_file("presentation.md", options).unwrap();
        zip.write_all(b"# Small compressed member").unwrap();
        let mut bytes = zip.finish().unwrap().into_inner();
        set_first_central_entry_uncompressed_size(
            &mut bytes,
            (MAX_ARCHIVE_UNCOMPRESSED_BYTES + 1) as u32,
        );
        fs::write(&archive_path, bytes).unwrap();

        assert!(matches!(
            library.import_elef(&archive_path, None),
            Err(CoreError::TooLarge)
        ));
        assert!(!temp.path().join("oversized").exists());
    }

    #[test]
    fn archive_import_rejects_malformed_manifest() {
        let (temp, library) = library();
        let archive_path = temp.path().join("malformed-manifest.elef");
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .last_modified_time(DateTime::default());
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        zip.start_file("presentation.md", options).unwrap();
        zip.write_all(b"# Work").unwrap();
        zip.start_file(MANIFEST_FILE, options).unwrap();
        zip.write_all(b"{ definitely not json").unwrap();
        fs::write(&archive_path, zip.finish().unwrap().into_inner()).unwrap();

        assert!(matches!(
            library.import_elef(&archive_path, None),
            Err(CoreError::InvalidInput)
        ));
        assert!(!temp.path().join("malformed-manifest").exists());
    }

    #[test]
    fn archive_import_rejects_malicious_member_filenames() {
        let (temp, library) = library();
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .last_modified_time(DateTime::default());

        for (index, name) in [
            "C:/outside.md",
            "nested\\..\\outside.md",
            "/absolute.md",
            "control/\u{7f}name.md",
        ]
        .into_iter()
        .enumerate()
        {
            let archive_path = temp.path().join(format!("malicious-{index}.elef"));
            let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
            zip.start_file(name, options).unwrap();
            zip.write_all(b"# Payload").unwrap();
            fs::write(&archive_path, zip.finish().unwrap().into_inner()).unwrap();

            assert!(
                matches!(
                    library.import_elef(&archive_path, None),
                    Err(CoreError::PathRejected)
                ),
                "archive member path should be rejected: {name:?}"
            );
        }
    }

    fn set_first_central_entry_uncompressed_size(bytes: &mut [u8], size: u32) {
        let signature = [0x50, 0x4b, 0x01, 0x02];
        let offset = bytes
            .windows(signature.len())
            .position(|window| window == signature)
            .expect("zip central directory entry");
        bytes[offset + 24..offset + 28].copy_from_slice(&size.to_le_bytes());
    }

    #[test]
    fn release_compatibility_fixtures_open_save_and_archive_round_trip_source_bytes() {
        let fixtures = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .join("apps/web/test/fixtures/desktop/release");
        let cases = [
            (
                "Basic document",
                "document.md",
                fixtures.join("basic-document.md"),
                false,
                false,
            ),
            (
                "Basic presentation",
                "presentation.md",
                fixtures.join("basic-presentation.md"),
                false,
                false,
            ),
            (
                "Rich rendering media",
                "presentation.md",
                fixtures.join("rich-rendering-media.md"),
                true,
                false,
            ),
            (
                "Unsupported source",
                "document.md",
                fixtures.join("unknown-directives.md"),
                false,
                false,
            ),
            (
                "Historical presentation",
                "talk.md",
                fixtures.join("historical-no-manifest/Legacy presentation/talk.md"),
                false,
                true,
            ),
        ];

        for (name, source_file, fixture_source, with_media, historical) in cases {
            let source_bytes = fs::read(&fixture_source).unwrap();
            let temp = TempDir::new().unwrap();
            let library_root = temp.path().join("library");
            let work_folder_path = library_root.join(name);
            fs::create_dir_all(&work_folder_path).unwrap();
            fs::write(work_folder_path.join(source_file), &source_bytes).unwrap();
            if !historical {
                fs::write(
                    work_folder_path.join(MANIFEST_FILE),
                    br#"{"id":"550e8400-e29b-41d4-a716-446655440000","schema_version":1}"#,
                )
                .unwrap();
            }
            if with_media {
                let image_directory = work_folder_path.join("images");
                fs::create_dir(&image_directory).unwrap();
                fs::copy(
                    fixtures.join("images/release-pixel.png"),
                    image_directory.join("release-pixel.png"),
                )
                .unwrap();
            }

            let library = Library::open(&library_root).unwrap();
            let summary = library
                .list_work_folders()
                .unwrap()
                .into_iter()
                .find(|work_folder| work_folder.name == name)
                .unwrap();
            let opened = library.open_work_folder(&summary.id).unwrap();
            assert_eq!(
                opened.source.as_bytes(),
                source_bytes,
                "open changed {name} source"
            );
            let saved = library
                .save_source(&opened.id, &opened.source, &opened.content_hash)
                .unwrap();
            let reopened = library.open_work_folder(&opened.id).unwrap();
            assert_eq!(
                reopened.source.as_bytes(),
                source_bytes,
                "save/reopen changed {name} source"
            );
            assert_eq!(saved.content_hash, reopened.content_hash);

            let archive_path = temp.path().join("fixture.elef");
            let mut archive = Cursor::new(Vec::new());
            library.export_elef(&opened.id, &mut archive).unwrap();
            fs::write(&archive_path, archive.into_inner()).unwrap();
            let imported_root = temp.path().join("imported-library");
            fs::create_dir(&imported_root).unwrap();
            let imported_library = Library::open(&imported_root).unwrap();
            let imported = imported_library.import_elef(&archive_path, None).unwrap();
            let imported_snapshot = imported_library
                .read_source_snapshot(&imported.work_folder.id)
                .unwrap();
            assert_eq!(
                imported_snapshot.source.as_bytes(),
                source_bytes,
                "archive import changed {name} source"
            );
            if with_media {
                assert_eq!(
                    fs::read(
                        imported_root
                            .join(&imported.work_folder.name)
                            .join("images/release-pixel.png")
                    )
                    .unwrap(),
                    fs::read(fixtures.join("images/release-pixel.png")).unwrap()
                );
            }
        }
    }

    #[test]
    fn extract_archive_rejects_forged_zip_header_exceeding_declared_size() {
        let mut buffer = Cursor::new(Vec::new());
        {
            let mut writer = ZipWriter::new(&mut buffer);
            let options =
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            writer.start_file("document.md", options).unwrap();
            let payload = format!("# Forged\n{}", "a".repeat(4087));
            assert_eq!(payload.len(), 4096);
            writer.write_all(payload.as_bytes()).unwrap();
            writer.finish().unwrap();
        }
        let mut bytes = buffer.into_inner();
        let actual_len = 4096_u32.to_le_bytes();
        let forged_len = 10_u32.to_le_bytes();
        let mut patched = 0;
        for window in 0..bytes.len().saturating_sub(4) {
            if bytes[window..window + 4] == actual_len {
                bytes[window..window + 4].copy_from_slice(&forged_len);
                patched += 1;
            }
        }
        assert!(
            patched >= 2,
            "expected local and central headers to be patched"
        );

        let temp = tempfile::tempdir().unwrap();
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
        let error = super::extract_archive(&mut archive, temp.path()).unwrap_err();
        assert!(
            matches!(
                error,
                CoreError::Io(_) | CoreError::InvalidInput | CoreError::TooLarge
            ),
            "unexpected error: {error:?}"
        );
        let extracted = fs::read(temp.path().join("document.md")).unwrap();
        assert!(
            extracted.len() <= 11,
            "streaming read cap must stop before copying the full forged stream, got {} bytes",
            extracted.len()
        );
    }
}
