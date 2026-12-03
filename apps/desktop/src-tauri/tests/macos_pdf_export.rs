#[cfg(not(target_os = "macos"))]
fn main() {}

#[cfg(target_os = "macos")]
mod macos_test {
    use std::cell::Cell;
    use std::path::{Path, PathBuf};
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    use elef_desktop_lib::printing::PrintWorkKind;
    use elef_desktop_lib::printing_macos::start_wkwebview_print_operation;
    use objc2::rc::Retained;
    use objc2::runtime::NSObjectProtocol;
    use objc2::{DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send};
    use objc2_app_kit::{
        NSApplication, NSApplicationActivationPolicy, NSBackingStoreType, NSWindow,
        NSWindowStyleMask,
    };
    use objc2_core_foundation::{CFData, CFRetained, CGPoint, CGRect, CGSize};
    use objc2_core_graphics::{
        CGColorSpace, CGContext, CGDataProvider, CGPDFBox, CGPDFDocument, CGPDFPage,
    };
    use objc2_foundation::{NSDate, NSDefaultRunLoopMode, NSObject, NSRunLoop, NSString};
    use objc2_web_kit::{WKNavigation, WKNavigationDelegate, WKWebView, WKWebViewConfiguration};

    const K_CG_IMAGE_ALPHA_PREMULTIPLIED_LAST: u32 = 1;

    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGBitmapContextCreate(
            data: *mut std::ffi::c_void,
            width: usize,
            height: usize,
            bits_per_component: usize,
            bytes_per_row: usize,
            space: *const CGColorSpace,
            bitmap_info: u32,
        ) -> *mut CGContext;
        fn CGBitmapContextGetData(context: *const CGContext) -> *mut u8;
    }

    struct NavIvars {
        loaded_tx: Cell<Option<mpsc::Sender<()>>>,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "ElefTestNavDelegate"]
        #[ivars = NavIvars]
        struct NavDelegate;

        unsafe impl NSObjectProtocol for NavDelegate {}

        unsafe impl WKNavigationDelegate for NavDelegate {
            #[unsafe(method(webView:didFinishNavigation:))]
            fn did_finish(&self, _web_view: &WKWebView, _navigation: Option<&WKNavigation>) {
                if let Some(tx) = self.ivars().loaded_tx.take() {
                    let _ = tx.send(());
                }
            }
        }
    );

    impl NavDelegate {
        fn new(mtm: MainThreadMarker, tx: mpsc::Sender<()>) -> Retained<Self> {
            let this = mtm.alloc::<Self>();
            let this = this.set_ivars(NavIvars {
                loaded_tx: Cell::new(Some(tx)),
            });
            unsafe { msg_send![super(this), init] }
        }
    }

    fn pump_until<T>(rx: &mpsc::Receiver<T>, timeout: Duration) -> T {
        let deadline = Instant::now() + timeout;
        let run_loop = NSRunLoop::currentRunLoop();
        loop {
            if let Ok(val) = rx.try_recv() {
                return val;
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for WKWebView / NSPrintOperation callback"
            );
            unsafe {
                let until = NSDate::dateWithTimeIntervalSinceNow(0.02);
                run_loop.runMode_beforeDate(NSDefaultRunLoopMode, &until);
            }
        }
    }

    fn repo_stylesheets() -> String {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let root = manifest_dir
            .parent()
            .and_then(|p| p.parent())
            .and_then(|p| p.parent())
            .expect("repo root");
        let docs_css = std::fs::read_to_string(
            root.join("apps/web/app/assets/stylesheets/components/documents.css"),
        )
        .expect("read documents.css");
        let slides_css = std::fs::read_to_string(
            root.join("apps/web/app/assets/stylesheets/components/slides.css"),
        )
        .expect("read slides.css");
        let host_css = std::fs::read_to_string(
            root.join("apps/web/app/assets/stylesheets/file_library_host.css"),
        )
        .expect("read file_library_host.css");
        format!("{docs_css}\n{slides_css}\n{host_css}")
    }

    fn render_html_to_pdf(
        mtm: MainThreadMarker,
        css: &str,
        body_class: &str,
        inner_html: &str,
        kind: PrintWorkKind,
        out_path: &Path,
    ) {
        let html = format!(
            "<!doctype html><html><head><meta charset=\"utf-8\"><style>{css}</style></head>\
             <body class=\"elef-app {body_class}\">\
             <main class=\"desktop-app-shell\"><div id=\"work-view\" class=\"work-view\">\
             <form id=\"desktop-editor-form\"><div id=\"desktop-editor-mount\">\
             <div class=\"editor-shell\"><div class=\"editor-layout\"><div id=\"desktop-preview\">\
             {inner_html}\
             </div></div></div></div></form></div></main></body></html>"
        );

        let config = unsafe { WKWebViewConfiguration::new(mtm) };
        let frame = CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(1280.0, 800.0));
        let window = unsafe {
            NSWindow::initWithContentRect_styleMask_backing_defer(
                mtm.alloc::<NSWindow>(),
                frame,
                NSWindowStyleMask::Borderless,
                NSBackingStoreType::Buffered,
                false,
            )
        };
        let webview =
            unsafe { WKWebView::initWithFrame_configuration(mtm.alloc(), frame, &config) };
        window.setContentView(Some(&webview));

        let (load_tx, load_rx) = mpsc::channel::<()>();
        let nav_delegate = NavDelegate::new(mtm, load_tx);
        unsafe {
            let proto = objc2::runtime::ProtocolObject::from_ref(&*nav_delegate);
            webview.setNavigationDelegate(Some(proto));
            let ns_html = NSString::from_str(&html);
            let _ = webview.loadHTMLString_baseURL(&ns_html, None);
        }
        pump_until(&load_rx, Duration::from_secs(10));

        // Let layout settle briefly.
        let run_loop = NSRunLoop::currentRunLoop();
        unsafe {
            let until = NSDate::dateWithTimeIntervalSinceNow(0.1);
            run_loop.runMode_beforeDate(NSDefaultRunLoopMode, &until);
        }

        let (print_tx, print_rx) = mpsc::channel::<bool>();
        start_wkwebview_print_operation(
            &webview,
            &window,
            kind,
            Some(out_path),
            false,
            Some(print_tx),
        )
        .expect("start WKWebView print operation");
        let ok = pump_until(&print_rx, Duration::from_secs(15));
        assert!(ok, "NSPrintOperation reported failure");
    }

    fn verify_pdf_pages(
        pdf_path: &Path,
        expected_pages: usize,
        expected_w: f64,
        expected_h: f64,
        expect_dark_edge: bool,
    ) {
        let bytes = std::fs::read(pdf_path).expect("read generated PDF");
        assert!(bytes.starts_with(b"%PDF-"), "output is not a PDF");

        let cf_data = CFData::from_bytes(&bytes);
        let provider = CGDataProvider::with_cf_data(Some(&cf_data)).expect("create CGDataProvider");
        let doc = CGPDFDocument::with_provider(Some(&provider)).expect("open CGPDFDocument");
        let page_count = CGPDFDocument::number_of_pages(Some(&doc));
        assert_eq!(
            page_count, expected_pages,
            "expected {expected_pages} PDF pages, got {page_count}"
        );

        let color_space = CGColorSpace::new_device_rgb().expect("DeviceRGB colorspace");
        for page_num in 1..=page_count {
            let page = CGPDFDocument::page(Some(&doc), page_num).expect("get PDF page");
            let media_box = CGPDFPage::box_rect(Some(&page), CGPDFBox::MediaBox);
            assert!(
                (media_box.size.width - expected_w).abs() <= 1.0
                    && (media_box.size.height - expected_h).abs() <= 1.0,
                "page {page_num} MediaBox {:?} != ({expected_w}, {expected_h})",
                media_box.size
            );

            // Rasterize page at 1pt = 1px to verify edge-to-edge background and non-blank content.
            let w = media_box.size.width.round() as usize;
            let h = media_box.size.height.round() as usize;
            let raw_ctx = unsafe {
                CGBitmapContextCreate(
                    std::ptr::null_mut(),
                    w,
                    h,
                    8,
                    w * 4,
                    &*color_space,
                    K_CG_IMAGE_ALPHA_PREMULTIPLIED_LAST,
                )
            };
            let ctx = unsafe {
                CFRetained::from_raw(
                    std::ptr::NonNull::new(raw_ctx).expect("create CGBitmapContext"),
                )
            };

            // Fill canvas with pure white first so any unprinted margin would remain (255,255,255).
            CGContext::set_rgb_fill_color(Some(&ctx), 1.0, 1.0, 1.0, 1.0);
            CGContext::fill_rect(
                Some(&ctx),
                CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(w as f64, h as f64)),
            );
            CGContext::draw_pdf_page(Some(&ctx), Some(&page));

            let data_ptr = unsafe { CGBitmapContextGetData(&*ctx) };
            assert!(!data_ptr.is_null(), "bitmap data pointer is null");
            let pixels = unsafe { std::slice::from_raw_parts(data_ptr, w * h * 4) };

            let sample = |x: usize, y: usize| -> (u8, u8, u8) {
                let idx = (y * w + x) * 4;
                (pixels[idx], pixels[idx + 1], pixels[idx + 2])
            };

            if expect_dark_edge {
                for (label, (x, y)) in [
                    ("top-left", (2, 2)),
                    ("top-right", (w - 3, 2)),
                    ("bottom-left", (2, h - 3)),
                    ("bottom-right", (w - 3, h - 3)),
                ] {
                    let (r, g, b) = sample(x, y);
                    assert!(
                        r < 80 && g < 80 && b < 80,
                        "page {page_num} {label} edge ({r},{g},{b}) looks like a white printer margin instead of dark edge-to-edge background"
                    );
                }
            }

            // Count pixels that differ from corner background by > 20 in any channel.
            let bg = sample(2, 2);
            let mut ink_pixels = 0usize;
            for chunk in pixels.as_chunks::<4>().0 {
                let dr = (chunk[0] as i32 - bg.0 as i32).abs();
                let dg = (chunk[1] as i32 - bg.1 as i32).abs();
                let db = (chunk[2] as i32 - bg.2 as i32).abs();
                if dr > 20 || dg > 20 || db > 20 {
                    ink_pixels += 1;
                }
            }
            assert!(
                ink_pixels > 200,
                "page {page_num} rendered nearly blank (only {ink_pixels} contrast pixels)"
            );
        }
    }

    pub fn run() {
        let mtm = MainThreadMarker::new().expect("must run on main thread");
        let app = NSApplication::sharedApplication(mtm);
        app.setActivationPolicy(NSApplicationActivationPolicy::Prohibited);

        let css = repo_stylesheets();
        let temp = tempfile::TempDir::new().expect("temp dir");

        // 1. 3-page Light Document (also proves NSPrintSaveJob overwrites a pre-created temp file)
        let light_doc_html = r#"
        <div class="document-editor-projection"><div class="document-reader"><div class="document-surface is-paginated" data-document-pages-target="surface">
          <div class="document-page-frame"><article class="document-page" style="background:#f6f2ea;color:#111;"><div class="document-page-content"><h1>Page One Title</h1><p>Body paragraph one.</p></div><footer class="document-page-footer">PAGE 1 OF 3</footer></article></div>
          <div class="document-page-frame"><article class="document-page" style="background:#f6f2ea;color:#111;"><div class="document-page-content"><h2>Page Two Heading</h2><p>Body paragraph two.</p></div><footer class="document-page-footer">PAGE 2 OF 3</footer></article></div>
          <div class="document-page-frame"><article class="document-page" style="background:#f6f2ea;color:#111;"><div class="document-page-content"><h2>Page Three Heading</h2><p>Body paragraph three.</p></div><footer class="document-page-footer">PAGE 3 OF 3</footer></article></div>
        </div></div></div>"#;
        let light_doc_temp = tempfile::Builder::new()
            .prefix(".elef-pdf-export-")
            .suffix(".pdf")
            .tempfile_in(temp.path())
            .expect("create temp pdf");
        let light_doc_pdf = light_doc_temp.into_temp_path();
        render_html_to_pdf(
            mtm,
            &css,
            "printing-work printing-document",
            light_doc_html,
            PrintWorkKind::Document,
            light_doc_pdf.as_ref(),
        );
        verify_pdf_pages(light_doc_pdf.as_ref(), 3, 595.28, 841.89, false);

        // 2. 3-page Dark Document (edge-to-edge fill check)
        let dark_doc_html = r#"
        <div class="document-editor-projection"><div class="document-reader"><div class="document-surface is-paginated" data-document-pages-target="surface">
          <div class="document-page-frame"><article class="document-page" style="background:#141c24;color:#f5f5f5;"><div class="document-page-content"><h1>Dark Page 1</h1><p>Content 1</p></div><footer class="document-page-footer">PAGE 1 OF 3</footer></article></div>
          <div class="document-page-frame"><article class="document-page" style="background:#141c24;color:#f5f5f5;"><div class="document-page-content"><h1>Dark Page 2</h1><p>Content 2</p></div><footer class="document-page-footer">PAGE 2 OF 3</footer></article></div>
          <div class="document-page-frame"><article class="document-page" style="background:#141c24;color:#f5f5f5;"><div class="document-page-content"><h1>Dark Page 3</h1><p>Content 3</p></div><footer class="document-page-footer">PAGE 3 OF 3</footer></article></div>
        </div></div></div>"#;
        let dark_doc_pdf = temp.path().join("dark-doc.pdf");
        render_html_to_pdf(
            mtm,
            &css,
            "printing-work printing-document",
            dark_doc_html,
            PrintWorkKind::Document,
            &dark_doc_pdf,
        );
        verify_pdf_pages(&dark_doc_pdf, 3, 595.28, 841.89, true);

        // 3. 4-slide Dark Presentation (must produce 4 960x540 landscape pages, edge-to-edge)
        let pres_html = r#"
        <div class="presentation-editor-projection"><div class="presentation-surface work-surface slides">
          <div class="slide-frame"><section class="slide" style="background:#141c24;color:#f5f5f5;"><div class="slide-content"><div class="slide-middle-group"><h1>Customer Story</h1><p>Launch plan source material.</p></div></div><div class="slide-margin slide-margin-bottom-left">1 / 4</div></section></div>
          <div class="slide-frame"><section class="slide" style="background:#141c24;color:#f5f5f5;"><div class="slide-content"><div class="slide-middle-group"><h1>Before the change</h1><p>Reconstructing context from notes.</p></div></div><div class="slide-margin slide-margin-bottom-left">2 / 4</div></section></div>
          <div class="slide-frame"><section class="slide" style="background:#141c24;color:#f5f5f5;"><div class="slide-content"><div class="slide-middle-group"><h1>The moment of clarity</h1><p>Source and outcome told the same story.</p></div></div><div class="slide-margin slide-margin-bottom-left">3 / 4</div></section></div>
          <div class="slide-frame"><section class="slide" style="background:#141c24;color:#f5f5f5;"><div class="slide-content"><div class="slide-middle-group"><h1>What the story proves</h1><p>A single customer example makes it concrete.</p></div></div><div class="slide-margin slide-margin-bottom-left">4 / 4</div></section></div>
        </div></div>"#;
        let pres_pdf = temp.path().join("pres.pdf");
        render_html_to_pdf(
            mtm,
            &css,
            "printing-work printing-presentation",
            pres_html,
            PrintWorkKind::Presentation,
            &pres_pdf,
        );
        verify_pdf_pages(&pres_pdf, 4, 960.0, 540.0, true);
    }
}

#[cfg(target_os = "macos")]
fn main() {
    macos_test::run();
}
