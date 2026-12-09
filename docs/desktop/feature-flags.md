# Desktop feature flags

Reach for when: touching revisions, lineage, or the desktop flag register.

This small register records the deferred desktop features. The architecture checker reads these rows and verifies that both desktop defaults stay off; it is not a release roadmap.

| Flag | Desktop | Web | Removal condition |
|---|---|---|---|
| `ELEF_ENABLE_REVISIONS` | off | on | Ship the shared revisions flow on desktop or remove the feature from the web app |
| `ELEF_ENABLE_LINEAGE` | off | on | Ship the shared lineage flow on desktop or remove the feature from the web app |

The defaults are defined in [feature_flags.ts](../../apps/desktop/frontend/src/file-library/feature_flags.ts). The CI contract is in [check_architecture.py](../../apps/desktop/scripts/check_architecture.py). Update this table, the desktop frontend flags, and scenario coverage together when the product decision changes.

## Temporary Dev and Stable gate

The repository-Dev and Stable build split is a temporary feature gate while revisions, lineage, and other deferred slices remain unavailable on desktop. It is not a permanent profile registry. The Rust production command base is declared once as `CORE_COMMANDS` in [build.rs](../../apps/desktop/src-tauri/build.rs); build-time conditions append only the Dev graph command, platform updater command, and WebDriver fixture command when each is required. When one of those features graduates, move its command into `CORE_COMMANDS` and delete its gate and corresponding Stable exclusion. The architecture check verifies the core command list, runtime handlers, and Tauri capabilities together.
