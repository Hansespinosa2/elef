# Architecture

Reach for when: deciding where code lives, adding a package, or crossing a host/package boundary.

Elef is a Rails application with a Tauri desktop consumer. Shared product behavior lives in `packages/client` (host-neutral UI and feature workflows), `packages/work-model` (pure Work semantics), `packages/renderer` (deterministic projection), and `packages/editor-runtime` (shared Stimulus editor shell); Rails owns web hosting, persistence, and the web host adapters. The desktop packages the shared sources and adds native filesystem, window, lifecycle, and update adapters.

## System shape

~~~mermaid
flowchart LR
    Browser --> Rails
    Rails --> PG[(PostgreSQL)]
    Rails --> Shared[packages/client UI + packages/editor-runtime shell]
    Tauri[Tauri webview] --> Shared
    Tauri --> Adapter[apps/desktop/frontend/src]
    Adapter --> Commands[Tauri commands]
    Commands --> Core[local-store]
    Core --> Files[(Work folders and .elef settings)]
    Tauri -. signed update check .-> Releases[GitHub Releases]
~~~

The dependency direction for frontend sources is one-way:

~~~text
packages/client (+ work-model/renderer) and packages/editor-runtime own shared UI and behavior
              ↓
apps/desktop build consumes the client bundle + the editor-runtime package
              ↓
Tauri adapters and Rust file operations
              ↓
Operating system and user-selected library
~~~

Rails code must not import desktop files or Tauri APIs, and desktop code must not import Rails-host JavaScript: hosts never import each other. The desktop must not duplicate shareable views, styles, controllers, or product workflows. Host-neutral behavior belongs in `packages/client` (pure semantics in `packages/work-model`), the shared Stimulus editor shell belongs in `packages/editor-runtime`, never in a host. The ownership checker enforces this boundary: [apps/web/script/check_frontend_ownership.py](../apps/web/script/check_frontend_ownership.py).

Web-only pages, host adapters, and shared styles belong under `apps/web/app/`; host-neutral UI and feature workflows belong in `packages/client`. `apps/desktop/` may not add parallel markup or stylesheets. The desktop packages the Rails-owned static host template and shared styles. Native menus, window chrome, dialogs, and filesystem pickers use Tauri APIs where the platform requires them.

## Product boundaries

| Area | Web app | Desktop app |
|---|---|---|
| Product UI and shared behavior | Mounts `packages/client` through the Stimulus HTTP host adapter; web-only pages stay in Rails views | Mounts the same client bundle through the Tauri host adapter |
| Persistence | Rails models and PostgreSQL; uploaded media uses Active Storage | Markdown work folders, local assets, manifests, and .elef library settings |
| Runtime integration | Rails routes, sessions, and web browser APIs | Tauri transport, Rust commands, native dialogs/menus, filesystem access, lifecycle, updater |
| Rendering | Shared JavaScript renderer called from Rails through MiniRacer; no Ruby renderer remains | The same renderer bundle in a web worker; platform links and media use desktop adapters |

Markdown is the authored source. Rendered HTML, editor projections, library cards, graph views, and every desktop index/cache are derived. Desktop indexes and caches are disposable, live outside portable work data, and rebuild from the Markdown folders; they never become a second source of truth. Desktop has no database server and does not require Rails to run.

The desktop app cache stores bounded file fingerprints and a disposable SQLite FTS5 trigram search index keyed by source path and file metadata. Exact one- and two-character postings cover queries shorter than an FTS trigram. The search sidecar stores bounded heading projections from the shared work-model worker and sparse offsets for bounded heading excerpts; it does not parse Markdown. Search content and headings use the shared Markdown comment projection, and the disposable sidecar keeps removed source ranges only to project bounded excerpts. Content excerpts use sparse normalized-to-source offsets and bounded reads from the Markdown source. The separate JSON metadata cache has an integrity checksum; invalid cache data is discarded and rebuilt from disk. Both indexes remain derived: cache-open or capacity failures fall back to Markdown, and evicted works are source-scanned so cache state cannot change results. Source writes invalidate the corresponding cache entry through a small sidecar marker, so a process restart cannot reuse stale metadata when the filesystem exposes coarse timestamps.

