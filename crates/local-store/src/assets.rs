//! Content-addressed media assets.

use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::SystemTime;

use sha2::{Digest, Sha256};
use tempfile::Builder as TempFileBuilder;

use crate::consts::{
    ASSET_TYPES, MAX_ARCHIVE_ENTRIES, MAX_ASSET_BYTES, MAX_WORK_FOLDER_MEDIA_BYTES,
    STALE_TEMP_AGE_SECONDS,
};
use crate::derived_index::FileMetadataKey;
use crate::io::{
    move_to_trash, read_regular_file_handle, read_regular_file_limited, sha256, sync_directory,
};
use crate::library::{AssetOwnerCandidate, AssetOwnerIndex, Library};
use crate::types::{CoreError, StoredAsset, UploadedAsset};

const MAX_ASSET_OWNER_INDEX_ENTRIES: usize = 1_000_000;

fn verified_asset_key(path: &Path, expected_digest: &str) -> Result<FileMetadataKey, CoreError> {
    let before = FileMetadataKey::read(path)?;
    if before.size > MAX_ASSET_BYTES as u64 {
        return Err(CoreError::TooLarge);
    }
    let file = read_regular_file_handle(path)?;
    let digest = hash_reader_with_limit(file, MAX_ASSET_BYTES as u64)?;
    let after = FileMetadataKey::read(path)?;
    if before != after || digest != expected_digest {
        return Err(CoreError::NotFound);
    }
    Ok(after)
}

fn hash_reader_with_limit(mut reader: impl Read, max_bytes: u64) -> Result<String, CoreError> {
    let mut hasher = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    let mut bytes_read = 0_u64;
    loop {
        let remaining_with_sentinel = max_bytes.saturating_add(1).saturating_sub(bytes_read);
        if remaining_with_sentinel == 0 {
            return Err(CoreError::TooLarge);
        }
        let read_limit = remaining_with_sentinel.min(buffer.len() as u64) as usize;
        let count = reader.read(&mut buffer[..read_limit])?;
        if count == 0 {
            break;
        }
        bytes_read = bytes_read.saturating_add(count as u64);
        if bytes_read > max_bytes {
            return Err(CoreError::TooLarge);
        }
        hasher.update(&buffer[..count]);
    }
    Ok(hex::encode(hasher.finalize()))
}

