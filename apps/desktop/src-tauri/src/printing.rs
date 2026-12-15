#[cfg(any(target_os = "macos", test))]
use std::fs::{self, File};
#[cfg(any(target_os = "macos", test))]
use std::io::Read;
use std::path::Path;
#[cfg(any(target_os = "macos", test))]
use std::path::PathBuf;

#[cfg(any(target_os = "macos", test))]
use local_store::CoreError;
use local_store::diagnostics::EventCode;
use tauri::Manager;
#[cfg(target_os = "macos")]
use tauri_plugin_dialog::DialogExt;

use crate::diagnostics::record_bool_command_result;
use crate::error::CommandError;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PrintWorkKind {
    Document,
    Presentation,
}

impl PrintWorkKind {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.map(str::trim) {
            Some("document") => Self::Document,
            _ => Self::Presentation,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PrintMode {
    Pdf,
    Dialog,
}

impl PrintMode {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.map(str::trim) {
            Some("dialog") => Self::Dialog,
            _ => Self::Pdf,
        }
    }
}

// Opens the platform print dialog or exports a PDF directly for the main
// webview contents. JavaScript window.print() never reaches the platform
// print pipeline from the Tauri webviews on macOS and Linux, so desktop
// Print / Save PDF routes through this command instead.
#[tauri::command]
pub(crate) async fn print_work(
    window: tauri::WebviewWindow,
    kind: Option<String>,
    mode: Option<String>,
    filename: Option<String>,
) -> Result<bool, CommandError> {
    let parsed_kind = PrintWorkKind::parse(kind.as_deref());
    let parsed_mode = PrintMode::parse(mode.as_deref());
    let result = print_work_inner(&window, parsed_kind, parsed_mode, filename.as_deref()).await;
    record_bool_command_result(window.app_handle(), EventCode::Export, &result);
    result
}

async fn print_work_inner(
    window: &tauri::WebviewWindow,
    kind: PrintWorkKind,
    mode: PrintMode,
    filename: Option<&str>,
) -> Result<bool, CommandError> {
    if window.label() != "main" {
        return Err(CommandError::new(
            "unsupported",
            "Printing is available from the main window.",
            false,
        ));
    }
    deliver_print(window, kind, mode, filename).await
}

#[cfg(target_os = "macos")]
async fn deliver_print(
    window: &tauri::WebviewWindow,
    kind: PrintWorkKind,
    mode: PrintMode,
    filename: Option<&str>,
) -> Result<bool, CommandError> {
    match mode {
        PrintMode::Dialog => {
            #[cfg(feature = "webdriver")]
            {
                let _ = (window, kind);
                Ok(true)
            }
            #[cfg(not(feature = "webdriver"))]
            {
                crate::printing_macos::open_print_dialog(window, kind)?;
                Ok(true)
            }
        }
        PrintMode::Pdf => {
            #[cfg(feature = "webdriver")]
            if let Some(destination) = std::env::var_os("ELEF_E2E_PDF_EXPORT_PATH") {
                return export_pdf_to_path(window, kind, PathBuf::from(destination)).await;
            } else {
                let _ = filename;
                return Ok(true);
            }
            #[cfg(not(feature = "webdriver"))]
            {
                let suggested = suggested_pdf_filename(filename, kind);
                let app = window.app_handle().clone();
                let selection = tauri::async_runtime::spawn_blocking(move || {
                    app.dialog()
                        .file()
                        .set_title("Save PDF")
                        .set_file_name(suggested)
                        .add_filter("PDF", &["pdf"])
                        .blocking_save_file()
                })
                .await
                .map_err(|_| {
                    CommandError::new("print_failed", "The save dialog could not be opened.", true)
                })?;

                let Some(selection) = selection else {
                    return Ok(false);
                };
                let destination = selection.into_path().map_err(|_| {
                    CommandError::new("invalid_input", "Choose a local file.", false)
                })?;
                export_pdf_to_path(window, kind, destination).await
            }
        }
    }
}

#[cfg(target_os = "macos")]
async fn export_pdf_to_path(
    window: &tauri::WebviewWindow,
    kind: PrintWorkKind,
    destination: PathBuf,
) -> Result<bool, CommandError> {
    let (parent, final_dest) = prepare_pdf_destination(destination)?;
    let temp = tempfile::Builder::new()
        .prefix(".elef-pdf-export-")
        .suffix(".pdf")
        .tempfile_in(&parent)
        .map_err(CoreError::Io)?;
    let temp_path = temp.into_temp_path();
    let export_result =
        crate::printing_macos::export_webview_pdf(window, kind, temp_path.as_ref()).await;
    if let Err(err) = export_result {
        let _ = temp_path.close();
        return Err(err);
    }
    verify_and_persist_pdf(temp_path.as_ref(), &parent, &final_dest)?;
    // `temp_path` was moved/renamed by `persist`, prevent drop cleanup from failing noisily.
    let _ = temp_path.keep();
    Ok(true)
}

#[cfg(not(target_os = "macos"))]
async fn deliver_print(
    window: &tauri::WebviewWindow,
    _kind: PrintWorkKind,
    _mode: PrintMode,
    _filename: Option<&str>,
) -> Result<bool, CommandError> {
    open_platform_print_dialog(window)
}

#[cfg(all(not(target_os = "macos"), feature = "webdriver"))]
fn open_platform_print_dialog(_window: &tauri::WebviewWindow) -> Result<bool, CommandError> {
    Ok(true)
}

#[cfg(all(not(target_os = "macos"), not(feature = "webdriver")))]
fn open_platform_print_dialog(window: &tauri::WebviewWindow) -> Result<bool, CommandError> {
    window.print().map_err(|_| {
        CommandError::new(
            "print_failed",
            "The print dialog could not be opened.",
            true,
        )
    })?;
    Ok(true)
}

pub fn suggested_pdf_filename(filename: Option<&str>, kind: PrintWorkKind) -> String {
    let default_name = match kind {
        PrintWorkKind::Document => "document.pdf",
        PrintWorkKind::Presentation => "presentation.pdf",
    };
    let base = filename
        .and_then(|value| Path::new(value).file_name())
        .and_then(|name| name.to_str())
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or(default_name);
    if base.to_lowercase().ends_with(".pdf") {
        base.to_owned()
    } else {
        format!("{base}.pdf")
    }
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn prepare_pdf_destination(
    mut destination: PathBuf,
) -> Result<(PathBuf, PathBuf), CommandError> {
    match destination.extension().and_then(|value| value.to_str()) {
        None => {
            destination.set_extension("pdf");
        }
        Some(extension) if extension.eq_ignore_ascii_case("pdf") => {}
        Some(_) => {
            return Err(CommandError::new(
                "invalid_input",
                "The exported PDF must use the .pdf extension.",
                false,
            ));
        }
    }
    let parent = destination.parent().ok_or_else(|| {
        CommandError::new("path_rejected", "Choose a valid export folder.", false)
    })?;
    let parent = fs::canonicalize(parent)
        .map_err(|_| CommandError::new("path_rejected", "Choose a valid export folder.", false))?;
    let file_name = destination.file_name().ok_or_else(|| {
        CommandError::new("path_rejected", "Choose a valid export file name.", false)
    })?;
    let final_dest = parent.join(file_name);
    if let Ok(metadata) = fs::symlink_metadata(&final_dest)
        && (metadata.file_type().is_symlink() || !metadata.is_file())
    {
        return Err(CommandError::new(
            "path_rejected",
            "The selected export destination is not a regular file.",
            false,
        ));
    }
    Ok((parent, final_dest))
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn verify_and_persist_pdf(
    temp_path: &Path,
    parent: &Path,
    destination: &Path,
) -> Result<(), CommandError> {
    let mut file = File::open(temp_path).map_err(CoreError::Io)?;
    let mut header = [0u8; 5];
    let n = file.read(&mut header).map_err(CoreError::Io)?;
    if n < 5 || &header != b"%PDF-" {
        let _ = fs::remove_file(temp_path);
        return Err(CommandError::new(
            "print_failed",
            "The generated PDF file was empty or invalid.",
            true,
        ));
    }
    file.sync_all().map_err(CoreError::Io)?;
    drop(file);
    fs::rename(temp_path, destination).map_err(CoreError::Io)?;
    File::open(parent)
        .and_then(|directory| directory.sync_all())
        .map_err(CoreError::Io)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_kind_and_mode_safely() {
        assert_eq!(
            PrintWorkKind::parse(Some("document")),
            PrintWorkKind::Document
        );
        assert_eq!(
            PrintWorkKind::parse(Some("presentation")),
            PrintWorkKind::Presentation
        );
        assert_eq!(PrintWorkKind::parse(None), PrintWorkKind::Presentation);

        assert_eq!(PrintMode::parse(Some("pdf")), PrintMode::Pdf);
        assert_eq!(PrintMode::parse(Some("dialog")), PrintMode::Dialog);
        assert_eq!(PrintMode::parse(None), PrintMode::Pdf);
    }

    #[test]
    fn suggested_pdf_names_stay_bare_pdf_files() {
        assert_eq!(
            suggested_pdf_filename(Some("Essay.pdf"), PrintWorkKind::Document),
            "Essay.pdf"
        );
        assert_eq!(
            suggested_pdf_filename(Some("Essay"), PrintWorkKind::Document),
            "Essay.pdf"
        );
        assert_eq!(
            suggested_pdf_filename(Some("../shared/Deck.PDF"), PrintWorkKind::Presentation),
            "Deck.PDF"
        );
        assert_eq!(
            suggested_pdf_filename(None, PrintWorkKind::Document),
            "document.pdf"
        );
        assert_eq!(
            suggested_pdf_filename(Some("  "), PrintWorkKind::Presentation),
            "presentation.pdf"
        );
    }

    #[test]
    fn pdf_destination_normalizes_extension_and_persists_valid_pdf() {
        let temp = tempfile::TempDir::new().unwrap();
        let (parent, final_dest) = prepare_pdf_destination(temp.path().join("Deck")).unwrap();
        assert_eq!(
            final_dest,
            fs::canonicalize(temp.path()).unwrap().join("Deck.pdf")
        );

        let tmp_pdf = temp.path().join("tmp.pdf");
        fs::write(&tmp_pdf, b"%PDF-1.4\n%%EOF\n").unwrap();
        verify_and_persist_pdf(&tmp_pdf, &parent, &final_dest).unwrap();
        assert!(fs::read(&final_dest).unwrap().starts_with(b"%PDF-"));

        let bad_ext = prepare_pdf_destination(temp.path().join("Deck.txt")).unwrap_err();
        assert_eq!(bad_ext.code, "invalid_input");
    }

    #[test]
    fn invalid_pdf_bytes_are_rejected_and_cleaned_up() {
        let temp = tempfile::TempDir::new().unwrap();
        let (parent, final_dest) = prepare_pdf_destination(temp.path().join("Out.pdf")).unwrap();
        let tmp_pdf = temp.path().join("bad.pdf");
        fs::write(&tmp_pdf, b"not-a-pdf").unwrap();

        let err = verify_and_persist_pdf(&tmp_pdf, &parent, &final_dest).unwrap_err();
        assert_eq!(err.code, "print_failed");
        assert!(!tmp_pdf.exists());
        assert!(!final_dest.exists());
    }
}