Rails materializes comment-projected search fields and source ranges, document-link tokens, preview warnings, and lineage-card fragments from Markdown on save/backfill. PostgreSQL uses those fields with indexed full-text candidate acceleration; SQLite uses the same normalized fields and ranking rules. Incomplete comment projections suppress source-derived body, heading, and portable-alias search. Library and backlink reads consume the materialized metadata instead of parsing every work through MiniRacer.

Visual projection editing is bounded to logical source blocks of at most 128 Ki code units. Larger blocks remain readable in Visual mode but are read-only there and must be edited in Source mode; this keeps caret and input mapping work bounded independently of total document size. Presentation lineage thumbnails are rendered into derived Work metadata during save/backfill, so loading the library does not invoke MiniRacer once per slide block.

## Web trust boundaries

Imported work packages, media uploads, and Python code blocks are untrusted input. The Rails importer checks archive size, entry count, expansion ratio, central-directory metadata, JSON input sizes, and manifest collection limits before writes, then extracts through bounded chunks. Imported media types come from file bytes; manifest MIME values are ignored. Only allowlisted raster images and MP4 video may be served inline through scoped work routes; generic Active Storage routes stay disabled. Every work-media response uses `nosniff` and a sandbox policy, and non-allowlisted media is an octet-stream attachment.

Rails responses use a nonce-based Content Security Policy. Propshaft exposes built package `dist/` output only; package source, tests, and build scripts are not web assets. Untrusted Python blocks remain idle when a work is rendered; execution requires an explicit Run action. On the web, Python runs in a sandboxed opaque-origin frame that brokers work to a dedicated worker through validated messages; the worker must confirm it inherited the opaque origin. Web Python input is limited to 1 MB and execution to 10 seconds. Captured Python output is limited to 20,000 characters per frame and 600,000 characters per result before it leaves the worker. The browser host does not impose a hard Python memory quota, so explicitly run code can allocate memory before the execution timeout or output limits apply. Python SVG figures are displayed as image blobs so they cannot become active document markup. If browser worker isolation cannot start, the host reports an execution error instead of running Python on the page thread.

## Code map

| Path | Owns |
|---|---|
| apps/web/app/controllers, apps/web/app/models, apps/web/app/services, apps/web/app/lib | Rails request handling, persistence, domain services, and server-side integrations |
| apps/web/app/views, apps/web/app/javascript, apps/web/app/assets | Web-only pages and shells, thin web host adapters (`controllers/`, `host/`), shared styles, and desktop host template |
| apps/web/app/lib/source, packages/work-model, packages/renderer | Rails renderer bridge, shared Work semantics, and shared Markdown-to-HTML projection |
| packages/client | Host-neutral interactive UI (React): the sole owner of library, settings, source/visual editor, slide overview, presentation, graph, and export UI, mounted by both hosts via `mountElef` with a host adapter |
| packages/editor-runtime | Shared Stimulus editor shell (controllers and editor `lib`), consumed through its narrowed boot API (`registerEditorRuntime`, `mountEditorHosts`, editor host seams, mount tokens); strict TypeScript |
| apps/web/config/routes.rb, apps/web/config/importmap.rb, apps/web/db/ | Web routes, frontend pins, and Rails database schema/migrations |
| crates/local-store | Tauri-independent work folder discovery, manifests, safe writes, media, and .elef archives |
| apps/desktop/src-tauri | Tauri commands, capability boundary, native menu/window integration, and application lifecycle |
| apps/desktop/frontend/src | Desktop file-library application plus Tauri bootstrap and native adapters for file-library commands, editor transport, media, lifecycle, and updates |
| apps/cli, bin/elef | Pure-Node CLI host (`check`, `render`, `init`, `add-asset`, `syntax`) consuming `@elef/work-model`, `@elef/renderer`, and Rails-owned stylesheets without browser or database dependencies |
| apps/web/test/e2e/scenarios | Shared user flows run by the Playwright web runner and WebdriverIO Tauri runner |
| apps/web/test/ | Rails model, service, request, JavaScript, architecture, and browser system tests |
| .github/workflows | CI, desktop release packaging, and deployment automation |

