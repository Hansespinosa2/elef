//! Work folder open/read/create/rename/delete and name rules.

use std::fs;
use std::io::Read;
use std::path::Component;
use std::path::Path;

use caseless::default_case_fold_str;
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

use crate::assets::remove_stale_asset_temps;
use crate::consts::{
    MANIFEST_FILE, MANIFEST_SCHEMA_VERSION, MAX_LIBRARY_PREVIEW_SOURCE_BYTES,
    MAX_SEARCH_SOURCE_BYTES,
};
use crate::discovery::{choose_source_file, path_id};
use crate::io::{
    file_name, fingerprint_bytes, move_to_trash, read_regular_file_handle,
    read_regular_file_limited, sha256, write_new_file,
};
use crate::library::Library;
use crate::manifest::write_manifest_atomic;
use crate::types::{
    CoreError, OpenWorkFolder, SourceSnapshot, WorkFolderManifest, WorkFolderPreview,
    WorkFolderRecord, WorkFolderSummary,
};
use crate::writes::remove_stale_temps;

pub(crate) fn validate_work_folder_name(name: &str) -> Result<(), CoreError> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed != name
        || name == "."
        || name == ".."
        || name.starts_with('.')
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
        || Path::new(name)
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err(CoreError::InvalidInput);
    }
    Ok(())
}

