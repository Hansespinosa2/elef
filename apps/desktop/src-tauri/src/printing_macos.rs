use std::cell::Cell;
use std::ffi::c_void;
use std::path::Path;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;

use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{AnyThread, DefinedClass, MainThreadMarker, Message, define_class, msg_send, sel};
use objc2_app_kit::{
    NSPaperOrientation, NSPrintInfo, NSPrintJobDisposition, NSPrintJobSavingURL, NSPrintOperation,
    NSPrintSaveJob, NSPrintSpoolJob, NSPrintingPaginationMode, NSWindow,
};
use objc2_core_foundation::CFString;
use objc2_foundation::{NSDictionary, NSObject, NSString, NSURL};
use objc2_web_kit::WKWebView;

use crate::error::CommandError;
use crate::printing::PrintWorkKind;

// CorePrinting FFI (ApplicationServices.framework) for custom zero-margin paper
// definitions so a physical printer's PPD (e.g. hardware non-imageable margins)
// cannot shrink or clamp A4 or 16:9 presentation print bounds.
type PMObject = *mut c_void;
type PMPaper = *mut c_void;
type PMPageFormat = *mut c_void;
type OSStatus = i32;
type PMOrientation = u16;

const PM_PORTRAIT: PMOrientation = 1;
const PM_LANDSCAPE: PMOrientation = 2;

#[repr(C)]
#[derive(Clone, Copy)]
struct PMPaperMargins {
    top: f64,
    left: f64,
    bottom: f64,
    right: f64,
}

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn PMPaperCreateCustom(
        printer: *mut c_void,
        id: &CFString,
        name: &CFString,
        width: f64,
        height: f64,
        margins: *const PMPaperMargins,
        paper_p: *mut PMPaper,
    ) -> OSStatus;
    fn PMCreatePageFormatWithPMPaper(page_format: *mut PMPageFormat, paper: PMPaper) -> OSStatus;
    fn PMSetOrientation(
        page_format: PMPageFormat,
        orientation: PMOrientation,
        lock: bool,
    ) -> OSStatus;
    fn PMCopyPageFormat(format_src: PMPageFormat, format_dest: PMPageFormat) -> OSStatus;
    fn PMRelease(object: PMObject) -> OSStatus;
}

const A4_WIDTH_PT: f64 = 595.28;
const A4_HEIGHT_PT: f64 = 841.89;
const SLIDE_WIDTH_PT: f64 = 960.0;
const SLIDE_HEIGHT_PT: f64 = 540.0;

static PRINT_OPERATION_ACTIVE: AtomicBool = AtomicBool::new(false);

struct PrintDelegateIvars {
    tx: Cell<Option<mpsc::Sender<bool>>>,
    webview: Retained<WKWebView>,
    original_zoom: f64,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[name = "ElefPrintOpDelegate"]
    #[ivars = PrintDelegateIvars]
    struct PrintOpDelegate;

    impl PrintOpDelegate {
        #[unsafe(method(printOperationDidRun:success:contextInfo:))]
        fn print_operation_did_run(
            &self,
            _op: &NSPrintOperation,
            success: bool,
            context_info: *mut c_void,
        ) {
            PRINT_OPERATION_ACTIVE.store(false, Ordering::Release);
            let ivars = self.ivars();
            if (ivars.original_zoom - 1.0).abs() > f64::EPSILON {
                unsafe { ivars.webview.setPageZoom(ivars.original_zoom) };
            }
            if let Some(tx) = ivars.tx.take() {
                let _ = tx.send(success);
            }
            if !context_info.is_null() {
                // Reclaim the retained delegate pointer passed into
                // runOperationModalForWindow:delegate:didRunSelector:contextInfo:
                // so the delegate outlives the async sheet without leaking.
                let _reclaimed = unsafe { Retained::from_raw(context_info.cast::<Self>()) };
            }
        }
    }
);

impl PrintOpDelegate {
    fn new(
        mtm: MainThreadMarker,
        tx: Option<mpsc::Sender<bool>>,
        webview: Retained<WKWebView>,
        original_zoom: f64,
    ) -> Retained<Self> {
        let this = mtm.alloc::<Self>();
        let this = this.set_ivars(PrintDelegateIvars {
            tx: Cell::new(tx),
            webview,
            original_zoom,
        });
        unsafe { msg_send![super(this), init] }
    }
}

