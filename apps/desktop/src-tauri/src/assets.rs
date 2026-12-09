use std::path::PathBuf;

use base64::Engine as _;
use local_store::{AssetOwner, CoreError, MAX_ASSET_BYTES, StoredAsset, UploadedAsset};
use tauri::http::{Request as ProtocolRequest, Response as ProtocolResponse, StatusCode, header};
use tauri::ipc::{InvokeBody, Request as IpcRequest};
use tauri::{AppHandle, Manager, State};

use crate::error::CommandError;
use crate::state::DesktopState;

pub(crate) fn asset_protocol_response(
    app: &AppHandle,
    request: &ProtocolRequest<Vec<u8>>,
) -> ProtocolResponse<Vec<u8>> {
    let not_found = || {
        ProtocolResponse::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Vec::new())
            .expect("static asset response is valid")
    };
    if request.method() != tauri::http::Method::GET {
        return ProtocolResponse::builder()
            .status(StatusCode::METHOD_NOT_ALLOWED)
            .header(header::ALLOW, "GET")
            .body(Vec::new())
            .expect("static asset response is valid");
    }
    let Some(asset_path) = parse_asset_protocol_path(request.uri().path()) else {
        return not_found();
    };
    let state = app.state::<DesktopState>();
    let Ok(library) = state.current_library() else {
        return not_found();
    };
    let immutable = matches!(&asset_path.source, AssetProtocolSource::Digest(_));
    let range = request
        .headers()
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok());
    let (bytes, content_type, status, content_range) = match (&asset_path.source, range) {
        (AssetProtocolSource::Digest(digest), Some(range)) => {
            let Ok(asset) = library.asset_metadata(&asset_path.id, digest) else {
                return not_found();
            };
            let Some((start, end)) = parse_byte_range(range, asset.size) else {
                return range_not_satisfiable(asset.size);
            };
            let Ok((bytes, content_type, total_size)) =
                library.read_asset_range(&asset_path.id, digest, start, end)
            else {
                return not_found();
            };
            (
                bytes,
                content_type,
                StatusCode::PARTIAL_CONTENT,
                Some(format!("bytes {start}-{end}/{total_size}")),
            )
        }
        (AssetProtocolSource::RelativePath(path), Some(range)) => {
            let Ok((total_size, _content_type)) = library.asset_path_metadata(&asset_path.id, path)
            else {
                return not_found();
            };
            let Some((start, end)) = parse_byte_range(range, total_size) else {
                return range_not_satisfiable(total_size);
            };
            let Ok((bytes, content_type, total_size)) =
                library.read_asset_path_range(&asset_path.id, path, start, end)
            else {
                return not_found();
            };
            (
                bytes,
                content_type,
                StatusCode::PARTIAL_CONTENT,
                Some(format!("bytes {start}-{end}/{total_size}")),
            )
        }
        (AssetProtocolSource::Digest(digest), None) => {
            let Ok((bytes, content_type)) = library.read_asset(&asset_path.id, digest) else {
                return not_found();
            };
            (bytes, content_type, StatusCode::OK, None)
        }
        (AssetProtocolSource::RelativePath(path), None) => {
            let Ok((bytes, content_type)) = library.read_asset_path(&asset_path.id, path) else {
                return not_found();
            };
            (bytes, content_type, StatusCode::OK, None)
        }
    };
    let mut builder = ProtocolResponse::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_LENGTH, bytes.len().to_string())
        .header(header::ACCEPT_RANGES, "bytes")
        .header(
            header::CACHE_CONTROL,
            if immutable {
                "private, max-age=31536000, immutable"
            } else {
                "no-cache"
            },
        )
        .header("x-content-type-options", "nosniff");
    if let Some(content_range) = content_range {
        builder = builder.header(header::CONTENT_RANGE, content_range);
    }
    builder.body(bytes).expect("static asset response is valid")
}

fn range_not_satisfiable(total_size: u64) -> ProtocolResponse<Vec<u8>> {
    ProtocolResponse::builder()
        .status(StatusCode::RANGE_NOT_SATISFIABLE)
        .header(header::CONTENT_RANGE, format!("bytes */{total_size}"))
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, "0")
        .body(Vec::new())
        .expect("static range response is valid")
}

fn parse_byte_range(value: &str, total_size: u64) -> Option<(u64, u64)> {
    if total_size == 0 {
        return None;
    }
    let (unit, range) = value.trim().split_once('=')?;
    if !unit.eq_ignore_ascii_case("bytes") || range.contains(',') {
        return None;
    }
    let (start, end) = range.split_once('-')?;
    if start.is_empty() {
        let suffix = end.parse::<u64>().ok()?;
        if suffix == 0 {
            return None;
        }
        return Some((total_size.saturating_sub(suffix), total_size - 1));
    }
    let start = start.parse::<u64>().ok()?;
    if start >= total_size {
        return None;
    }
    let end = if end.is_empty() {
        total_size - 1
    } else {
        end.parse::<u64>().ok()?.min(total_size - 1)
    };
    (end >= start).then_some((start, end))
}

