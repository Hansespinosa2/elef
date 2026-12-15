export const CLI_SCHEMA_VERSION = 1 as const;

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_USAGE = 2;

// Mirrors crates/local-store/src/consts.rs and spec/work-manifest.schema.json.
export const MANIFEST_FILE = "elef.json";
export const MANIFEST_SCHEMA_VERSION = 1;
export const MAX_MANIFEST_BYTES = 64 * 1024;
export const MAX_SOURCE_BYTES = 50 * 1024 * 1024;
export const MAX_ASSET_BYTES = 50 * 1024 * 1024;
export const MAX_WORK_FOLDER_MEDIA_BYTES = 400 * 1024 * 1024;
export const MAX_ASSET_ENTRIES = 10_000;
export const MAX_FILENAME_BYTES = 255;

export const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export const SHA256_PATTERN = /^[0-9a-fA-F]{64}$/;

export const ASSET_TYPES: ReadonlyArray<readonly [extension: string, contentType: string]> = [
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["gif", "image/gif"],
  ["bmp", "image/bmp"],
  ["tif", "image/tiff"],
  ["webp", "image/webp"],
  ["avif", "image/avif"],
  ["heic", "image/heic"],
  ["mp4", "video/mp4"],
];

export const PORTABLE_DOCUMENT_LINK_KEYS: readonly string[] = [
  "elef_document_key",
  "elef_aliases",
];