pub fn make_print_info(
    kind: PrintWorkKind,
    save_path: Option<&Path>,
) -> Result<Retained<NSPrintInfo>, String> {
    let info = unsafe {
        match save_path {
            Some(path) => {
                let path_str = path
                    .to_str()
                    .ok_or_else(|| "PDF destination path is not valid UTF-8.".to_string())?;
                let ns_path = NSString::from_str(path_str);
                let url = NSURL::fileURLWithPath(&ns_path);
                let keys: [&NSString; 2] = [NSPrintJobDisposition, NSPrintJobSavingURL];
                let url_obj: &AnyObject = url.as_ref();
                let disp_obj: &AnyObject = NSPrintSaveJob.as_ref();
                let objs: [&AnyObject; 2] = [disp_obj, url_obj];
                let dict = NSDictionary::<NSString, AnyObject>::from_slices(&keys, &objs);
                NSPrintInfo::initWithDictionary(NSPrintInfo::alloc(), dict.as_ref())
            }
            None => {
                let keys: [&NSString; 1] = [NSPrintJobDisposition];
                let disp_obj: &AnyObject = NSPrintSpoolJob.as_ref();
                let objs: [&AnyObject; 1] = [disp_obj];
                let dict = NSDictionary::<NSString, AnyObject>::from_slices(&keys, &objs);
                NSPrintInfo::initWithDictionary(NSPrintInfo::alloc(), dict.as_ref())
            }
        }
    };

    let (paper_w, paper_h, pm_orientation, appkit_orientation, paper_id, paper_name) = match kind {
        PrintWorkKind::Document => (
            A4_WIDTH_PT,
            A4_HEIGHT_PT,
            PM_PORTRAIT,
            NSPaperOrientation::Portrait,
            "elef-doc-a4",
            "Elef A4 Borderless",
        ),
        PrintWorkKind::Presentation => (
            // PMPaperCreateCustom expects portrait width/height; PM_LANDSCAPE rotates to 960x540.
            SLIDE_HEIGHT_PT,
            SLIDE_WIDTH_PT,
            PM_LANDSCAPE,
            NSPaperOrientation::Landscape,
            "elef-slide-16x9",
            "Elef 16:9",
        ),
    };

    let cf_id = CFString::from_str(paper_id);
    let cf_name = CFString::from_str(paper_name);
    let margins = PMPaperMargins {
        top: 0.0,
        left: 0.0,
        bottom: 0.0,
        right: 0.0,
    };
    let mut paper: PMPaper = std::ptr::null_mut();
    let status = unsafe {
        PMPaperCreateCustom(
            std::ptr::null_mut(),
            &cf_id,
            &cf_name,
            paper_w,
            paper_h,
            &margins,
            &mut paper,
        )
    };
    let mut applied_custom_paper = false;
    if status == 0 && !paper.is_null() {
        let mut new_format: PMPageFormat = std::ptr::null_mut();
        let create_status = unsafe { PMCreatePageFormatWithPMPaper(&mut new_format, paper) };
        if create_status == 0 && !new_format.is_null() {
            unsafe {
                PMSetOrientation(new_format, pm_orientation, false);
                let pm_page_format = info.PMPageFormat();
                PMCopyPageFormat(new_format, pm_page_format.as_ptr());
                PMRelease(new_format);
                info.updateFromPMPageFormat();
            }
            applied_custom_paper = true;
        }
        unsafe {
            PMRelease(paper);
        }
    }
    if !applied_custom_paper {
        info.setOrientation(appkit_orientation);
        info.setPaperSize(objc2_foundation::NSSize::new(
            if kind == PrintWorkKind::Presentation {
                SLIDE_WIDTH_PT
            } else {
                A4_WIDTH_PT
            },
            if kind == PrintWorkKind::Presentation {
                SLIDE_HEIGHT_PT
            } else {
                A4_HEIGHT_PT
            },
        ));
    }

    // Keep CFString alive through the call above.
    let _ = cf_id;
    let _ = cf_name;

    info.setLeftMargin(0.0);
    info.setRightMargin(0.0);
    info.setTopMargin(0.0);
    info.setBottomMargin(0.0);
    info.setHorizontallyCentered(false);
    info.setVerticallyCentered(false);
    info.setScalingFactor(1.0);
    info.setHorizontalPagination(NSPrintingPaginationMode::Clip);
    info.setVerticalPagination(NSPrintingPaginationMode::Automatic);

    Ok(info)
}

pub fn enable_print_backgrounds(webview: &WKWebView) {
    unsafe {
        let config = webview.configuration();
        let prefs = config.preferences();
        let supports: bool =
            msg_send![&*prefs, respondsToSelector: sel!(setShouldPrintBackgrounds:)];
        if supports {
            prefs.setShouldPrintBackgrounds(true);
        }
    }
}