#[derive(Debug, PartialEq, Eq)]
struct AssetProtocolPath {
    id: String,
    source: AssetProtocolSource,
}

#[derive(Debug, PartialEq, Eq)]
enum AssetProtocolSource {
    Digest(String),
    RelativePath(PathBuf),
}

fn parse_asset_protocol_path(path: &str) -> Option<AssetProtocolPath> {
    let mut parts = path.strip_prefix('/')?.split('/');
    let id = decode_asset_path_component(parts.next()?)?;
    if id.is_empty() || matches!(id.as_str(), "." | "..") {
        return None;
    }
    let second = parts.next()?;
    if second == "path" {
        let mut relative_path = PathBuf::new();
        let mut count = 0usize;
        for raw_component in parts {
            let component = decode_asset_path_component(raw_component)?;
            if component.is_empty() || matches!(component.as_str(), "." | "..") {
                return None;
            }
            relative_path.push(component);
            count += 1;
        }
        return (count > 1 && relative_path.components().next()?.as_os_str() == "images")
            .then_some(AssetProtocolPath {
                id,
                source: AssetProtocolSource::RelativePath(relative_path),
            });
    }

    if parts.next().is_some()
        || second.len() != 64
        || !second.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return None;
    }
    Some(AssetProtocolPath {
        id,
        source: AssetProtocolSource::Digest(second.to_ascii_lowercase()),
    })
}

fn decode_asset_path_component(component: &str) -> Option<String> {
    let input = component.as_bytes();
    let mut decoded = Vec::with_capacity(input.len());
    let mut index = 0;
    while index < input.len() {
        if input[index] == b'%' {
            let high = *input.get(index + 1)?;
            let low = *input.get(index + 2)?;
            decoded.push((hex_nibble(high)? << 4) | hex_nibble(low)?);
            index += 3;
        } else {
            decoded.push(input[index]);
            index += 1;
        }
    }
    if decoded
        .iter()
        .any(|byte| *byte == b'/' || *byte == b'\\' || byte.is_ascii_control())
    {
        return None;
    }
    String::from_utf8(decoded).ok()
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn decode_utf8_percent(component: &str) -> Option<String> {
    let input = component.as_bytes();
    let mut decoded = Vec::with_capacity(input.len());
    let mut index = 0;
    while index < input.len() {
        if input[index] == b'%' {
            let high = *input.get(index + 1)?;
            let low = *input.get(index + 2)?;
            decoded.push((hex_nibble(high)? << 4) | hex_nibble(low)?);
            index += 3;
        } else {
            decoded.push(input[index]);
            index += 1;
        }
    }
    if decoded.iter().any(u8::is_ascii_control) {
        return None;
    }
    String::from_utf8(decoded).ok()
}

fn decode_header_filename(raw: &str) -> String {
    decode_utf8_percent(raw).unwrap_or_else(|| raw.to_owned())
}

#[tauri::command]
pub(crate) async fn upload_asset(
    request: IpcRequest<'_>,
    state: State<'_, DesktopState>,
) -> Result<UploadedAsset, CommandError> {
    let header_value = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
    };
    let id = header_value("x-elef-work-id").ok_or_else(|| {
        CommandError::new("invalid_input", "Choose a Work before adding media.", false)
    })?;
    let library_generation = header_value("x-elef-library-generation")
        .and_then(|value| value.parse::<u64>().ok())
        .ok_or_else(|| {
            CommandError::new(
                "invalid_input",
                "Reopen this Work before adding media.",
                false,
            )
        })?;
    let filename = header_value("x-elef-filename")
        .map(decode_header_filename)
        .unwrap_or_else(|| "image".to_owned());
    let media_type = header_value("x-elef-declared-media-type").unwrap_or("");
    let fit = header_value("x-elef-fit").unwrap_or("contain");
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err(CommandError::new(
            "invalid_input",
            "The media upload did not contain a binary file.",
            false,
        ));
    };
    if bytes.is_empty() {
        return Err(CommandError::new(
            "invalid_input",
            "The media upload did not contain a binary file.",
            false,
        ));
    }
    if bytes.len() > MAX_ASSET_BYTES {
        return Err(CommandError::from(CoreError::TooLarge));
    }
    let library = state.library_for_generation(library_generation)?;
    let id = id.to_owned();
    let filename = filename.to_owned();
    let media_type = media_type.to_owned();
    let fit = fit.to_owned();
    let bytes = bytes.to_vec();
    crate::error::run_blocking(move || {
        Ok(library.upload_asset(&id, &filename, &media_type, &bytes, &fit)?)
    })
    .await
}

#[tauri::command]
pub(crate) async fn list_media(
    state: State<'_, DesktopState>,
    id: String,
) -> Result<Vec<StoredAsset>, CommandError> {
    let library = state.current_library()?;
    crate::error::run_blocking(move || Ok(library.list_assets(&id)?)).await
}

#[tauri::command]
pub(crate) async fn find_asset_owner(
    state: State<'_, DesktopState>,
    digest: String,
) -> Result<AssetOwner, CommandError> {
    let library = state.current_library()?;
    crate::error::run_blocking(move || Ok(library.find_asset_owner(&digest)?)).await
}

