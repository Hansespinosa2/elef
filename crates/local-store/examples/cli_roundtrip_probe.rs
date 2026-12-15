use local_store::Library;
use serde::Serialize;
use std::env;
use std::fs;
use std::path::Path;
use std::process;

#[derive(Serialize)]
struct AssetCheckRecord {
    digest: String,
    content_type: String,
    size: u64,
    read_content_type: String,
    read_bytes: usize,
}

#[derive(Serialize)]
struct InspectedWork {
    id: String,
    name: String,
    kind: String,
    source_file: String,
    warnings: Vec<String>,
    notices: Vec<String>,
    manifest_id: Option<String>,
    manifest_schema_version: Option<u32>,
    source: String,
    assets: Vec<AssetCheckRecord>,
}

#[derive(Serialize)]
struct InspectOutput {
    works: Vec<InspectedWork>,
}

#[derive(Serialize)]
struct CreatedWorkOutput {
    id: String,
    name: String,
    source_file: String,
    asset_digest: String,
    source_markdown: String,
    content_type: String,
}

fn run_inspect(library_root: &str) -> Result<(), String> {
    let library =
        Library::open(library_root).map_err(|err| format!("Library::open failed: {err}"))?;
    let summaries = library
        .list_work_folders()
        .map_err(|err| format!("list_work_folders failed: {err}"))?;

    let mut works = Vec::with_capacity(summaries.len());
    for summary in summaries {
        let open = library
            .open_work_folder(&summary.id)
            .map_err(|err| format!("open_work_folder({}) failed: {err}", summary.id))?;
        let stored_assets = library
            .list_assets(&summary.id)
            .map_err(|err| format!("list_assets({}) failed: {err}", summary.id))?;
        let mut assets = Vec::with_capacity(stored_assets.len());
        for asset in stored_assets {
            let (bytes, read_content_type) = library
                .read_asset(&summary.id, &asset.digest)
                .map_err(|err| {
                    format!("read_asset({}, {}) failed: {err}", summary.id, asset.digest)
                })?;
            assets.push(AssetCheckRecord {
                digest: asset.digest,
                content_type: asset.content_type,
                size: asset.size,
                read_content_type: read_content_type.to_string(),
                read_bytes: bytes.len(),
            });
        }
        let (manifest_id, manifest_schema_version) = match open.manifest {
            Some(manifest) => (Some(manifest.id.to_string()), Some(manifest.schema_version)),
            None => (None, None),
        };
        works.push(InspectedWork {
            id: open.id,
            name: open.name,
            kind: summary.kind,
            source_file: open.source_file,
            warnings: summary.warnings,
            notices: open.notices,
            manifest_id,
            manifest_schema_version,
            source: open.source,
            assets,
        });
    }

    let payload = InspectOutput { works };
    let json = serde_json::to_string(&payload).map_err(|err| format!("serialize failed: {err}"))?;
    println!("{json}");
    Ok(())
}

fn run_create(
    library_root: &str,
    name: &str,
    kind: &str,
    asset_path: &str,
    fit: &str,
) -> Result<(), String> {
    let library =
        Library::open(library_root).map_err(|err| format!("Library::open failed: {err}"))?;
    let open = library
        .create_work_folder(name, kind)
        .map_err(|err| format!("create_work_folder failed: {err}"))?;
    let bytes = fs::read(asset_path).map_err(|err| format!("read {asset_path} failed: {err}"))?;
    let filename = Path::new(asset_path)
        .file_name()
        .and_then(|segment| segment.to_str())
        .unwrap_or("asset.png");
    let uploaded = library
        .upload_asset(&open.id, filename, "", &bytes, fit)
        .map_err(|err| format!("upload_asset failed: {err}"))?;

    let payload = CreatedWorkOutput {
        id: open.id,
        name: open.name,
        source_file: open.source_file,
        asset_digest: uploaded.digest,
        source_markdown: uploaded.source,
        content_type: uploaded.content_type,
    };
    let json = serde_json::to_string(&payload).map_err(|err| format!("serialize failed: {err}"))?;
    println!("{json}");
    Ok(())
}

fn run() -> Result<(), String> {
    let args: Vec<String> = env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("inspect") if args.len() == 3 => run_inspect(&args[2]),
        Some("create") if args.len() == 7 => {
            run_create(&args[2], &args[3], &args[4], &args[5], &args[6])
        }
        _ => Err(
            "usage: cli_roundtrip_probe inspect <library-root> | create <library-root> <name> <kind> <asset-file> <fit>"
                .to_string(),
        ),
    }
}

fn main() {
    if let Err(message) = run() {
        eprintln!("{message}");
        process::exit(1);
    }
}
