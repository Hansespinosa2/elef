use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

use crate::error::CommandError;

pub(crate) async fn confirm_native_action(
    app: &AppHandle,
    message: String,
    title: &str,
    kind: MessageDialogKind,
) -> Result<bool, CommandError> {
    confirm_native_action_with_owned(
        app,
        message,
        title,
        kind,
        MessageDialogButtons::OkCancel,
        (),
    )
    .await
    .map(|(confirmed, ())| confirmed)
}

pub(crate) async fn confirm_native_action_with_owned<T: Send + 'static>(
    app: &AppHandle,
    message: String,
    title: &str,
    kind: MessageDialogKind,
    buttons: MessageDialogButtons,
    owned: T,
) -> Result<(bool, T), CommandError> {
    let parent = app.get_webview_window("main").ok_or_else(|| {
        CommandError::new(
            "not_found",
            "Open the application before confirming this action.",
            false,
        )
    })?;
    let dialog = app
        .dialog()
        .message(message)
        .title(title)
        .kind(kind)
        .parent(&parent)
        .buttons(buttons);
    run_dialog_with_owned(owned, move || dialog.blocking_show()).await
}

#[cfg(any(
    target_os = "macos",
    all(feature = "desktop-dev", feature = "webdriver")
))]
pub(crate) async fn confirm_native_action_with_buttons(
    app: &AppHandle,
    message: String,
    title: &str,
    kind: MessageDialogKind,
    buttons: MessageDialogButtons,
) -> Result<bool, CommandError> {
    confirm_native_action_with_owned(app, message, title, kind, buttons, ())
        .await
        .map(|(confirmed, ())| confirmed)
}

async fn run_dialog_with_owned<T, F>(owned: T, show: F) -> Result<(bool, T), CommandError>
where
    T: Send + 'static,
    F: FnOnce() -> bool + Send + 'static,
{
    crate::error::run_blocking(move || Ok((show(), owned))).await
}

#[cfg(test)]
mod tests {
    use super::run_dialog_with_owned;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, mpsc};
    use std::time::{Duration, Instant};

    struct DialogLease(Arc<AtomicBool>);

    impl Drop for DialogLease {
        fn drop(&mut self) {
            self.0.store(false, Ordering::Release);
        }
    }

    #[test]
    fn cancelling_dialog_wait_keeps_owned_state_until_native_dialog_returns() {
        let active = Arc::new(AtomicBool::new(true));
        let lease = DialogLease(Arc::clone(&active));
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();

        tauri::async_runtime::block_on(async move {
            let task = tauri::async_runtime::spawn(async move {
                let _ = run_dialog_with_owned(lease, move || {
                    started_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    true
                })
                .await;
            });
            started_rx.recv().unwrap();
            task.abort();
        });

        assert!(active.load(Ordering::Acquire));
        release_tx.send(()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        while active.load(Ordering::Acquire) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(1));
        }
        assert!(!active.load(Ordering::Acquire));
    }
}