#[tauri::command]
pub(crate) async fn remove_media(
    state: State<'_, DesktopState>,
    id: String,
    digest: String,
) -> Result<bool, CommandError> {
    let library = state.current_library()?;
    crate::error::run_blocking(move || Ok(library.remove_asset(&id, &digest)?)).await
}

// Reads one content-addressed asset as a data URI for PPTX export. The
// shared engine embeds media at prepareMedia time, but the webview cannot
// fetch elefasset:// bytes itself: the desktop CSP restricts connect-src to
// IPC. The desktop prepareMedia seam resolves local media through this
// command instead of webview fetch, reusing the protocol's verified read
// path (digest-verified, symlink-rejecting). A missing asset reports the
// same message the server raises for an unresolvable Elef reference.
#[tauri::command]
pub(crate) async fn read_pptx_asset(
    state: State<'_, DesktopState>,
    id: String,
    digest: String,
) -> Result<String, CommandError> {
    let library = state.current_library()?;
    crate::error::run_blocking(move || read_pptx_asset_inner(&library, &id, &digest)).await
}

fn read_pptx_asset_inner(
    library: &local_store::Library,
    id: &str,
    digest: &str,
) -> Result<String, CommandError> {
    let (bytes, content_type) = library
        .read_asset(id, digest)
        .map_err(|error| match error {
            local_store::CoreError::NotFound => CommandError::new(
                "invalid_input",
                "A referenced Elef image or video is unavailable for PPTX export.",
                false,
            ),
            other => CommandError::from(other),
        })?;
    Ok(format!(
        "data:{content_type};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(&bytes)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pptx_asset_reads_return_verified_bytes_as_data_uris() {
        let temp = tempfile::TempDir::new().unwrap();
        let root = temp.path().join("library");
        std::fs::create_dir(&root).unwrap();
        let state = DesktopState::default();
        state.use_library(root).unwrap();
        let library = state.current_library().unwrap();
        let work = library
            .create_work_folder("Export", "presentation")
            .unwrap();
        let png = b"\x89PNG\r\n\x1a\npptx export bytes";
        let uploaded = library
            .upload_asset(&work.id, "photo.png", "image/png", png, "contain")
            .unwrap();

        let data_uri = read_pptx_asset_inner(&library, &work.id, &uploaded.digest).unwrap();
        let encoded = data_uri
            .strip_prefix("data:image/png;base64,")
            .expect("pptx asset reads return typed data URIs");
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .unwrap()
                .as_slice(),
            &png[..]
        );

        let missing = "b".repeat(64);
        let error = read_pptx_asset_inner(&library, &work.id, &missing).unwrap_err();
        assert_eq!(error.code, "invalid_input");
        let value = serde_json::to_value(error).unwrap();
        assert_eq!(
            value["message"],
            "A referenced Elef image or video is unavailable for PPTX export."
        );
    }

    #[test]
    fn asset_protocol_accepts_digest_and_scoped_relative_asset_paths() {
        let digest = "a".repeat(64);
        assert_eq!(
            parse_asset_protocol_path(&format!("/work-id/{digest}")),
            Some(AssetProtocolPath {
                id: "work-id".into(),
                source: AssetProtocolSource::Digest(digest.clone())
            })
        );
        assert_eq!(
            parse_asset_protocol_path(&format!("/work-id/{digest}/extra")),
            None
        );
        assert_eq!(parse_asset_protocol_path("/work-id/%2e%2e"), None);
        assert_eq!(parse_asset_protocol_path("//digest"), None);
        assert_eq!(
            parse_asset_protocol_path("/work-id/path/images/%2e%2e/file.png"),
            None
        );
        assert_eq!(
            parse_asset_protocol_path("/work-id/path/images/%2Fetc/passwd"),
            None
        );
        assert_eq!(
            parse_asset_protocol_path("/path%3Aabc/path/images/nested/diagram%20one.png"),
            Some(AssetProtocolPath {
                id: "path:abc".into(),
                source: AssetProtocolSource::RelativePath(PathBuf::from(
                    "images/nested/diagram one.png"
                ))
            })
        );
    }

    #[test]
    fn byte_ranges_support_closed_open_and_suffix_ranges_and_reject_invalid_ranges() {
        assert_eq!(parse_byte_range("bytes=0-9", 20), Some((0, 9)));
        assert_eq!(parse_byte_range("bytes=10-", 20), Some((10, 19)));
        assert_eq!(parse_byte_range("bytes=-5", 20), Some((15, 19)));
        assert_eq!(parse_byte_range("bytes=18-40", 20), Some((18, 19)));
        assert_eq!(parse_byte_range("bytes=20-", 20), None);
        assert_eq!(parse_byte_range("bytes=4-2", 20), None);
        assert_eq!(parse_byte_range("bytes=-0", 20), None);
        assert_eq!(parse_byte_range("bytes=0-2,4-6", 20), None);
        assert_eq!(parse_byte_range("items=0-1", 20), None);
    }
}
