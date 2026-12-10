use std::io::Write;
use std::sync::mpsc;

use local_store::CoreError;
use tempfile::TempPath;

use crate::error::CommandError;

const IPC_FILE_CHUNK_BYTES: usize = 256 * 1024;
const IPC_FILE_QUEUE_CHUNKS: usize = 2;

/// Stages a borrowed Tauri raw body without cloning the full request into a
/// second in-memory buffer. Tauri's Request only exposes its body by
/// reference, so a small bounded queue feeds the blocking file writer.
pub(crate) async fn stage_raw_body(
    bytes: &[u8],
    prefix: &'static str,
    suffix: &'static str,
) -> Result<TempPath, CommandError> {
    let (sender, receiver) = mpsc::sync_channel::<Vec<u8>>(IPC_FILE_QUEUE_CHUNKS);
    let writer = tauri::async_runtime::spawn_blocking(move || {
        let mut temporary = tempfile::Builder::new()
            .prefix(prefix)
            .suffix(suffix)
            .tempfile()
            .map_err(CoreError::Io)?;
        while let Ok(chunk) = receiver.recv() {
            temporary.write_all(&chunk).map_err(CoreError::Io)?;
        }
        temporary.as_file().sync_all().map_err(CoreError::Io)?;
        Ok::<_, CommandError>(temporary.into_temp_path())
    });

    let mut send_failed = false;
    for chunk in bytes.chunks(IPC_FILE_CHUNK_BYTES) {
        if sender.send(chunk.to_vec()).is_err() {
            send_failed = true;
            break;
        }
    }
    drop(sender);

    let staged = writer.await.map_err(|_| {
        CommandError::new("internal", "The file transfer could not finish.", true)
    })??;
    if send_failed {
        return Err(CommandError::new(
            "io_error",
            "The file transfer could not finish.",
            true,
        ));
    }
    Ok(staged)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn raw_body_staging_preserves_bytes_and_cleans_up_with_temp_path() {
        let payload = vec![b'x'; IPC_FILE_CHUNK_BYTES * 3 + 17];
        let staged =
            tauri::async_runtime::block_on(stage_raw_body(&payload, "elef-test-transfer-", ".bin"))
                .unwrap();

        assert_eq!(std::fs::read(&staged).unwrap(), payload);
        let path = staged.to_path_buf();
        drop(staged);
        assert!(!path.exists());
    }
}