/// Heading for a freshly created Work. Mirrors the shared `buildNewWorkSource`
/// title normalization in packages/work-model, so the desktop store seeds
/// exactly the web default.
fn new_work_heading(name: &str) -> String {
    name.replace(['\r', '\n'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

pub(crate) fn normalized_name(name: &str) -> String {
    default_case_fold_str(&name.nfc().collect::<String>())
        .nfc()
        .collect()
}

pub(crate) fn name_warnings(name: &str) -> Vec<String> {
    let mut warnings = Vec::new();
    if name
        .chars()
        .any(|character| "/\\:*?\"<>|".contains(character))
        || name.ends_with('.')
        || name.ends_with(' ')
        || is_reserved_device_name(name)
    {
        warnings.push("This folder name may not work on every supported filesystem.".into());
    }
    warnings
}

pub(crate) fn is_reserved_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or_default().to_uppercase();
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem
                .chars()
                .last()
                .is_some_and(|number| ('1'..='9').contains(&number)))
}

impl Library {
    pub fn open_work_folder(&self, id: &str) -> Result<OpenWorkFolder, CoreError> {
        let lock = self.write_lock(id);
        let _guard = lock.lock().expect("work folder write lock poisoned");
        let mut record = self.record(id)?;
        self.validate_work_folder_path(&record.path)?;
        remove_stale_temps(&record.path)?;
        remove_stale_asset_temps(&record.path.join("images"))?;

        if record.identity_repair {
            let manifest = WorkFolderManifest {
                id: Uuid::new_v4(),
                schema_version: MANIFEST_SCHEMA_VERSION,
            };
            match write_manifest_atomic(&record.path, &manifest) {
                Ok(()) => {
                    record.id = manifest.id.to_string();
                    record.manifest = Some(manifest);
                    record.identity_repair = false;
                    record.notices.clear();
                }
                Err(_) => {
                    record.notices.push(
                        "This duplicate Work identity could not be repaired because the folder is read-only. Its path is used as identity.".into(),
                    );
                }
            }
        } else if record.manifest.is_none() && !record.path.join(MANIFEST_FILE).exists() {
            let manifest = WorkFolderManifest {
                id: Uuid::new_v4(),
                schema_version: MANIFEST_SCHEMA_VERSION,
            };
            match write_manifest_atomic(&record.path, &manifest) {
                Ok(()) => {
                    record.id = manifest.id.to_string();
                    record.manifest = Some(manifest);
                    record.identity_repair = false;
                    record.notices.clear();
                }
                Err(_) => {
                    record.notices.push(
                        "This folder is read-only. Its identity is based on its current path."
                            .into(),
                    );
                }
            }
        }

        let source = read_regular_file_limited(&record.source_path, MAX_SEARCH_SOURCE_BYTES)?;
        let fingerprint = fingerprint_bytes(&source, &record.source_path)?;
        let source = String::from_utf8(source).map_err(|_| CoreError::InvalidInput)?;
        record.persisted_source = Some(source.clone());
        let result = OpenWorkFolder {
            id: record.id.clone(),
            name: file_name(&record.path),
            source,
            source_file: record.source_file.clone(),
            content_hash: fingerprint.content_hash.clone(),
            fingerprint,
            manifest: record.manifest.clone(),
            notices: record.notices.clone(),
        };
        self.refresh_record(record);
        Ok(result)
    }

    pub fn read_source_snapshot(&self, id: &str) -> Result<SourceSnapshot, CoreError> {
        let mut record = self.record(id)?;
        let path_missing = match self.validate_work_folder_path(&record.path) {
            Ok(()) => false,
            Err(CoreError::NotFound) => true,
            Err(error) => return Err(error),
        };
        let source_changed = !path_missing
            && choose_source_file(&record.path)?.as_deref() != Some(record.source_file.as_str());
        if path_missing || source_changed {
            self.list_work_folders()?;
            record = self.record(id)?;
        }
        self.validate_work_folder_path(&record.path)?;
        let bytes = read_regular_file_limited(&record.source_path, MAX_SEARCH_SOURCE_BYTES)?;
        let content_hash = sha256(&bytes);
        let source = String::from_utf8(bytes).map_err(|_| CoreError::InvalidInput)?;
        Ok(SourceSnapshot {
            source,
            source_file: record.source_file,
            content_hash,
        })
    }

    /// Read a bounded, read-only source sample for the library card preview.
    /// This deliberately does not create or repair `elef.json` during listing.
    pub fn read_work_folder_preview(&self, id: &str) -> Result<WorkFolderPreview, CoreError> {
        let record = self.record(id)?;
        self.validate_work_folder_path(&record.path)?;
        let preview_limit = MAX_LIBRARY_PREVIEW_SOURCE_BYTES as usize;
        let mut bytes = Vec::with_capacity(preview_limit);
        read_regular_file_handle(&record.source_path)?
            .take((preview_limit + 1) as u64)
            .read_to_end(&mut bytes)?;
        let is_truncated = bytes.len() > preview_limit;
        if is_truncated {
            bytes.truncate(preview_limit);
        }
        let source = match String::from_utf8(bytes) {
            Ok(source) => source,
            Err(error) if is_truncated && error.utf8_error().error_len().is_none() => {
                let valid_up_to = error.utf8_error().valid_up_to();
                let mut bytes = error.into_bytes();
                bytes.truncate(valid_up_to);
                String::from_utf8(bytes).map_err(|_| CoreError::InvalidInput)?
            }
            Err(_) => return Err(CoreError::InvalidInput),
        };
        Ok(WorkFolderPreview {
            source,
            source_file: record.source_file,
        })
    }

    pub fn create_work_folder(&self, name: &str, kind: &str) -> Result<OpenWorkFolder, CoreError> {
        validate_work_folder_name(name)?;
        if !matches!(kind, "presentation" | "document") {
            return Err(CoreError::InvalidInput);
        }

        let path = self.root.join(name);
        if path.exists() || self.name_collision_exists(name)? {
            return Err(CoreError::InvalidInput);
        }
        fs::create_dir(&path)?;

        let source_file = if kind == "document" {
            "document.md"
        } else {
            "presentation.md"
        };
        // New Works start with visible YAML front matter carrying the canonical
        // "match" theme default, mirroring the shared buildNewWorkSource seed
        // (desktop has no workspace style setting). Both hosts open the same
        // editable header.
        let source = format!("---\ntheme: match\n---\n# {}\n\n", new_work_heading(name));
        write_new_file(&path.join(source_file), source.as_bytes())?;
        let manifest = WorkFolderManifest {
            id: Uuid::new_v4(),
            schema_version: MANIFEST_SCHEMA_VERSION,
        };
        let mut notices = Vec::new();
        if write_manifest_atomic(&path, &manifest).is_err() {
            notices.push("The Work opened, but its identity manifest could not be saved.".into());
        }

        let canonical_path = fs::canonicalize(&path)?;
        let record = WorkFolderRecord {
            id: if notices.is_empty() {
                manifest.id.to_string()
            } else {
                path_id(&canonical_path)
            },
            path: canonical_path.clone(),
            source_path: canonical_path.join(source_file),
            source_file: source_file.into(),
            manifest: if notices.is_empty() {
                Some(manifest)
            } else {
                None
            },
            notices,
            identity_repair: false,
            persisted_source: Some(source.clone()),
        };
        let id = record.id.clone();
        self.refresh_record(record);
        self.open_work_folder(&id)
    }

    pub fn rename_work_folder(
        &self,
        id: &str,
        new_name: &str,
    ) -> Result<WorkFolderSummary, CoreError> {
        validate_work_folder_name(new_name)?;
        let lock = self.write_lock(id);
        let _guard = lock.lock().expect("work folder write lock poisoned");
        let record = self.record(id)?;
        self.validate_work_folder_path(&record.path)?;
        if self.name_collision_exists(new_name)?
            && normalized_name(&file_name(&record.path)) != normalized_name(new_name)
        {
            return Err(CoreError::InvalidInput);
        }

        let target = self.root.join(new_name);
        let case_only_target = target.exists() && target != record.path;
        if case_only_target {
            let same_dir = fs::canonicalize(&target)
                .map(|resolved| resolved == record.path)
                .unwrap_or(false);
            if !same_dir {
                return Err(CoreError::InvalidInput);
            }
        }
        self.derived_index.invalidate_path(&record.source_path);
        self.invalidate_asset_owner_index();
        if case_only_target {
            // Case-insensitive filesystems report an existing target for a
            // case-only rename, so stage through a unique sibling first.
            let temp = self.root.join(format!(".elef-rename-{}", Uuid::new_v4()));
            fs::rename(&record.path, &temp)?;
            if let Err(error) = fs::rename(&temp, &target) {
                if let Err(rollback_error) = fs::rename(&temp, &record.path) {
                    return Err(CoreError::Io(std::io::Error::other(format!(
                        "rename failed ({error}); rollback failed ({rollback_error}); folder staged at {}",
                        temp.display()
                    ))));
                }
                return Err(error.into());
            }
        } else {
            fs::rename(&record.path, &target)?;
        }
        let canonical_path = fs::canonicalize(&target)?;
        let source_path = canonical_path.join(&record.source_file);
        let renamed = WorkFolderRecord {
            id: record.id,
            path: canonical_path,
            source_path,
            source_file: record.source_file,
            manifest: record.manifest,
            notices: record.notices,
            identity_repair: record.identity_repair,
            persisted_source: record.persisted_source,
        };
        let summary = self.summary(&renamed);
        self.refresh_record(renamed);
        Ok(summary)
    }

    pub fn delete_work_folder(&self, id: &str) -> Result<(), CoreError> {
        let lock = self.write_lock(id);
        let _guard = lock.lock().expect("work folder write lock poisoned");
        let record = self.record(id)?;
        self.validate_work_folder_path(&record.path)?;
        self.derived_index.invalidate_path(&record.source_path);
        self.invalidate_asset_owner_index();
        move_to_trash(&record.path)
            .map_err(|_| CoreError::Io(std::io::Error::other("trash failed")))?;
        self.records
            .write()
            .expect("work folder index lock poisoned")
            .remove(id);
        self.search_watch_epoch
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        // Purge snapshot history: deterministic path-ids mean a deck recreated
        // at the same path would otherwise inherit (and could restore) the
        // deleted deck's history. Runs after the trash succeeds so a failed
        // delete keeps its history.
        match fs::remove_dir_all(self.snapshot_dir(id)) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(CoreError::Io(std::io::Error::other(format!(
                "snapshot history purge failed: {error}"
            )))),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use crate::consts::{MANIFEST_FILE, MAX_LIBRARY_PREVIEW_SOURCE_BYTES};
    use crate::derived_index::FileMetadataKey;
    use crate::discovery::path_id;
    use crate::io::sha256;
    use crate::test_support::{library, write_work_folder};
    use crate::types::CoreError;
    use crate::work_folders::{name_warnings, normalized_name, validate_work_folder_name};

    #[test]
    fn first_open_creates_manifest_and_returns_content_fingerprint() {
        let (temp, library) = library();
        let work_folder = write_work_folder(temp.path(), "My Work", &[("talk.md", "# Notes\n")]);
        let id = path_id(&work_folder.canonicalize().unwrap());
        library.list_work_folders().unwrap();

        let opened = library.open_work_folder(&id).unwrap();
        assert_eq!(opened.source, "# Notes\n");
        assert_eq!(opened.fingerprint.content_hash, sha256(b"# Notes\n"));
        assert!(opened.manifest.is_some());
        assert!(work_folder.join(MANIFEST_FILE).is_file());
    }

    #[test]
    fn delete_invalidates_search_metadata_before_same_path_recreation() {
        let (temp, library) = library();
        let folder = write_work_folder(
            temp.path(),
            "Recreated Search",
            &[("document.md", "oldsearchtoken")],
        );
        let id = path_id(&folder.canonicalize().unwrap());
        library.list_work_folders().unwrap();
        let source_path = folder.join("document.md");
        let old_key = FileMetadataKey::read(&source_path).unwrap();
        assert_eq!(
            library
                .search_work_folders("oldsearchtoken", 30)
                .unwrap()
                .len(),
            1
        );

        library.delete_work_folder(&id).unwrap();

        assert!(
            library
                .derived_index
                .cached_search_fields(&old_key)
                .is_none()
        );
        let replacement = write_work_folder(
            temp.path(),
            "Recreated Search",
            &[("document.md", "newsearchtoken")],
        );
        assert_eq!(replacement, folder);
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
    fn rename_invalidates_search_metadata_for_the_old_source_path() {
        let (temp, library) = library();
        let folder = write_work_folder(
            temp.path(),
            "Before Rename",
            &[("document.md", "oldsearchtoken")],
        );
        let id = path_id(&folder.canonicalize().unwrap());
        library.list_work_folders().unwrap();
        let old_source_path = folder.join("document.md");
        let old_key = FileMetadataKey::read(&old_source_path).unwrap();
        library.search_work_folders("oldsearchtoken", 30).unwrap();

        library.rename_work_folder(&id, "After Rename").unwrap();

        assert!(
            library
                .derived_index
                .cached_search_fields(&old_key)
                .is_none()
        );
        assert_eq!(
            library
                .search_work_folders("oldsearchtoken", 30)
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn create_work_folder_seeds_visible_theme_front_matter_by_default() {
        let (_temp, library) = library();
        let document = library
            .create_work_folder("Fresh work", "document")
            .unwrap();
        assert_eq!(document.source_file, "document.md");
        assert_eq!(document.source, "---\ntheme: match\n---\n# Fresh work\n\n");

        let deck = library
            .create_work_folder("Fresh deck", "presentation")
            .unwrap();
        assert_eq!(deck.source_file, "presentation.md");
        assert_eq!(deck.source, "---\ntheme: match\n---\n# Fresh deck\n\n");

        // Opening shows the same editable header the create returned.
        let reopened = library.open_work_folder(&document.id).unwrap();
        assert_eq!(reopened.source, document.source);
    }

    #[test]
    fn create_work_folder_heading_collapses_whitespace_like_the_shared_seed() {
        let (_temp, library) = library();
        let work_folder = library
            .create_work_folder("Fresh\n  work", "document")
            .unwrap();
        assert_eq!(
            work_folder.source,
            "---\ntheme: match\n---\n# Fresh work\n\n"
        );
    }

    #[test]
    fn source_snapshot_detects_external_bytes_without_writing_manifest() {
        let (temp, library) = library();
        let work_folder =
            write_work_folder(temp.path(), "External", &[("presentation.md", "first")]);
        let id = path_id(&work_folder.canonicalize().unwrap());
        library.list_work_folders().unwrap();

        let first = library.read_source_snapshot(&id).unwrap();
        assert_eq!(first.source, "first");
        assert_eq!(first.source_file, "presentation.md");
        assert_eq!(first.content_hash, sha256(b"first"));
        assert!(!work_folder.join(MANIFEST_FILE).exists());

        fs::write(work_folder.join("presentation.md"), "external").unwrap();
        let changed = library.read_source_snapshot(&id).unwrap();
        assert_eq!(changed.source, "external");
        assert_eq!(changed.source_file, "presentation.md");
        assert_ne!(changed.content_hash, first.content_hash);
        assert!(!work_folder.join(MANIFEST_FILE).exists());
    }

    #[test]
    fn library_preview_is_bounded_read_only_and_uses_the_selected_source() {
        let (temp, library) = library();
        let work_folder = write_work_folder(temp.path(), "Preview", &[("talk.md", "# A preview")]);
        let id = path_id(&work_folder.canonicalize().unwrap());
        library.list_work_folders().unwrap();

        let preview = library.read_work_folder_preview(&id).unwrap();
        assert_eq!(preview.source, "# A preview");
        assert_eq!(preview.source_file, "talk.md");
        assert!(!work_folder.join(MANIFEST_FILE).exists());

        let mut large_source = vec![b'x'; MAX_LIBRARY_PREVIEW_SOURCE_BYTES as usize - 1];
        large_source.extend_from_slice("é trailing".as_bytes());
        fs::write(work_folder.join("talk.md"), large_source).unwrap();
        let truncated = library.read_work_folder_preview(&id).unwrap();
        assert_eq!(
            truncated.source.len(),
            MAX_LIBRARY_PREVIEW_SOURCE_BYTES as usize - 1
        );
        assert!(truncated.source.is_char_boundary(truncated.source.len()));

        fs::write(
            work_folder.join("talk.md"),
            b"short source with incomplete UTF-8: \xC3",
        )
        .unwrap();
        assert!(matches!(
            library.read_work_folder_preview(&id),
            Err(CoreError::InvalidInput)
        ));
    }

    #[test]
    fn source_snapshot_tracks_source_rule_changes_without_creating_a_manifest() {
        let (temp, library) = library();
        let work_folder =
            write_work_folder(temp.path(), "Source Choice", &[("talk.md", "same bytes")]);
        let id = path_id(&work_folder.canonicalize().unwrap());
        library.list_work_folders().unwrap();

        let first = library.read_source_snapshot(&id).unwrap();
        assert_eq!(first.source_file, "talk.md");
        fs::write(work_folder.join("presentation.md"), "preferred source").unwrap();

        let changed = library.read_source_snapshot(&id).unwrap();
        assert_eq!(changed.source_file, "presentation.md");
        assert_eq!(changed.source, "preferred source");
        assert!(!work_folder.join(MANIFEST_FILE).exists());
    }

    #[test]
    fn source_snapshot_finds_a_renamed_work_folder_by_its_manifest_identity() {
        let (temp, library) = library();
        let work_folder = write_work_folder(temp.path(), "Before Rename", &[("talk.md", "source")]);
        let id = path_id(&work_folder.canonicalize().unwrap());
        library.list_work_folders().unwrap();
        let opened = library.open_work_folder(&id).unwrap();
        let stable_id = opened.id;
        fs::rename(&work_folder, temp.path().join("After Rename")).unwrap();

        let snapshot = library.read_source_snapshot(&stable_id).unwrap();
        assert_eq!(snapshot.source, "source");
        assert_eq!(snapshot.source_file, "talk.md");
    }

    #[test]
    fn rename_waits_for_the_per_work_folder_write_lock() {
        use std::sync::mpsc;
        use std::time::Duration;

        let (temp, library) = library();
        let work_folder = write_work_folder(
            temp.path(),
            "Before Rename",
            &[("presentation.md", "source")],
        );
        let id = path_id(&work_folder.canonicalize().unwrap());
        library.list_work_folders().unwrap();
        let opened = library.open_work_folder(&id).unwrap();

        // Hold the same per-work-folder lock save_source holds across its
        // persist + refresh_record critical section.
        let lock = library.write_lock(&opened.id);
        let guard = lock.lock().expect("hold the write lock");
        std::thread::scope(|scope| {
            let (sender, receiver) = mpsc::channel();
            let (started_tx, started_rx) = mpsc::channel();
            let rename_id = opened.id.clone();
            let library_ref = &library;
            scope.spawn(move || {
                started_tx.send(()).expect("signal worker start");
                sender
                    .send(library_ref.rename_work_folder(&rename_id, "After Rename"))
                    .expect("report the rename result");
            });
            started_rx
                .recv_timeout(Duration::from_secs(20))
                .expect("worker attempted the rename");
            assert!(
                receiver.recv_timeout(Duration::from_millis(500)).is_err(),
                "rename must wait for the per-work-folder write lock"
            );
            drop(guard);
            let summary = receiver
                .recv_timeout(Duration::from_secs(20))
                .expect("rename completes once the lock is released")
                .unwrap();
            assert_eq!(summary.name, "After Rename");
        });

        assert!(temp.path().join("After Rename").is_dir());
        let reopened = library.open_work_folder(&opened.id).unwrap();
        assert_eq!(reopened.source, "source");
    }

    #[test]
    fn delete_waits_for_the_per_work_folder_write_lock() {
        use std::sync::mpsc;
        use std::time::Duration;

        let (temp, library) = library();
        let work_folder = write_work_folder(
            temp.path(),
            "Before Delete",
            &[("presentation.md", "source")],
        );
        let id = path_id(&work_folder.canonicalize().unwrap());
        library.list_work_folders().unwrap();
        let opened = library.open_work_folder(&id).unwrap();

        // Hold the same per-work-folder lock save_source holds across its
        // persist + refresh_record critical section: an unlocked delete could
        // remove the index entry while a save is mid-flight, and the save's
        // refresh would then resurrect a record pointing at the trashed path.
        let lock = library.write_lock(&opened.id);
        let guard = lock.lock().expect("hold the write lock");
        std::thread::scope(|scope| {
            let (sender, receiver) = mpsc::channel();
            let (started_tx, started_rx) = mpsc::channel();
            let delete_id = opened.id.clone();
            let library_ref = &library;
            scope.spawn(move || {
                started_tx.send(()).expect("signal worker start");
                sender
                    .send(library_ref.delete_work_folder(&delete_id))
                    .expect("report the delete result");
            });
            started_rx
                .recv_timeout(Duration::from_secs(20))
                .expect("worker attempted the delete");
            assert!(
                receiver.recv_timeout(Duration::from_millis(500)).is_err(),
                "delete must wait for the per-work-folder write lock"
            );
            drop(guard);
            receiver
                .recv_timeout(Duration::from_secs(20))
                .expect("delete completes once the lock is released")
                .unwrap();
        });

        assert!(!work_folder.exists());
        assert!(matches!(
            library.open_work_folder(&opened.id),
            Err(CoreError::NotFound)
        ));
        assert!(matches!(
            library.save_source(&opened.id, "resurrected?", &opened.content_hash),
            Err(CoreError::NotFound)
        ));
    }

    #[test]
    fn delete_purges_snapshot_history_so_a_recreated_deck_starts_fresh() {
        let (temp, library) = library();
        let work_folder = write_work_folder(temp.path(), "Notes", &[("presentation.md", "v1")]);
        let id = path_id(&work_folder.canonicalize().unwrap());
        library.list_work_folders().unwrap();
        let opened = library.open_work_folder(&id).unwrap();
        library.take_snapshot(&opened.id, "manual", None).unwrap();
        assert_eq!(library.list_snapshots(&opened.id).unwrap().len(), 1);

        library.delete_work_folder(&opened.id).unwrap();

        let recreated = write_work_folder(temp.path(), "Notes", &[("presentation.md", "v2")]);
        let recreated_id = path_id(&recreated.canonicalize().unwrap());
        assert_eq!(
            recreated_id, id,
            "deterministic path-ids are what make orphaned history inheritable"
        );
        library.list_work_folders().unwrap();
        let reopened = library.open_work_folder(&recreated_id).unwrap();
        assert_eq!(reopened.source, "v2");
        assert!(library.list_snapshots(&reopened.id).unwrap().is_empty());
    }

    #[test]
    fn work_folder_names_are_single_safe_path_components_and_collisions_are_normalized() {
        assert!(validate_work_folder_name("Notes").is_ok());
        assert!(validate_work_folder_name("../outside").is_err());
        assert!(validate_work_folder_name("with/slash").is_err());
        assert_eq!(normalized_name("Cafe\u{301}"), normalized_name("Café"));
        assert_eq!(normalized_name("My Work"), normalized_name("my work"));
        assert_eq!(normalized_name("Straße"), normalized_name("STRASSE"));
        assert_eq!(normalized_name("ΟΣ"), normalized_name("ος"));
    }

    #[test]
    fn unsafe_cross_platform_names_are_warned_about() {
        assert_eq!(name_warnings("My:Work").len(), 1);
        assert_eq!(name_warnings("CON").len(), 1);
        assert!(name_warnings("My Work").is_empty());
    }
}
