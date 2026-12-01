// Copyright 2019-2023 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT

use std::{
    fs::{self, Permissions},
    io::{BufWriter, Error, ErrorKind, Read, Write},
    os::fd::AsRawFd,
    os::unix::fs::{MetadataExt, PermissionsExt},
    os::unix::net::{UnixListener, UnixStream},
    path::{Path, PathBuf},
    time::Duration,
};

use super::SingleInstanceCallback;
use tauri::{
    AppHandle, Config, Manager, RunEvent, Runtime,
    plugin::{self, TauriPlugin},
};

const MAX_SINGLE_INSTANCE_BYTES: usize = 256 * 1024;
const SINGLE_INSTANCE_READ_TIMEOUT: Duration = Duration::from_secs(2);

unsafe extern "C" {
    fn geteuid() -> u32;
    fn getpeereid(s: std::os::raw::c_int, euid: *mut u32, egid: *mut u32) -> std::os::raw::c_int;
}

fn current_uid() -> u32 {
    unsafe { geteuid() }
}

fn peer_uid(stream: &UnixStream) -> Option<u32> {
    let mut euid: u32 = 0;
    let mut egid: u32 = 0;
    let rc = unsafe { getpeereid(stream.as_raw_fd(), &mut euid, &mut egid) };
    (rc == 0).then_some(euid)
}

pub fn init<R: Runtime>(cb: Box<SingleInstanceCallback<R>>) -> TauriPlugin<R> {
    plugin::Builder::new("single-instance")
        .setup(|app, _api| {
            let socket = socket_path(app.config(), app.package_info());
            if let Some(parent) = socket.parent()
                && let Err(e) = ensure_private_socket_dir(parent)
            {
                tracing::error!(
                    "single_instance failed to prepare private socket dir - launching normally: {}",
                    e
                );
                return Ok(());
            }

            // Notify the singleton which may or may not exist.
            match notify_singleton(&socket) {
                Ok(_) => {
                    std::process::exit(0);
                }
                Err(e) => {
                    match e.kind() {
                        ErrorKind::NotFound | ErrorKind::ConnectionRefused => {
                            // This process claims itself as singleton as likely none exists
                            socket_cleanup(&socket);
                            listen_for_other_instances(&socket, app.clone(), cb);
                        }
                        ErrorKind::InvalidInput => {
                            tracing::error!(
                                "single_instance launch payload exceeded limit - exiting: {}",
                                e
                            );
                            std::process::exit(1);
                        }
                        _ => {
                            tracing::debug!(
                                "single_instance failed to notify - launching normally: {}",
                                e
                            );
                        }
                    }
                }
            }
            Ok(())
        })
        .on_event(|app, event| {
            if let RunEvent::Exit = event {
                destroy(app);
            }
        })
        .build()
}

pub fn destroy<R: Runtime, M: Manager<R>>(manager: &M) {
    let socket = socket_path(manager.config(), manager.package_info());
    socket_cleanup(&socket);
}

fn socket_path(config: &Config, _package_info: &tauri::PackageInfo) -> PathBuf {
    let identifier = config.identifier.replace(['.', '-'].as_ref(), "_");
    let uid = current_uid();
    PathBuf::from("/tmp")
        .join(format!("elef-si-{uid}"))
        .join(format!("{identifier}_si.sock"))
}

fn ensure_private_socket_dir(dir: &Path) -> Result<(), Error> {
    let uid = current_uid();
    match fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() || meta.uid() != uid {
                return Err(Error::new(
                    ErrorKind::PermissionDenied,
                    "single-instance socket directory has untrusted ownership or type",
                ));
            }
            fs::set_permissions(dir, Permissions::from_mode(0o700))?;
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {
            fs::create_dir_all(dir)?;
            fs::set_permissions(dir, Permissions::from_mode(0o700))?;
            let meta = fs::symlink_metadata(dir)?;
            if meta.file_type().is_symlink() || !meta.is_dir() || meta.uid() != uid {
                return Err(Error::new(
                    ErrorKind::PermissionDenied,
                    "single-instance socket directory verification failed",
                ));
            }
        }
        Err(err) => return Err(err),
    }
    Ok(())
}

fn socket_cleanup(socket: &Path) {
    let _ = fs::remove_file(socket);
}

fn notify_singleton(socket: &Path) -> Result<(), Error> {
    let cwd = std::env::current_dir()
        .unwrap_or_default()
        .to_str()
        .unwrap_or_default()
        .to_string();
    let args_joined = std::env::args().collect::<Vec<String>>().join("\0");
    let payload_len = cwd.len() + 2 + args_joined.len();
    if payload_len > MAX_SINGLE_INSTANCE_BYTES {
        return Err(Error::new(
            ErrorKind::InvalidInput,
            "single-instance launch payload exceeded limit",
        ));
    }
    let stream = UnixStream::connect(socket)?;
    let mut bf = BufWriter::new(&stream);
    bf.write_all(cwd.as_bytes())?;
    bf.write_all(b"\0\0")?;
    bf.write_all(args_joined.as_bytes())?;
    bf.flush()?;
    drop(bf);
    Ok(())
}

fn read_bounded_payload(stream: &mut UnixStream) -> Result<String, Error> {
    let _ = stream.set_read_timeout(Some(SINGLE_INSTANCE_READ_TIMEOUT));
    let mut buf = Vec::new();
    stream
        .take((MAX_SINGLE_INSTANCE_BYTES + 1) as u64)
        .read_to_end(&mut buf)?;
    if buf.len() > MAX_SINGLE_INSTANCE_BYTES {
        return Err(Error::new(
            ErrorKind::InvalidData,
            "single-instance payload exceeded limit",
        ));
    }
    String::from_utf8(buf).map_err(|err| Error::new(ErrorKind::InvalidData, err))
}

fn listen_for_other_instances<A: Runtime>(
    socket: &Path,
    app: AppHandle<A>,
    mut cb: Box<SingleInstanceCallback<A>>,
) {
    match UnixListener::bind(socket) {
        Ok(listener) => {
            let _ = fs::set_permissions(socket, Permissions::from_mode(0o600));
            let expected_uid = current_uid();
            if let Err(err) = std::thread::Builder::new()
                .name("single-instance".into())
                .spawn(move || {
                    for stream in listener.incoming() {
                        match stream {
                            Ok(mut stream) => {
                                if peer_uid(&stream) != Some(expected_uid) {
                                    tracing::warn!(
                                        "single_instance rejected connection from unexpected uid"
                                    );
                                    continue;
                                }
                                match read_bounded_payload(&mut stream) {
                                    Ok(s) => {
                                        let (cwd, args) = s.split_once("\0\0").unwrap_or_default();
                                        let args: Vec<String> =
                                            args.split('\0').map(String::from).collect();
                                        cb(app.app_handle(), args, cwd.to_string());
                                    }
                                    Err(e) => {
                                        tracing::debug!(
                                            "single_instance failed to be notified: {e}"
                                        )
                                    }
                                }
                            }
                            Err(err) => {
                                tracing::debug!("single_instance failed to be notified: {}", err);
                                continue;
                            }
                        }
                    }
                })
            {
                tracing::error!("single_instance failed to spawn listener thread: {}", err);
            }
        }
        Err(err) => {
            tracing::error!(
                "single_instance failed to listen to other processes - launching normally: {}",
                err
            );
        }
    }
}