pub fn start_wkwebview_print_operation(
    webview: &WKWebView,
    ns_window: &NSWindow,
    kind: PrintWorkKind,
    save_path: Option<&Path>,
    show_panel: bool,
    tx: Option<mpsc::Sender<bool>>,
) -> Result<(), String> {
    let mtm =
        MainThreadMarker::new().ok_or_else(|| "Must run on macOS main thread.".to_string())?;
    if PRINT_OPERATION_ACTIVE
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return Err("A print or PDF export operation is already in progress.".to_string());
    }
    let info = match make_print_info(kind, save_path) {
        Ok(info) => info,
        Err(err) => {
            PRINT_OPERATION_ACTIVE.store(false, Ordering::Release);
            return Err(err);
        }
    };
    enable_print_backgrounds(webview);

    let original_zoom = unsafe { webview.pageZoom() };
    if (original_zoom - 1.0).abs() > f64::EPSILON {
        unsafe { webview.setPageZoom(1.0) };
    }

    let op = unsafe { webview.printOperationWithPrintInfo(&info) };
    op.setShowsPrintPanel(show_panel);
    op.setShowsProgressPanel(show_panel);
    if let Some(print_view) = op.view() {
        print_view.setFrame(webview.bounds());
    }

    let delegate = PrintOpDelegate::new(mtm, tx, webview.retain(), original_zoom);
    let delegate_ptr = Retained::into_raw(delegate);
    unsafe {
        let delegate_ref: &PrintOpDelegate = &*delegate_ptr;
        op.runOperationModalForWindow_delegate_didRunSelector_contextInfo(
            ns_window,
            Some(delegate_ref),
            Some(sel!(printOperationDidRun:success:contextInfo:)),
            delegate_ptr.cast(),
        );
    }
    Ok(())
}

pub(crate) async fn export_webview_pdf(
    window: &tauri::WebviewWindow,
    kind: PrintWorkKind,
    temp_dest: &Path,
) -> Result<(), CommandError> {
    let (tx, rx) = mpsc::channel::<bool>();
    let dest = temp_dest.to_path_buf();
    let dispatch = window.with_webview(move |platform_webview| {
        let result: Result<(), String> = (|| {
            let webview_ptr = platform_webview.inner().cast::<WKWebView>();
            let window_ptr = platform_webview.ns_window().cast::<NSWindow>();
            let webview =
                NonNull::new(webview_ptr).ok_or_else(|| "Missing WKWebView handle.".to_string())?;
            let ns_window =
                NonNull::new(window_ptr).ok_or_else(|| "Missing NSWindow handle.".to_string())?;
            start_wkwebview_print_operation(
                unsafe { webview.as_ref() },
                unsafe { ns_window.as_ref() },
                kind,
                Some(&dest),
                false,
                Some(tx.clone()),
            )
        })();
        if let Err(err) = result {
            tracing::error!("macOS WKWebView PDF export failed to start: {err}");
            let _ = tx.send(false);
        }
    });

    dispatch.map_err(|_| {
        CommandError::new("print_failed", "The PDF export could not be started.", true)
    })?;

    let success = tauri::async_runtime::spawn_blocking(move || rx.recv())
        .await
        .map_err(|_| CommandError::new("print_failed", "The PDF export task failed.", true))?
        .unwrap_or(false);

    if !success {
        return Err(CommandError::new(
            "print_failed",
            "The PDF could not be generated.",
            true,
        ));
    }
    Ok(())
}

pub(crate) fn open_print_dialog(
    window: &tauri::WebviewWindow,
    kind: PrintWorkKind,
) -> Result<(), CommandError> {
    window
        .with_webview(move |platform_webview| {
            let webview_ptr = platform_webview.inner().cast::<WKWebView>();
            let window_ptr = platform_webview.ns_window().cast::<NSWindow>();
            let (Some(webview), Some(ns_window)) =
                (NonNull::new(webview_ptr), NonNull::new(window_ptr))
            else {
                return;
            };
            if let Err(err) = start_wkwebview_print_operation(
                unsafe { webview.as_ref() },
                unsafe { ns_window.as_ref() },
                kind,
                None,
                true,
                None,
            ) {
                tracing::error!("macOS WKWebView print dialog failed: {err}");
            }
        })
        .map_err(|_| {
            CommandError::new(
                "print_failed",
                "The print dialog could not be opened.",
                true,
            )
        })
}