`apps/desktop/frontend/build.mjs` resolves `@elef/editor-runtime` (and the `@elef/client` bundle) as workspace packages, packages `apps/web/app/views/desktop_host.html` and Rails-owned styles, and copies `packages/editor-runtime/dist/composed_renderer.js`, which composes the bare renderer built by `packages/renderer/build.mjs` with shared Work semantics. Tauri's configured dev and build hooks use that same frontend build. No Rails server is started by the desktop shell. The current repository-Dev and Stable outputs are a temporary feature gate, not a general profile API; their existing build selection keeps the deferred slices out of Stable while those features remain unshipped. Rust declares its production commands once in `apps/desktop/src-tauri/build.rs` and appends only the commands required by the current desktop-dev, WebDriver, and target-OS gates. When a gated command graduates, move it into the core list and remove its gate. `apps/desktop/scripts/check_architecture.py` checks the core command list, all runtime handler cells, and capabilities. Package `dist` files are build outputs, never committed — every lane and checkout builds them first (see [Environment](development.md#environment)).

The shared application calls named library services. The desktop entry creates one Tauri command client and injects it into library, editor, media, authoring, export, diagnostic, and update adapters; Tauri command names and IPC stay inside `apps/desktop/frontend/src`. The editor transport adapter alone owns source `base_hash` state. Rails-owned frontend code does not invoke Tauri commands.

The desktop media adapter owns its preview, upload, and work-asset URL schemes and injects a fetch callback into the shared editor runtime. Rails injects its `ensureMediaPersisted` callback and upload-header provider from `apps/web/app/javascript/host/rails-media-persistence.js`; that adapter owns form submission, CSRF, and new-work URL updates. The shared editor runtime receives the upload headers through its host seam and never reads Rails form or CSRF DOM. The webview's global `fetch` is never replaced, shared frontend modules receive desktop URLs as opaque values, and Rails-owned JavaScript does not name desktop protocols.

apps/web/app/views/desktop_host.html is a static desktop host shell consumed by the build, not a Rails response. Shared editor, library, and graph behavior lives in `packages/client`; shared styles live in Rails-owned `apps/web/app/assets`.

Both hosts mount the same `packages/client` bundle for library, settings, and editor UI: Rails through a Stimulus controller with the HTTP host adapter, desktop through `apps/desktop/frontend/src/file-library/application.ts` with the Tauri host adapter. The editor shell and editor host seams stay in `packages/editor-runtime`; desktop file-library orchestration and print delivery stay in the desktop frontend. Host differences (routes vs in-app views, native dialogs, server templates) ride the documented mount seams. When the library is shown beside an editor, the host supplies live sidebar visibility so the client can delegate Cmd/Ctrl+B to the host without inspecting host DOM or identity (boundary R9).

Desktop DOM access is limited to host shell mounting and feature flags, print delivery, and detached export preparation. `LibraryApp` receives sidebar state through its mount props and does not inspect the desktop document; the desktop ownership checker lists each permitted host DOM module explicitly.

Rails document and presentation partials render read-only views. The interactive editor projection is installed by `packages/editor-runtime`; Rails does not keep a second server-rendered editable projection.

## Packages

Each package exists for exactly one reason; anything else is a module inside its owner.

| Package | One-sentence justification |
|---|---|
| packages/contracts | Single frozen vocabulary both hosts and every package import, so cross-boundary names cannot drift. |
| packages/work-model | Single pure implementation of Work semantics, so structure rules never fork between hosts. |
| packages/renderer | Single deterministic Markdown-to-HTML projection, so both hosts render identical output. |
| packages/client | Single host-neutral interactive UI mounted by both hosts, so product workflows are written once. |
| packages/editor-runtime | Single shared Stimulus editor shell consumed through one boot API, so neither host keeps editor controllers. |
| crates/local-store | Single Tauri-independent work-folder-storage core, so desktop persistence is testable without the native shell. |

