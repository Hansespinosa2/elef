# Elef CLI (`apps/cli`)

Self-contained pure-Node command-line host for checking, rendering, scaffolding, and inspecting Elef Markdown works (`presentation.md`, `document.md`, loose `.md` files, and `elef` Work folders).

## Build and install

Build the self-contained CLI bundle from the repository root:

```sh
npm run build:packages
npm run build --prefix apps/cli
```

Run directly from any working directory:

```sh
/path/to/elef/bin/elef check path/to/work
```

Or expose `elef` on `PATH`:

```sh
npm link --prefix apps/cli
# or without global linking:
npx /path/to/elef/apps/cli syntax
```

## Commands

- `elef check [path] [--kind presentation|document] [--strict] [--library <dir>] [--json]`
  Validates Work folders, `.md` files, or stdin (`-`). Fails on authoring/manifest/asset errors (exit `1`) and optionally treats warnings as failures with `--strict`.
- `elef render [path] [--fragment] [-o <file>] [--kind ...] [--theme ...] [--typography ...] [--library <dir>] [--json]`
  Produces standalone print-ready HTML embedding Elef CSS, KaTeX styles/fonts, `:::art` output, and resolved local assets with zero `<script>` tags or editor chrome, or raw `renderPreviewCore` HTML with `--fragment`.
- `elef init <dir> [--kind presentation|document] [--title <text>] [--theme <name>] [--typography <name>] [--force] [--json]`
  Scaffolds a Desktop-compatible Work folder (`presentation.md` or `document.md`, `elef.json`, `images/`).
- `elef add-asset <work-dir> <file> [--fit contain|cover] [--alt <text>] [--json]`
  Validates media magic bytes and `local-store` size/type limits, writes `images/<sha256>.<ext>` atomically, and outputs the canonical `![alt](elef-asset:<sha256> "fit:<fit>")` Markdown snippet.
- `elef syntax [--json]` (alias: `schema`)
  Prints the authoring syntax and directive vocabulary derived from `@elef/work-model`.

## Exit codes

- `0`: success
- `1`: check errors (or warnings under `--strict`) or runtime validation failure
- `2`: CLI usage / invocation error

All commands produce deterministic human-readable text by default (independent of TTY/pipe) and structured JSON with `--json`.