pub(crate) fn remove_stale_asset_temps(images_dir: &Path) -> Result<(), CoreError> {
    match fs::symlink_metadata(images_dir) {
        Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {}
        Ok(_) => return Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(CoreError::Io(error)),
    }
    let now = SystemTime::now();
    for entry in fs::read_dir(images_dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with(".elef-asset-") || !name.ends_with(".tmp") {
            continue;
        }
        let file_type = entry.file_type()?;
        if !file_type.is_file() || file_type.is_symlink() {
            continue;
        }
        let old_enough = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age.as_secs() >= STALE_TEMP_AGE_SECONDS);
        if old_enough {
            fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

pub(crate) fn check_asset_quota(images_dir: &Path, additional_bytes: u64) -> Result<(), CoreError> {
    check_asset_quota_with_limit(
        images_dir,
        additional_bytes,
        MAX_WORK_FOLDER_MEDIA_BYTES,
        MAX_ARCHIVE_ENTRIES,
    )
}

pub(crate) fn check_asset_quota_with_limit(
    images_dir: &Path,
    additional_bytes: u64,
    max_bytes: u64,
    max_entries: usize,
) -> Result<(), CoreError> {
    let mut pending = vec![images_dir.to_path_buf()];
    let mut bytes = additional_bytes;
    let mut entries = 0usize;

    while let Some(directory) = pending.pop() {
        for entry in fs::read_dir(directory)? {
            let entry = entry?;
            let metadata = fs::symlink_metadata(entry.path())?;
            let file_type = metadata.file_type();
            if file_type.is_symlink() {
                return Err(CoreError::PathRejected);
            }
            if file_type.is_dir() {
                entries = entries.checked_add(1).ok_or(CoreError::TooLarge)?;
                pending.push(entry.path());
                continue;
            }
            if !file_type.is_file() {
                return Err(CoreError::PathRejected);
            }

            entries = entries.checked_add(1).ok_or(CoreError::TooLarge)?;
            if entries > max_entries {
                return Err(CoreError::TooLarge);
            }
            bytes = bytes
                .checked_add(metadata.len())
                .ok_or(CoreError::TooLarge)?;
            if bytes > max_bytes {
                return Err(CoreError::TooLarge);
            }
        }
    }

    if bytes > max_bytes || entries > max_entries {
        return Err(CoreError::TooLarge);
    }
    Ok(())
}

fn resolve_images_directory(
    work_folder: &Path,
    create: bool,
) -> Result<Option<PathBuf>, CoreError> {
    let images = work_folder.join("images");
    match fs::symlink_metadata(&images) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
            return Err(CoreError::PathRejected);
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && create => {
            fs::create_dir(&images)?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(CoreError::Io(error)),
    }
    let canonical_images = fs::canonicalize(&images).map_err(|_| CoreError::PathRejected)?;
    if canonical_images.parent() != Some(work_folder) {
        return Err(CoreError::PathRejected);
    }
    Ok(Some(canonical_images))
}

pub(crate) fn detect_asset_type(bytes: &[u8]) -> Result<(&'static str, &'static str), CoreError> {
    let starts_with = |signature: &[u8]| bytes.starts_with(signature);
    if starts_with(b"\x89PNG\r\n\x1a\n") {
        return Ok(("png", "image/png"));
    }
    if starts_with(b"\xff\xd8\xff") {
        return Ok(("jpg", "image/jpeg"));
    }
    if starts_with(b"GIF87a") || starts_with(b"GIF89a") {
        return Ok(("gif", "image/gif"));
    }
    if starts_with(b"BM") {
        return Ok(("bmp", "image/bmp"));
    }
    if starts_with(b"II*\0") || starts_with(b"MM\0*") {
        return Ok(("tif", "image/tiff"));
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Ok(("webp", "image/webp"));
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        let brand = String::from_utf8_lossy(&bytes[8..bytes.len().min(32)]).to_ascii_lowercase();
        if brand.contains("avif") || brand.contains("avis") {
            return Ok(("avif", "image/avif"));
        }
        if [
            "heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1",
        ]
        .iter()
        .any(|value| brand.contains(value))
        {
            return Ok(("heic", "image/heic"));
        }
        if brand.contains("isom") || brand.contains("mp41") || brand.contains("mp42") {
            return Ok(("mp4", "video/mp4"));
        }
    }
    Err(CoreError::InvalidInput)
}

pub(crate) fn markdown_alt_text(filename: &str) -> String {
    let filename = filename
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("image")
        .to_owned();
    let basename = filename
        .rsplit_once('.')
        .filter(|(stem, extension)| !stem.is_empty() && !extension.is_empty())
        .map(|(stem, _extension)| stem)
        .unwrap_or(&filename)
        .chars()
        .filter(|character| !character.is_control())
        .take(255)
        .collect::<String>();
    let basename = basename.trim();
    let basename = if basename.is_empty() {
        "image"
    } else {
        basename
    };
    basename
        .replace('\\', "\\\\")
        .replace('[', "\\[")
        .replace(']', "\\]")
}

pub(crate) fn is_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

impl Library {
    pub fn upload_asset(
        &self,
        id: &str,
        filename: &str,
        declared_type: &str,
        bytes: &[u8],
        fit: &str,
    ) -> Result<UploadedAsset, CoreError> {
        if bytes.is_empty() || bytes.len() > MAX_ASSET_BYTES {
            return Err(CoreError::TooLarge);
        }
        if filename.len() > 255 || !matches!(fit, "contain" | "cover") {
            return Err(CoreError::InvalidInput);
        }

        let lock = self.write_lock(id);
        let _guard = lock.lock().expect("work folder write lock poisoned");
        let record = self.record(id)?;
        self.validate_work_folder_path(&record.path)?;
        let (extension, content_type) = detect_asset_type(bytes)?;
        let declared_type = declared_type.split(';').next().unwrap_or("").trim();
        if !declared_type.is_empty() && declared_type != content_type {
            return Err(CoreError::InvalidInput);
        }
        if content_type == "video/mp4" && record.source_file == "document.md" {
            return Err(CoreError::InvalidInput);
        }

        let canonical_images =
            resolve_images_directory(&record.path, true)?.ok_or(CoreError::PathRejected)?;
        remove_stale_asset_temps(&canonical_images)?;

        let digest = sha256(bytes);
        let stored_path = canonical_images.join(format!("{digest}.{extension}"));
        match fs::symlink_metadata(&stored_path) {
            Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
                return Err(CoreError::PathRejected);
            }
            Ok(_) => {
                let existing = read_regular_file_limited(&stored_path, MAX_ASSET_BYTES as u64)?;
                if sha256(&existing) != digest {
                    return Err(CoreError::PathRejected);
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                check_asset_quota(&canonical_images, bytes.len() as u64)?;
                let mut temp = TempFileBuilder::new()
                    .prefix(".elef-asset-")
                    .suffix(".tmp")
                    .tempfile_in(&canonical_images)?;
                temp.write_all(bytes)?;
                temp.as_file().sync_all()?;
                match temp.persist_noclobber(&stored_path) {
                    Ok(_) => sync_directory(&canonical_images)?,
                    Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
                        let existing =
                            read_regular_file_limited(&stored_path, MAX_ASSET_BYTES as u64)?;
                        if sha256(&existing) != digest {
                            return Err(CoreError::PathRejected);
                        }
                    }
                    Err(error) => return Err(CoreError::Io(error.error)),
                }
            }
            Err(error) => return Err(CoreError::Io(error)),
        }

        // Bind the durable fingerprint to bytes read from the same stable
        // asset version. A sync client can replace a just-written path before
        // its metadata key is recorded.
        let stored_key = verified_asset_key(&stored_path, &digest)?;
        self.derived_index
            .cache_hash(stored_key.clone(), digest.clone());
        self.asset_hash_index
            .lock()
            .expect("asset hash index poisoned")
            .cache_hash(stored_key, digest.clone());
        self.persist_derived_index();
        let alt = markdown_alt_text(filename);
        self.invalidate_asset_owner_index();
        Ok(UploadedAsset {
            digest: digest.clone(),
            content_type: content_type.into(),
            source: format!("![{alt}](elef-asset:{digest} \"fit:{fit}\")"),
        })
    }

    pub fn read_asset(&self, id: &str, digest: &str) -> Result<(Vec<u8>, &'static str), CoreError> {
        if !is_sha256(digest) {
            return Err(CoreError::NotFound);
        }
        let record = self.record(id)?;
        self.validate_work_folder_path(&record.path)?;
        let Some(canonical_images) = resolve_images_directory(&record.path, false)? else {
            return Err(CoreError::NotFound);
        };

        for (extension, content_type) in ASSET_TYPES {
            let path = canonical_images.join(format!("{digest}.{extension}"));
            match fs::symlink_metadata(&path) {
                Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
                    return Err(CoreError::PathRejected);
                }
                Ok(_) => {
                    let key_before = FileMetadataKey::read(&path)?;
                    let bytes = read_regular_file_limited(&path, MAX_ASSET_BYTES as u64)?;
                    let actual_digest = sha256(&bytes);
                    let key_after = FileMetadataKey::read(&path)?;
                    if actual_digest != digest || key_before != key_after {
                        return Err(CoreError::NotFound);
                    }
                    self.derived_index
                        .cache_hash(key_after.clone(), actual_digest.clone());
                    self.asset_hash_index
                        .lock()
                        .expect("asset hash index poisoned")
                        .cache_hash(key_after, actual_digest);
                    self.persist_derived_index();
                    return Ok((bytes, content_type));
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(CoreError::Io(error)),
            }
        }
        Err(CoreError::NotFound)
    }

    /// Reads an inclusive byte range from a verified content-addressed asset.
    /// The full digest is checked through the disposable metadata index first;
    /// only the requested bytes are then read into memory.
    pub fn read_asset_range(
        &self,
        id: &str,
        digest: &str,
        start: u64,
        end: u64,
    ) -> Result<(Vec<u8>, &'static str, u64), CoreError> {
        let digest = digest.to_ascii_lowercase();
        let (path, content_type, file_key) = self.content_addressed_asset(id, &digest, true)?;
        let size = file_key.size;
        if start > end || start >= size || end >= size {
            return Err(CoreError::InvalidInput);
        }
        let mut file = crate::io::read_regular_file_handle(&path)?;
        file.seek(SeekFrom::Start(start))?;
        let requested_size = end.saturating_sub(start).saturating_add(1);
        let mut bytes = Vec::with_capacity(requested_size.min(usize::MAX as u64) as usize);
        file.take(requested_size).read_to_end(&mut bytes)?;
        if bytes.len() as u64 != requested_size {
            return Err(CoreError::NotFound);
        }
        if FileMetadataKey::read(&path)? != file_key {
            return Err(CoreError::NotFound);
        }
        self.persist_derived_index();
        Ok((bytes, content_type, size))
    }

    pub fn asset_metadata(&self, id: &str, digest: &str) -> Result<StoredAsset, CoreError> {
        let digest = digest.to_ascii_lowercase();
        let (_, content_type, file_key) = self.content_addressed_asset(id, &digest, true)?;
        self.persist_derived_index();
        Ok(StoredAsset {
            digest,
            content_type: content_type.into(),
            size: file_key.size,
        })
    }

    pub fn read_asset_path(
        &self,
        id: &str,
        relative_path: &Path,
    ) -> Result<(Vec<u8>, &'static str), CoreError> {
        let path = self.resolve_asset_path(id, relative_path)?;
        let bytes = read_regular_file_limited(&path, MAX_ASSET_BYTES as u64)?;
        let (_, content_type) = detect_asset_type(&bytes)?;
        Ok((bytes, content_type))
    }

    pub fn asset_path_metadata(
        &self,
        id: &str,
        relative_path: &Path,
    ) -> Result<(u64, &'static str), CoreError> {
        let path = self.resolve_asset_path(id, relative_path)?;
        let file_key = FileMetadataKey::read(&path)?;
        if file_key.size > MAX_ASSET_BYTES as u64 {
            return Err(CoreError::TooLarge);
        }
        let mut file = crate::io::read_regular_file_handle(&path)?;
        let mut header_bytes = vec![0; file_key.size.min(32) as usize];
        file.read_exact(&mut header_bytes)?;
        let (_, content_type) = detect_asset_type(&header_bytes)?;
        if FileMetadataKey::read(&path)? != file_key {
            return Err(CoreError::NotFound);
        }
        Ok((file_key.size, content_type))
    }

    /// Reads an inclusive byte range from a scoped relative media path. The
    /// content type is checked from a bounded header read; only the requested
    /// media bytes are returned.
    pub fn read_asset_path_range(
        &self,
        id: &str,
        relative_path: &Path,
        start: u64,
        end: u64,
    ) -> Result<(Vec<u8>, &'static str, u64), CoreError> {
        let path = self.resolve_asset_path(id, relative_path)?;
        let file_key = FileMetadataKey::read(&path)?;
        let size = file_key.size;
        if size > MAX_ASSET_BYTES as u64 {
            return Err(CoreError::TooLarge);
        }
        if start > end || start >= size || end >= size {
            return Err(CoreError::InvalidInput);
        }
        let mut file = crate::io::read_regular_file_handle(&path)?;
        let mut header_bytes = vec![0; size.min(32) as usize];
        file.read_exact(&mut header_bytes)?;
        let (_, content_type) = detect_asset_type(&header_bytes)?;
        file.seek(SeekFrom::Start(start))?;
        let requested_size = end.saturating_sub(start).saturating_add(1);
        let mut bytes = Vec::with_capacity(requested_size.min(usize::MAX as u64) as usize);
        file.take(requested_size).read_to_end(&mut bytes)?;
        if bytes.len() as u64 != requested_size || FileMetadataKey::read(&path)? != file_key {
            return Err(CoreError::NotFound);
        }
        Ok((bytes, content_type, size))
    }

    fn resolve_asset_path(&self, id: &str, relative_path: &Path) -> Result<PathBuf, CoreError> {
        let components = relative_path.components().collect::<Vec<_>>();
        if components.len() < 2
            || components[0].as_os_str() != "images"
            || components
                .iter()
                .any(|component| !matches!(component, Component::Normal(_)))
        {
            return Err(CoreError::PathRejected);
        }

        let record = self.record(id)?;
        self.validate_work_folder_path(&record.path)?;
        let Some(canonical_images) = resolve_images_directory(&record.path, false)? else {
            return Err(CoreError::NotFound);
        };

        let mut path = canonical_images.clone();
        for (index, component) in components.iter().skip(1).enumerate() {
            path.push(component.as_os_str());
            let metadata = fs::symlink_metadata(&path).map_err(|error| {
                if error.kind() == std::io::ErrorKind::NotFound {
                    CoreError::NotFound
                } else {
                    CoreError::Io(error)
                }
            })?;
            if metadata.file_type().is_symlink() {
                return Err(CoreError::PathRejected);
            }
            let final_component = index + 2 == components.len();
            if (final_component && !metadata.is_file()) || (!final_component && !metadata.is_dir())
            {
                return Err(CoreError::PathRejected);
            }
        }
        let canonical_path = fs::canonicalize(&path).map_err(|_| CoreError::PathRejected)?;
        if !canonical_path.starts_with(&canonical_images) {
            return Err(CoreError::PathRejected);
        }
        Ok(canonical_path)
    }

    fn content_addressed_asset(
        &self,
        id: &str,
        digest: &str,
        require_process_verification: bool,
    ) -> Result<(PathBuf, &'static str, FileMetadataKey), CoreError> {
        if !is_sha256(digest) {
            return Err(CoreError::NotFound);
        }
        let record = self.record(id)?;
        self.validate_work_folder_path(&record.path)?;
        let images = record.path.join("images");
        let metadata = fs::symlink_metadata(&images).map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                CoreError::NotFound
            } else {
                CoreError::Io(error)
            }
        })?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err(CoreError::PathRejected);
        }
        let canonical_images = fs::canonicalize(&images).map_err(|_| CoreError::PathRejected)?;
        if canonical_images.parent() != Some(record.path.as_path()) {
            return Err(CoreError::PathRejected);
        }

        for (extension, content_type) in ASSET_TYPES {
            let path = canonical_images.join(format!("{digest}.{extension}"));
            match fs::symlink_metadata(&path) {
                Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
                    return Err(CoreError::PathRejected);
                }
                Ok(_) => {
                    let key_before_hash = FileMetadataKey::read(&path)?;
                    let (size, actual_digest) = if require_process_verification {
                        self.verified_cached_file_hash(&path)?
                    } else {
                        self.cached_file_hash(&path)?
                    };
                    let key_after_hash = FileMetadataKey::read(&path)?;
                    if actual_digest != digest
                        || size != key_after_hash.size
                        || key_before_hash != key_after_hash
                    {
                        return Err(CoreError::NotFound);
                    }
                    return Ok((path, content_type, key_after_hash));
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(CoreError::Io(error)),
            }
        }
        Err(CoreError::NotFound)
    }

    pub fn list_assets(&self, id: &str) -> Result<Vec<StoredAsset>, CoreError> {
        let record = self.record(id)?;
        self.validate_work_folder_path(&record.path)?;
        let Some(canonical_images) = resolve_images_directory(&record.path, false)? else {
            return Ok(Vec::new());
        };

        let mut assets = Vec::new();
        for entry in fs::read_dir(&canonical_images)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some((digest, extension)) = name.rsplit_once('.') else {
                continue;
            };
            if !is_sha256(digest) || digest != digest.to_ascii_lowercase() {
                continue;
            }
            let Some(content_type) = ASSET_TYPES
                .iter()
                .find(|(known, _)| *known == extension)
                .map(|(_, content_type)| *content_type)
            else {
                continue;
            };
            let file_type = entry.file_type()?;
            if file_type.is_symlink() {
                return Err(CoreError::PathRejected);
            }
            if !file_type.is_file() {
                continue;
            }
            let (size, actual_digest) = self.cached_file_hash(&entry.path())?;
            if actual_digest != digest {
                continue;
            }
            assets.push(StoredAsset {
                digest: digest.into(),
                content_type: content_type.into(),
                size,
            });
        }
        assets.sort_by(|left, right| left.digest.cmp(&right.digest));
        self.persist_derived_index();
        Ok(assets)
    }

    fn build_asset_owner_index(&self) -> Result<AssetOwnerIndex, CoreError> {
        let epoch = self.asset_owner_index_epoch.load(Ordering::Acquire);
        let mut by_digest: std::collections::HashMap<String, Vec<AssetOwnerCandidate>> =
            std::collections::HashMap::new();
        let mut entry_count = 0usize;
        for summary in self.list_work_folders()? {
            let record = self.record(&summary.id)?;
            self.validate_work_folder_path(&record.path)?;
            let images = record.path.join("images");
            let metadata = match fs::symlink_metadata(&images) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => return Err(CoreError::Io(error)),
            };
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                // Owner discovery spans the whole library. A corrupt media
                // directory must not prevent unrelated Works from resolving.
                continue;
            }
            let Ok(canonical_images) = fs::canonicalize(&images) else {
                continue;
            };
            if canonical_images.parent() != Some(record.path.as_path()) {
                continue;
            }
            for entry in fs::read_dir(canonical_images)? {
                let entry = entry?;
                let name = entry.file_name().to_string_lossy().into_owned();
                let Some((digest, extension)) = name.rsplit_once('.') else {
                    continue;
                };
                if !is_sha256(digest) || digest != digest.to_ascii_lowercase() {
                    continue;
                }
                let Some((_, content_type)) =
                    ASSET_TYPES.iter().find(|(known, _)| *known == extension)
                else {
                    continue;
                };
                let file_type = entry.file_type()?;
                if file_type.is_symlink() {
                    continue;
                }
                if !file_type.is_file() {
                    continue;
                }
                entry_count = entry_count.saturating_add(1);
                if entry_count > MAX_ASSET_OWNER_INDEX_ENTRIES {
                    return Ok(AssetOwnerIndex {
                        by_digest: std::collections::HashMap::new(),
                        disabled: true,
                        epoch,
                    });
                }
                by_digest
                    .entry(digest.to_ascii_lowercase())
                    .or_default()
                    .push(AssetOwnerCandidate {
                        work_id: summary.id.clone(),
                        path: entry.path(),
                        content_type,
                    });
            }
        }
        Ok(AssetOwnerIndex {
            by_digest,
            disabled: false,
            epoch,
        })
    }

    fn asset_owner_candidates(
        &self,
        digest: &str,
    ) -> Result<Option<Vec<AssetOwnerCandidate>>, CoreError> {
        let mut index = self
            .asset_owner_index
            .lock()
            .expect("asset owner index poisoned");
        if self.is_watcher_degraded() {
            *index = None;
            return Ok(None);
        }
        let epoch = self.asset_owner_index_epoch.load(Ordering::Acquire);
        if index.as_ref().is_none_or(|cached| cached.epoch != epoch) {
            *index = Some(self.build_asset_owner_index()?);
        }
        if index.as_ref().is_some_and(|cached| {
            cached.epoch != self.asset_owner_index_epoch.load(Ordering::Acquire)
        }) {
            *index = None;
            return Ok(None);
        }
        let index = index.as_ref().expect("asset owner index initialized");
        if index.disabled {
            return Ok(None);
        }
        Ok(Some(
            index.by_digest.get(digest).cloned().unwrap_or_default(),
        ))
    }

    /// Resolves a digest through the disposable owner index. A cold external
    /// asset is verified once and its fingerprint is persisted; later lookups
    /// avoid hashing or walking the media folders again.
    pub fn find_asset_owner(&self, digest: &str) -> Result<crate::types::AssetOwner, CoreError> {
        if !is_sha256(digest) {
            return Err(CoreError::NotFound);
        }
        let digest = digest.to_ascii_lowercase();
        let mut path_rejected = false;
        for attempt in 0..2 {
            let Some(candidates) = self.asset_owner_candidates(&digest)? else {
                return self.find_asset_owner_by_scan(&digest);
            };
            let mut stale = false;
            for candidate in candidates {
                let record = match self.record(&candidate.work_id) {
                    Ok(record) => record,
                    Err(CoreError::NotFound) => {
                        stale = true;
                        continue;
                    }
                    Err(error) => return Err(error),
                };
                match self.validate_work_folder_path(&record.path) {
                    Ok(()) => {}
                    Err(CoreError::NotFound) => {
                        stale = true;
                        continue;
                    }
                    Err(error) => return Err(error),
                }
                let images = record.path.join("images");
                let metadata = match fs::symlink_metadata(&images) {
                    Ok(metadata) => metadata,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        stale = true;
                        continue;
                    }
                    Err(error) => return Err(CoreError::Io(error)),
                };
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    stale = true;
                    continue;
                }
                let Ok(canonical_images) = fs::canonicalize(&images) else {
                    stale = true;
                    continue;
                };
                if canonical_images.parent() != Some(record.path.as_path())
                    || candidate.path.parent() != Some(canonical_images.as_path())
                {
                    // The Work may have been renamed after the index snapshot.
                    // Rebuild once and try the current owner path.
                    stale = true;
                    continue;
                }
                match fs::symlink_metadata(&candidate.path) {
                    Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
                        stale = true;
                        path_rejected = true;
                    }
                    Ok(metadata) => {
                        if metadata.len() > MAX_ASSET_BYTES as u64 {
                            return Err(CoreError::TooLarge);
                        }
                        let (size, actual_digest) = self.cached_file_hash(&candidate.path)?;
                        if actual_digest != digest {
                            continue;
                        }
                        self.persist_derived_index();
                        return Ok(crate::types::AssetOwner {
                            work_id: candidate.work_id,
                            asset: StoredAsset {
                                digest,
                                content_type: candidate.content_type.into(),
                                size,
                            },
                        });
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        stale = true;
                    }
                    Err(error) => return Err(CoreError::Io(error)),
                }
            }
            if !stale || attempt == 1 {
                return if path_rejected {
                    Err(CoreError::PathRejected)
                } else {
                    Err(CoreError::NotFound)
                };
            }
            self.invalidate_asset_owner_index();
        }
        Err(CoreError::NotFound)
    }

    fn find_asset_owner_by_scan(
        &self,
        digest: &str,
    ) -> Result<crate::types::AssetOwner, CoreError> {
        let mut rejected_candidate = false;
        for summary in self.list_work_folders()? {
            let work_path = PathBuf::from(&summary.path);
            self.validate_work_folder_path(&work_path)?;
            let images = work_path.join("images");
            let images_metadata = match fs::symlink_metadata(&images) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => return Err(CoreError::Io(error)),
            };
            if images_metadata.file_type().is_symlink() || !images_metadata.is_dir() {
                continue;
            }
            let Ok(canonical_images) = fs::canonicalize(&images) else {
                continue;
            };
            if canonical_images.parent() != Some(work_path.as_path()) {
                continue;
            }
            for entry in fs::read_dir(&canonical_images)? {
                let entry = entry?;
                let file_name = entry.file_name();
                let file_name = file_name.to_string_lossy();
                let Some((candidate_digest, extension)) = file_name.rsplit_once('.') else {
                    continue;
                };
                if candidate_digest != digest {
                    continue;
                }
                let Some((_, content_type)) =
                    ASSET_TYPES.iter().find(|(known, _)| *known == extension)
                else {
                    continue;
                };
                let metadata = entry.file_type()?;
                if metadata.is_symlink() || !metadata.is_file() {
                    rejected_candidate = true;
                    continue;
                }
                let path = entry.path();
                let size = entry.metadata()?.len();
                if size > MAX_ASSET_BYTES as u64 {
                    return Err(CoreError::TooLarge);
                }
                let (size, actual_digest) = self.cached_file_hash(&path)?;
                if actual_digest != digest {
                    continue;
                }
                return Ok(crate::types::AssetOwner {
                    work_id: summary.id.clone(),
                    asset: StoredAsset {
                        digest: digest.into(),
                        content_type: (*content_type).into(),
                        size,
                    },
                });
            }
        }
        if rejected_candidate {
            Err(CoreError::PathRejected)
        } else {
            Err(CoreError::NotFound)
        }
    }

    pub fn remove_asset(&self, id: &str, digest: &str) -> Result<bool, CoreError> {
        if !is_sha256(digest) {
            return Err(CoreError::NotFound);
        }
        let lock = self.write_lock(id);
        let _guard = lock.lock().expect("work folder write lock poisoned");
        let record = self.record(id)?;
        self.validate_work_folder_path(&record.path)?;
        let Some(canonical_images) = resolve_images_directory(&record.path, false)? else {
            return Err(CoreError::NotFound);
        };

        for (extension, _) in ASSET_TYPES {
            let path = canonical_images.join(format!("{digest}.{extension}"));
            match fs::symlink_metadata(&path) {
                Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
                    return Err(CoreError::PathRejected);
                }
                Ok(_) => {
                    let bytes = read_regular_file_limited(&path, MAX_ASSET_BYTES as u64)?;
                    if sha256(&bytes) != digest {
                        continue;
                    }
                    move_to_trash(&path)
                        .map_err(|_| CoreError::Io(std::io::Error::other("trash failed")))?;
                    self.derived_index.invalidate_path(&path);
                    self.asset_hash_index
                        .lock()
                        .expect("asset hash index poisoned")
                        .invalidate_path(&path);
                    self.invalidate_asset_owner_index();
                    return Ok(true);
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(CoreError::Io(error)),
            }
        }
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    #[cfg(unix)]
    use std::os::unix::fs::symlink;
    use std::path::Path;
    use std::sync::atomic::Ordering;

    use crate::Library;
    use crate::assets::{check_asset_quota_with_limit, hash_reader_with_limit};
    use crate::io::sha256;
    use crate::test_support::{library, write_work_folder};
    use crate::types::CoreError;

    #[test]
    fn asset_upload_is_content_addressed_and_read_only_lookup_verifies_the_digest() {
        let (temp, library) = library();
        let work_folder_path =
            write_work_folder(temp.path(), "Asset Work", &[("presentation.md", "# Talk")]);
        let id = library.list_work_folders().unwrap()[0].id.clone();
        let png = b"\x89PNG\r\n\x1a\nvalid test bytes";

        let uploaded = library
            .upload_asset(&id, "photo[1].png", "image/png", png, "cover")
            .unwrap();
        assert_eq!(uploaded.content_type, "image/png");
        assert!(uploaded.source.starts_with("![photo\\[1\\]](elef-asset:"));
        assert!(uploaded.source.ends_with(" \"fit:cover\")"));
        assert_eq!(
            fs::read(
                work_folder_path
                    .join("images")
                    .join(format!("{}.png", uploaded.digest))
            )
            .unwrap(),
            png
        );
        assert_eq!(
            library.read_asset(&id, &uploaded.digest).unwrap(),
            (png.to_vec(), "image/png")
        );
    }

    #[test]
    fn asset_hashing_stops_at_the_limit_plus_one_byte() {
        assert!(matches!(
            hash_reader_with_limit(&b"12345"[..], 4),
            Err(CoreError::TooLarge)
        ));
        assert_eq!(
            hash_reader_with_limit(&b"1234"[..], 4).unwrap(),
            crate::io::sha256(b"1234")
        );
    }

    #[test]
    fn existing_relative_image_assets_are_scoped_to_the_work_folder_images_tree() {
        let (temp, library) = library();
        let work_folder_path = write_work_folder(
            temp.path(),
            "Existing assets",
            &[("presentation.md", "# Talk")],
        );
        let id = library.list_work_folders().unwrap()[0].id.clone();
        let png = b"\x89PNG\r\n\x1a\nexisting image";
        fs::create_dir_all(work_folder_path.join("images/nested")).unwrap();
        fs::write(work_folder_path.join("images/nested/diagram.png"), png).unwrap();

        assert_eq!(
            library
                .read_asset_path(&id, Path::new("images/nested/diagram.png"))
                .unwrap(),
            (png.to_vec(), "image/png")
        );
        assert!(matches!(
            library.read_asset_path(&id, Path::new("images/../presentation.md")),
            Err(CoreError::PathRejected)
        ));
    }

    #[test]
    fn asset_list_reports_verified_uploads_and_remove_trashes_them() {
        let (temp, library) = library();
        write_work_folder(temp.path(), "Assets", &[("presentation.md", "# Talk")]);
        let id = library.list_work_folders().unwrap()[0].id.clone();
        assert_eq!(library.list_assets(&id).unwrap(), Vec::new());

        let png = b"\x89PNG\r\n\x1a\nlisted image";
        let uploaded = library
            .upload_asset(&id, "photo.png", "image/png", png, "contain")
            .unwrap();
        let listed = library.list_assets(&id).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].digest, uploaded.digest);
        assert_eq!(listed[0].content_type, "image/png");
        assert_eq!(listed[0].size, png.len() as u64);
        let owner = library.find_asset_owner(&uploaded.digest).unwrap();
        assert_eq!(owner.work_id, id);
        assert_eq!(owner.asset.content_type, "image/png");

        assert!(library.remove_asset(&id, &uploaded.digest).unwrap());
        assert_eq!(library.list_assets(&id).unwrap(), Vec::new());
        assert!(!library.remove_asset(&id, &uploaded.digest).unwrap());
        assert!(matches!(
            library.read_asset(&id, &uploaded.digest),
            Err(CoreError::NotFound)
        ));
        assert!(matches!(
            library.remove_asset(&id, "not-a-digest"),
            Err(CoreError::NotFound)
        ));
    }

    #[test]
    fn scan_fallback_verifies_digest_shaped_asset_filenames() {
        use std::collections::HashMap;

        let (temp, library) = library();
        write_work_folder(
            temp.path(),
            "Unverified owner",
            &[("document.md", "# Notes")],
        );
        let id = library.list_work_folders().unwrap()[0].id.clone();
        let images = library.record(&id).unwrap().path.join("images");
        fs::create_dir(&images).unwrap();
        let digest = "a".repeat(64);
        fs::write(
            images.join(format!("{digest}.png")),
            b"not the claimed digest",
        )
        .unwrap();
        *library.asset_owner_index.lock().unwrap() = Some(crate::library::AssetOwnerIndex {
            by_digest: HashMap::new(),
            disabled: true,
            epoch: library
                .asset_owner_index_epoch
                .load(std::sync::atomic::Ordering::Acquire),
        });

        assert!(matches!(
            library.find_asset_owner(&digest),
            Err(CoreError::NotFound)
        ));
    }

    #[cfg(unix)]
    #[test]
    fn asset_owner_index_reuses_directory_snapshot_and_persists_cold_hashes() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().unwrap();
        let library_root = temp.path().join("portable-library");
        fs::create_dir(&library_root).unwrap();
        let owner_path = write_work_folder(&library_root, "Owner", &[("document.md", "# Owner")]);
        let other_path = write_work_folder(&library_root, "Other", &[("document.md", "# Other")]);
        let bytes = b"\x89PNG\r\n\x1a\nexternal image bytes";
        let digest = sha256(bytes);
        fs::create_dir(owner_path.join("images")).unwrap();
        fs::create_dir(other_path.join("images")).unwrap();
        fs::write(
            owner_path.join("images").join(format!("{digest}.png")),
            bytes,
        )
        .unwrap();
        let cache_file = temp.path().join("derived/library-index.json");
        fs::create_dir_all(cache_file.parent().unwrap()).unwrap();
        let library = Library::open_with_cache(&library_root, Some(cache_file.clone())).unwrap();

        let owner = library.find_asset_owner(&digest).unwrap();
        assert_eq!(owner.asset.size, bytes.len() as u64);
        assert!(fs::read_to_string(&cache_file).unwrap().contains(&digest));

        fs::remove_dir_all(other_path.join("images")).unwrap();
        symlink(temp.path(), other_path.join("images")).unwrap();
        let reused = library.find_asset_owner(&digest).unwrap();
        assert_eq!(reused.work_id, owner.work_id);
    }

    #[test]
    fn watcher_invalidates_negative_asset_owner_cache_without_event_polling() {
        use std::time::{Duration, Instant};

        let (temp, library) = library();
        let owner_path =
            write_work_folder(temp.path(), "External owner", &[("document.md", "# Owner")]);
        fs::create_dir(owner_path.join("images")).unwrap();
        library.enable_watching().unwrap();
        let bytes = b"\x89PNG\r\n\x1a\nadded while no editor is open";
        let digest = sha256(bytes);
        assert!(matches!(
            library.find_asset_owner(&digest),
            Err(CoreError::NotFound)
        ));

        fs::write(
            owner_path.join("images").join(format!("{digest}.png")),
            bytes,
        )
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            match library.find_asset_owner(&digest) {
                Ok(owner) => {
                    assert_eq!(owner.asset.digest, digest);
                    break;
                }
                Err(CoreError::NotFound) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20));
                }
                result => panic!("external asset was not discovered without polling: {result:?}"),
            }
        }
    }

    #[test]
    fn watcher_failure_disables_stale_asset_and_search_snapshots() {
        use std::collections::HashSet;
        use std::sync::Arc;

        let (temp, library) = library();
        let owner_path = write_work_folder(
            temp.path(),
            "Degraded watcher owner",
            &[("document.md", "# Owner")],
        );
        fs::create_dir(owner_path.join("images")).unwrap();
        library.enable_watching().unwrap();

        let bytes = b"\x89PNG\r\n\x1a\nadded after watcher failure";
        let digest = sha256(bytes);
        assert!(matches!(
            library.find_asset_owner(&digest),
            Err(CoreError::NotFound)
        ));

        let summary = library.list_work_folders().unwrap();
        let search_epoch = library.search_watch_epoch.load(Ordering::Acquire);
        library.remember_search_snapshot(Arc::new(summary), HashSet::new(), search_epoch);
        assert!(library.cached_search_snapshot().is_some());

        let asset_epoch = library.asset_owner_index_epoch.load(Ordering::Acquire);
        let search_epoch = library.search_watch_epoch.load(Ordering::Acquire);
        library.mark_watcher_degraded();

        assert!(library.is_watcher_degraded());
        assert_eq!(
            library.asset_owner_index_epoch.load(Ordering::Acquire),
            asset_epoch + 1
        );
        assert_eq!(
            library.search_watch_epoch.load(Ordering::Acquire),
            search_epoch + 1
        );
        assert!(!library.search_watcher_enabled());
        assert!(library.cached_search_snapshot().is_none());
        library.remember_search_snapshot(
            Arc::new(library.list_work_folders().unwrap()),
            HashSet::new(),
            library.search_watch_epoch.load(Ordering::Acquire),
        );
        assert!(library.cached_search_snapshot().is_none());

        fs::write(
            owner_path.join("images").join(format!("{digest}.png")),
            bytes,
        )
        .unwrap();
        let owner = library.find_asset_owner(&digest).unwrap();
        assert_eq!(owner.asset.digest, digest);
    }

    #[test]
    fn missing_first_duplicate_owner_does_not_hide_a_valid_owner() {
        let (temp, library) = library();
        let bytes = b"\x89PNG\r\n\x1a\nshared duplicate asset";
        let digest = sha256(bytes);
        let stale_owner =
            write_work_folder(temp.path(), "A stale owner", &[("document.md", "# A")]);
        let valid_owner =
            write_work_folder(temp.path(), "B valid owner", &[("document.md", "# B")]);
        for owner in [&stale_owner, &valid_owner] {
            fs::create_dir(owner.join("images")).unwrap();
            fs::write(owner.join("images").join(format!("{digest}.png")), bytes).unwrap();
        }

        let expected = library.find_asset_owner(&digest).unwrap();
        let summaries = library.list_work_folders().unwrap();
        assert_eq!(expected.work_id, summaries[0].id);
        let valid_owner_id = summaries[1].id.clone();
        fs::remove_dir_all(&stale_owner).unwrap();

        let resolved = library.find_asset_owner(&digest).unwrap();
        assert_eq!(resolved.work_id, valid_owner_id);
    }

    #[test]
    fn corrupted_cached_asset_digest_is_discarded_and_rehashed_from_disk() {
        let temp = tempfile::tempdir().unwrap();
        let library_root = temp.path().join("portable-library");
        fs::create_dir(&library_root).unwrap();
        let owner_path = write_work_folder(&library_root, "Owner", &[("document.md", "# Owner")]);
        let bytes = b"\x89PNG\r\n\x1a\nasset cache integrity";
        let digest = sha256(bytes);
        fs::create_dir(owner_path.join("images")).unwrap();
        fs::write(
            owner_path.join("images").join(format!("{digest}.png")),
            bytes,
        )
        .unwrap();
        let cache_file = temp.path().join("derived/library-index.json");
        let library = Library::open_with_cache(&library_root, Some(cache_file.clone())).unwrap();
        let id = library.list_work_folders().unwrap()[0].id.clone();
        assert_eq!(library.list_assets(&id).unwrap()[0].digest, digest);
        drop(library);

        let mut cache: serde_json::Value =
            serde_json::from_slice(&fs::read(&cache_file).unwrap()).unwrap();
        let corrupted_digest = (if digest.starts_with('0') { "1" } else { "0" }).repeat(64);
        cache["hashes"][0]["digest"] = serde_json::Value::String(corrupted_digest);
        fs::write(&cache_file, serde_json::to_vec(&cache).unwrap()).unwrap();

        let reopened = Library::open_with_cache(&library_root, Some(cache_file)).unwrap();
        reopened.list_work_folders().unwrap();
        let assets = reopened.list_assets(&id).unwrap();
        assert_eq!(assets.len(), 1);
        assert_eq!(assets[0].digest, digest);
    }

    #[test]
    fn removing_an_asset_invalidates_its_hash_before_same_path_reuse() {
        use std::fs::{File, FileTimes};

        let (temp, library) = library();
        write_work_folder(
            temp.path(),
            "Reused asset path",
            &[("presentation.md", "# Talk")],
        );
        let id = library.list_work_folders().unwrap()[0].id.clone();
        let original = b"\x89PNG\r\n\x1a\noriginal bytes";
        let replacement = b"\x89PNG\r\n\x1a\nmodified bytes";
        assert_eq!(original.len(), replacement.len());
        let uploaded = library
            .upload_asset(&id, "image.png", "image/png", original, "contain")
            .unwrap();
        assert_eq!(library.list_assets(&id).unwrap().len(), 1);
        let asset_path = library
            .record(&id)
            .unwrap()
            .path
            .join("images")
            .join(format!("{}.png", uploaded.digest));
        let previous_modified = fs::metadata(&asset_path).unwrap().modified().unwrap();

        assert!(library.remove_asset(&id, &uploaded.digest).unwrap());
        fs::write(&asset_path, replacement).unwrap();
        File::open(&asset_path)
            .unwrap()
            .set_times(FileTimes::new().set_modified(previous_modified))
            .unwrap();

        assert!(library.list_assets(&id).unwrap().is_empty());
    }

    #[test]
    fn asset_owner_skips_a_corrupt_duplicate_when_a_valid_copy_exists() {
        let (_temp, library) = library();
        let first = library
            .create_work_folder("First copy", "document")
            .unwrap();
        let second = library
            .create_work_folder("Second copy", "document")
            .unwrap();
        let bytes = b"\x89PNG\r\n\x1a\nidentical image payload";
        let uploaded = library
            .upload_asset(&first.id, "diagram.png", "image/png", bytes, "contain")
            .unwrap();
        library
            .upload_asset(&second.id, "diagram.png", "image/png", bytes, "contain")
            .unwrap();
        let original_owner = library.find_asset_owner(&uploaded.digest).unwrap();
        let record = library.record(&original_owner.work_id).unwrap();
        let asset_path = record
            .path
            .join("images")
            .join(format!("{}.png", uploaded.digest));
        fs::remove_file(&asset_path).unwrap();
        fs::create_dir(&asset_path).unwrap();

        let resolved_owner = library.find_asset_owner(&uploaded.digest).unwrap();

        assert_ne!(resolved_owner.work_id, original_owner.work_id);
        assert_eq!(
            resolved_owner.work_id,
            if original_owner.work_id == first.id {
                second.id
            } else {
                first.id
            }
        );
    }

    #[cfg(unix)]
    #[test]
    fn owner_discovery_skips_uppercase_digest_names_and_invalid_media_directories() {
        let (_temp, library) = library();
        let uppercase = library
            .create_work_folder("A uppercase copy", "document")
            .unwrap();
        let valid = library
            .create_work_folder("Z lowercase copy", "document")
            .unwrap();
        let invalid = library
            .create_work_folder("M invalid images", "document")
            .unwrap();
        let invalid_candidate = library
            .create_work_folder("B invalid candidate", "document")
            .unwrap();
        let bytes = b"\x89PNG\r\n\x1a\nowner discovery";
        let uploaded = library
            .upload_asset(&valid.id, "diagram.png", "image/png", bytes, "contain")
            .unwrap();

        let uppercase_images = library.record(&uppercase.id).unwrap().path.join("images");
        fs::create_dir_all(&uppercase_images).unwrap();
        fs::write(
            uppercase_images.join(format!("{}.png", uploaded.digest.to_ascii_uppercase())),
            bytes,
        )
        .unwrap();
        let invalid_images = library.record(&invalid.id).unwrap().path.join("images");
        if invalid_images.exists() {
            fs::remove_dir_all(&invalid_images).unwrap();
        }
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), &invalid_images).unwrap();
        let invalid_candidate_path = library
            .record(&invalid_candidate.id)
            .unwrap()
            .path
            .join("images")
            .join(format!("{}.png", uploaded.digest));
        fs::create_dir_all(&invalid_candidate_path).unwrap();

        let owner = library.find_asset_owner(&uploaded.digest).unwrap();
        let scanned_owner = library.find_asset_owner_by_scan(&uploaded.digest).unwrap();

        assert_eq!(owner.work_id, valid.id);
        assert_eq!(scanned_owner.work_id, valid.id);
        assert!(library.list_assets(&uppercase.id).unwrap().is_empty());
    }

    #[test]
    fn asset_hash_index_is_persisted_outside_work_data_and_invalidates_changed_bytes() {
        let temp = tempfile::tempdir().unwrap();
        let library_root = temp.path().join("portable-library");
        fs::create_dir(&library_root).unwrap();
        let cache_path = temp.path().join("app-cache/library-index.json");
        let library = Library::open_with_cache(&library_root, Some(cache_path.clone())).unwrap();
        let work = library
            .create_work_folder("Cached assets", "presentation")
            .unwrap();
        let png = b"\x89PNG\r\n\x1a\nverified bytes";
        let uploaded = library
            .upload_asset(&work.id, "photo.png", "image/png", png, "contain")
            .unwrap();
        assert_eq!(library.list_assets(&work.id).unwrap().len(), 1);
        assert!(cache_path.is_file());
        assert!(!library_root.join(".elef-index").exists());

        let path = library_root
            .join("Cached assets/images")
            .join(format!("{}.png", uploaded.digest));
        fs::write(&path, b"\x89PNG\r\n\x1a\ntampered bytes").unwrap();
        assert!(library.list_assets(&work.id).unwrap().is_empty());
    }

    #[test]
    fn repeated_asset_listing_does_not_rehash_more_than_fifty_thousand_files() {
        const ASSET_COUNT: usize = 50_001;
        let temp = tempfile::tempdir().unwrap();
        let library_root = temp.path().join("portable-library");
        fs::create_dir(&library_root).unwrap();
        let work_path = write_work_folder(
            &library_root,
            "Large external media folder",
            &[("presentation.md", "# Media")],
        );
        let images = work_path.join("images");
        fs::create_dir(&images).unwrap();
        for index in 0..ASSET_COUNT {
            fs::write(images.join(format!("{index:064x}.png")), b"x").unwrap();
        }

        let cache_file = temp.path().join("app-cache/library-index.json");
        let library = Library::open_with_cache(&library_root, Some(cache_file)).unwrap();
        let work_id = library.list_work_folders().unwrap()[0].id.clone();
        assert!(library.list_assets(&work_id).unwrap().is_empty());
        assert_eq!(
            library.asset_hash_read_count.load(Ordering::Relaxed) as usize,
            ASSET_COUNT
        );

        assert!(library.list_assets(&work_id).unwrap().is_empty());
        assert_eq!(
            library.asset_hash_read_count.load(Ordering::Relaxed) as usize,
            ASSET_COUNT,
            "a repeated stable traversal should reuse the durable derived hashes"
        );
    }

    #[test]
    fn ranged_asset_reads_verify_the_digest_and_return_only_requested_bytes() {
        let (temp, library) = library();
        write_work_folder(
            temp.path(),
            "Ranged asset",
            &[("presentation.md", "# Talk")],
        );
        let id = library.list_work_folders().unwrap()[0].id.clone();
        let bytes = b"\x89PNG\r\n\x1a\nrangeable image bytes";
        let uploaded = library
            .upload_asset(&id, "range.png", "image/png", bytes, "contain")
            .unwrap();

        let (range, content_type, total_size) = library
            .read_asset_range(&id, &uploaded.digest, 4, 9)
            .unwrap();
        assert_eq!(range, bytes[4..10]);
        assert_eq!(content_type, "image/png");
        assert_eq!(total_size, bytes.len() as u64);
        assert!(matches!(
            library.read_asset_range(&id, &uploaded.digest, 0, bytes.len() as u64),
            Err(CoreError::InvalidInput)
        ));
    }

    #[test]
    fn ranged_relative_asset_reads_only_the_requested_bytes() {
        let (temp, library) = library();
        let work_folder_path = write_work_folder(
            temp.path(),
            "Ranged relative asset",
            &[("presentation.md", "# Talk")],
        );
        let id = library.list_work_folders().unwrap()[0].id.clone();
        let bytes = b"\x89PNG\r\n\x1a\nrelative media bytes";
        fs::create_dir_all(work_folder_path.join("images")).unwrap();
        fs::write(work_folder_path.join("images/media.png"), bytes).unwrap();

        let (size, content_type) = library
            .asset_path_metadata(&id, Path::new("images/media.png"))
            .unwrap();
        let (range, range_type, range_size) = library
            .read_asset_path_range(&id, Path::new("images/media.png"), 8, 15)
            .unwrap();

        assert_eq!(size, bytes.len() as u64);
        assert_eq!(content_type, "image/png");
        assert_eq!(range, b"relative");
        assert_eq!(range_type, content_type);
        assert_eq!(range_size, size);
        assert!(matches!(
            library.read_asset_path_range(&id, Path::new("images/media.png"), 8, size),
            Err(CoreError::InvalidInput)
        ));
    }

    #[test]
    fn asset_upload_rejects_mismatched_media_types_and_document_video() {
        let (temp, library) = library();
        let raster_path =
            write_work_folder(temp.path(), "Raster", &[("presentation.md", "# Talk")]);
        let document_path =
            write_work_folder(temp.path(), "Document", &[("document.md", "# Notes")]);
        let raster_id = library.list_work_folders().unwrap()[1].id.clone();
        let document_id = library
            .work_folder_summary(&library.list_work_folders().unwrap()[0].id)
            .unwrap()
            .id;
        let png = b"\x89PNG\r\n\x1a\nvalid test bytes";
        assert!(matches!(
            library.upload_asset(&raster_id, "photo.png", "image/jpeg", png, "contain"),
            Err(CoreError::InvalidInput)
        ));

        let mp4 = b"\0\0\0\x18ftypisom0000test";
        assert!(matches!(
            library.upload_asset(&document_id, "clip.mp4", "video/mp4", mp4, "contain"),
            Err(CoreError::InvalidInput)
        ));
        assert!(!raster_path.join("images").exists());
        assert!(!document_path.join("images").exists());
    }

    #[test]
    fn asset_quota_counts_existing_files_and_fails_closed_on_symlinks() {
        let (temp, _library) = library();
        let images = temp.path().join("images");
        fs::create_dir(&images).unwrap();
        fs::write(images.join("existing.png"), b"1234").unwrap();
        fs::create_dir(images.join("nested")).unwrap();
        fs::write(images.join("nested").join("other.png"), b"12").unwrap();

        assert!(check_asset_quota_with_limit(&images, 1, 7, 4).is_ok());
        assert!(matches!(
            check_asset_quota_with_limit(&images, 2, 7, 4),
            Err(CoreError::TooLarge)
        ));
        assert!(matches!(
            check_asset_quota_with_limit(&images, 0, 20, 2),
            Err(CoreError::TooLarge)
        ));

        #[cfg(unix)]
        {
            symlink(temp.path().join("outside"), images.join("escape")).unwrap();
            assert!(matches!(
                check_asset_quota_with_limit(&images, 0, 20, 10),
                Err(CoreError::PathRejected)
            ));
        }
    }
}