`apps/desktop/frontend` and `apps/desktop/e2e` carry a `package.json` as host-owned build/test tooling with one consumer each; they are not architectural packages and need no justification.

A new package, crate, or top-level directory must pass this admission test in writing before it is created; otherwise the code is a module inside its semantic owner:

1. It owns exactly one reason that no existing package owns, stated in one sentence for the table above.
2. It is consumed through a narrowed public entry point (no subpath imports into its internals).
3. Its dependency direction fits the one-way order in [Dependency rules](#dependency-rules) with no new upward import.
4. Size, importance, symmetry, or hypothetical reuse are not drivers; a second consumer does not by itself justify a package.

## Dependency rules

These hold everywhere and are machine-checked (`tooling/check_boundaries.py`, `apps/web/script/check_frontend_ownership.py`):

- imports point one way: contracts ← client, work-model ← renderer ← client ← editor-runtime ← hosts (editor-runtime additionally imports work-model and renderer directly); the renderer stays bare, and editor-runtime composes it with editor chrome in `src/composed_renderer.ts`;
- `contracts` is dependency-free and frozen; `work-model` is pure (no DOM, no I/O, no host), uses pure `@lezer/markdown` for CommonMark/GFM comment and structure syntax, and receives `markdown-it` tokens through an injected parser interface; `renderer` owns the `markdown-it` instance and its configuration;
- `local-store` never touches Tauri; Tauri commands stay inside `apps/desktop/frontend/src` adapters;
- Rails code never imports desktop files or Tauri APIs; desktop code never imports Rails-host JavaScript; the desktop never duplicates shareable views, styles, controllers, or workflows;
- no package reaches into another package's internals (public entry points only);
- Work syntax semantics are interpreted exactly once, in `work-model` (rule R8); `work-model` uses pure `@lezer/markdown` for comment/structure scanning while `renderer` owns `markdown-it` and supplies tokens to Work-model Art and structure analysis; math delimiters and opaque-span scanning live in `src/math_source.ts`, shared by the reader and editing projections;
- `editor-runtime` is a narrowed boot API: other packages never import it, and no host importer names a subpath beyond its exports (rule R12);
- TypeScript lives in shared packages and the desktop application seam (ADR-011); Rails-host code remains JavaScript. Host JavaScript stays thin glue, typed at the seams through contract ports and package APIs. Host code that grows real logic moves to its owning package instead of being converted in place;
- source writes are atomic with fingerprint checks; see the [desktop data format](desktop/data-format.md) and [ADR-008](desktop/adr/008-safe-writes-and-conflict-detection.md).

## State ownership

Each mutable state has exactly one owner; anything else reads it through that owner.

| State | Owner |
|---|---|
| Work semantics and structure | `packages/work-model` |
| Projection and derived HTML | `packages/renderer` |
| Cursor, selection, undo | the editor (client feature slice) |
| Shared projection caret, reveal, selection, and map shifting | `ProjectionEditorCore` (`packages/client/src/session`) |
| Navigation and current work | `packages/client` application shell |
| Save lifecycle and conflict flow | `WorkSession` (`packages/client/src/session`) |
| Web persistence, auth, sessions | Rails + PostgreSQL (`apps/web`) |
| Local persistence, history, archives | `crates/local-store` + filesystem |
| Native lifecycle, updater, windows | desktop host (`apps/desktop`) |

`@elef/contracts` owns the host-neutral `WorkSession` lifecycle and its
`WorkSnapshot` notifications. File-backed hosts may set `sourceFile`; a
`removed` notification means the backing source disappeared while the current
editor text remains available for recovery. Session implementations serialize
flush writes, coalesce requests covered by the same text snapshot, and report
typed failures while isolating disposed subscribers. Local edit methods return
promises so editor adapters can apply changes asynchronously; callers await an
edit before using its resulting text. `hasPendingEditorEdits` and
`waitForPendingEdits()` expose the editor-adapter barrier to hosts; a flush
also waits for edits already in flight before selecting its snapshot. A flush
result describes the snapshot handled by its persistence attempt; newer edits
can leave the session dirty.
Web recovery drafts are browser-local and owned by the Rails autosave host.
Same-key writes, deletes, and final restore checks use the browser Web Locks
API when available. Without it, localStorage uses per-context ticket slots
that expire with their leases; if localStorage is unavailable or cannot claim
a slot, an IndexedDB lock is checked in the same transaction as each mutation.
IndexedDB-locked mutations stay in IndexedDB. Mutations fail closed if no safe
storage path can be established. Operations reserve a per-key sequence before waiting for the
draft mutation lock. A Rails-owned SharedWorker is the preferred source. When
it is unavailable, the host uses a localStorage sequence under cross-context
coordination or an IndexedDB sequence when that database is already open. If
none of those sources can order the request at that point, its order is marked
incomparable; successful-submit cleanup treats it as pre-submit. The SharedWorker
stores a monotonically increasing worker epoch in IndexedDB and reserves each
per-key sequence from the same durable IndexedDB counter used by host fallback,
so a timeout or restart can update a live draft without comparing clocks across
browsing contexts. The worker's reservation timestamp travels with its response;
the host never refreshes an old reservation when a delayed reply arrives. If a
legacy localStorage order is still attached to a draft, the host continues that
counter until the draft moves on; otherwise SharedWorker and IndexedDB fallback
share the durable sequence.
Generationless localStorage orders from older drafts advance from their retained
per-key counter during migration. SharedWorker generation mismatches remain
incomparable for deletion fences, so a restarted worker cannot cross a prior
submit or deletion tombstone. Operation ordering never compares clocks from
separate browsing contexts. A post-submit write with no comparable sequence can
therefore be discarded in this uncommon fallback case; a later edit with a
comparable sequence after the submit fence is retained.
Content-free deletion tombstones preserve the durable per-key storage
high-water mark across deletion and recreation. Request times are compared
separately from that storage version, so synthetic version
increments do not make a later request look stale. New-work drafts use a
per-tab session token, with a `window.name` fallback that keeps the key
tab-scoped across reloads when session storage is blocked. Drafts under the
older shared new-work key are offered for explicit recovery into the current
tab and are never restored automatically. An explicit recovery attempt blocks
form input and submission while it is in progress; failure restores input. A
failed or skipped copy leaves the shared source available, while expired
records are retired by version-checked TTL cleanup. The legacy source is
retired only after application under the tab-draft lock; an interrupted or
skipped restore leaves the source available. Disconnect cleanup returns while
pending recovery work settles, and IndexedDB closure is deferred until that
work finishes. Captured recovery writes finish across reconnects; restoration
waits for pending same-key work and revalidates the stored record under the
cross-context lock after editor readiness, using a form snapshot captured
before it waits for pending work.
Successful form cleanup reserves an operation fence at submit time. Comparable
operation sequences decide whether a write began before or after that fence.
When a new-work fence is older than seven days, cleanup falls back to the
captured request cutoff and separate per-backend stored-version boundaries;
ambiguous same-time drafts are preserved. Legacy records without an order also
use those captured cutoffs. A tombstone in one backend does not
hide a surviving draft in the other. Ordinary draft deletion also reserves its
operation order before the mutation lock, so delayed earlier work stays fenced.
Expired lock slots are removed after their lease. Tab-scoped new-work
tombstones and their per-backend sequence counters expire after seven idle
days under the per-key lock. Reservations carry their own
update time, and pruning also takes the per-key reservation lock before
removing localStorage counters. This preserves an order already reserved by a
writer waiting for the mutation lock. A new-work operation whose reserved
order is more than seven days old is rejected before commit, so a suspended
tab cannot write after its sequence metadata is pruned. An expired tombstone
stays with any recently reserved counter until that counter has been idle for
seven days.
IndexedDB counters and their tombstones are checked and removed in the same
transaction. Legacy counters without update times receive one full recovery
lifetime before they can be removed. A newer tombstone or live record in either
backend keeps the local ordering metadata. Older tombstones without
`deletedAt` use their stored update version for that age check. Pruning is
retried when either store cannot be checked safely.
Persisted-work tombstones and their sequence counters remain as durable
deletion fences.
Before a destructive final flush, hosts block new editor edits, await edits
already started, flush, and keep input blocked through disposal; a clean status
alone does not mean the editor is quiescent. A queued flush for a newer edit
generation re-reads the host snapshot after a conflict and writes only when the
stored baseline is compatible.
Status: `packages/client/test/work-session.test.ts` and
`packages/client/test/port-session.test.ts` cover editor-write settling and
queued-conflict retries; Rails submit/disconnect ordering is covered by
`apps/web/test/javascript/autosave_controller.test.mjs`; desktop close and
active-work deletion guards are covered by
`apps/desktop/frontend/tests/close-flow.test.js` and
`apps/desktop/frontend/tests/delete-active-work.test.ts`.
The editor runtime's `PrintFreezeListeners` owns browser print and interaction
recovery listeners; preview and pagination controllers retain their separate
post-unfreeze refresh policies.

Stimulus targets and values are declared on their owning controllers. DOM
bridges between the editor engine, visual editors, preview, and pagination use
explicit capability handles in the client and editor-runtime type declarations.

## Change routing

Ask "which row owns the state or behavior?" and put the change there; add a host adapter only when a concrete platform capability differs.

- **New Work syntax** (a directive, position rule, or boundary): `packages/work-model` (semantics + tests), `packages/renderer` (projection), interactive hosts and `apps/cli` inherit through public package exports; never in a host or a host adapter.
- **New editor behavior** (a command, palette, or shortcut): `packages/client` feature slice behind the editor seam; the web Stimulus adapter and the Tauri adapter only mount it.
- **New native capability** (a dialog, menu, or filesystem picker): `apps/desktop/frontend/src` adapter + Tauri command, capability-declared; the client receives values, never Tauri APIs.
- **Web-only page or admin surface**: `apps/web/app/` (controller + view); shared styling only from `apps/web/app/assets`.

## Important contracts

- Work folder layout, source selection, manifests, library settings, and archive contents: [desktop data format](desktop/data-format.md).
- Transfer and archive cardinality: [desktop data format](desktop/data-format.md#elef-archive).
- Persisted-format version rules and archive layout: [desktop data format](desktop/data-format.md); work manifest schema with frozen fixtures: [spec/](../spec/work-manifest.schema.json).
- Desktop request-to-command mapping and host adapters: [transport adapter](../apps/desktop/frontend/src/transport-adapter.js) (boundary rules in its header comment).
- Tauri capabilities, content security policy, path handling, and untrusted content: [desktop data format](desktop/data-format.md#trust-boundary).
- Architecture decisions and their status: [desktop ADR index](desktop/adr/README.md).
- Product principles: [Elef Doctrine](../ELEF-DOCTRINE.md).

## Verification homes

- `spec/` owns the frozen persisted-format law: the work-manifest schema plus fixtures, checked by `tooling/check_spec.py` (a deliberately small validator — its header names the supported subset).
- `packages/contracts` owns the TypeScript host/port signatures, pinned at compile time by its types test; it performs no runtime validation.
- Renderer-output and host-port behavior contracts live as executable proof in `tests/` (e.g. `apps/web/test/javascript/fixtures/renderer-outputs.json` plus the renderer suites that read it) and `tooling/` (boundary/ownership checkers), not in `spec/`.
- `tests/` owns cross-owner executable proof; single-owner tests live next to the code they cover.
- `tooling/` owns repo-run scripts and release operations.

Boundary rule: no prose in `spec/` unless a checker reads it; nothing in `tests/` that doesn't run. Normative prose lives in `docs/` with its enforcer named in a `Status:` header line.
