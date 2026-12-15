# Development and testing

Reach for when: setting up, choosing a check tier, or running the web/desktop suites.

Use the smallest check that covers a change, then run the shared web/desktop flow when product behavior is shared. Keep test data disposable.

## Environment

The repository uses Ruby 3.4 (apps/web/.ruby-version), Rails 8.1, Node 22 in CI, and stable Rust for Tauri. apps/web/config/database.yml defaults Rails to PostgreSQL. PR CI runs the full Rails suite on PostgreSQL and SQLite, plus desktop E2E database jobs with ELEF_USE_SQLITE=1; SQLite is never the desktop store.

In Andres's Omarchy checkout, https://127.0.0.1:3000/ is the owner's interactive preview. Automated tests and browser harnesses use isolated test environments and disposable data; never target this server. Do not start a second Rails server, restart the owner's server or change its port. If the endpoint is down, diagnose the existing proxy, Rails, and database setup read-only. See [AGENTS.md](../AGENTS.md) for the agent-specific environment rules.

To test a merged change on the Mac mini, follow the [Mac mini deployment runbook](mac-mini-deployment.md#automatic-deployment) and use its development URL. The watcher deploys only a commit approved by PR CI; an open feature branch does not change the dev instance.

For a separate local Rails environment, install dependencies and prepare the configured database:

~~~sh
npm ci
npm run build:packages
cd apps/web
bundle install
bin/rails db:prepare
bin/rails tailwindcss:build
~~~

apps/web/bin/dev starts Rails plus the Tailwind watcher and defaults to port 3000. Use it only in an isolated environment where that port is free; it does not provide the Omarchy checkout's configured HTTPS endpoint. Development database variables are PGDATABASE, PGUSER, PGPASSWORD, PGHOST, and PGPORT. Test uses PGTESTDATABASE; never point tests at personal or production data.

The desktop app loads a built static frontend and does not need the Rails server. Install its packages and launch it with:

~~~sh
npm ci --prefix apps/desktop/frontend
npm run tauri:dev --prefix apps/desktop/frontend
~~~

The Tauri configuration runs the shared frontend build before dev and production launches. After changing shared frontend sources, the running desktop app must be relaunched to load the rebuilt bundle.

## Testing built desktop artifacts

Built artifacts install without the dev harness. On Linux, make the AppImage executable and launch it; if FUSE is unavailable, install the distribution's FUSE 2 compatibility package (`fuse2` on Arch) or fall back to `./Elef.AppImage --appimage-extract-and-run`. On macOS, the unsigned test build trips Gatekeeper on first launch; use the per-app Open Anyway exception in System Settings → Privacy & Security only for a build from a trusted source. If macOS reports the app damaged or containing malware, stop and rebuild rather than excepting it.

Tagging and publishing a release (draft → publish, Gate A, emergency block) is documented in [Desktop release operations](desktop/release-operations.md); installing and using a published release is documented in [Install and use Elef Desktop](desktop/install-and-use.md).

## Check tiers

`bin/check` is the canonical entry point. Tiers nest: each tier runs everything below it plus its own scope.

| Tier | Command | Covers |
|---|---|---|
| quick | `bin/check quick` | shared package builds, JS/package unit suites, ownership/boundary/spec/CI-planner checkers, local-store tests (3 min ceiling) |
| affected | `bin/check affected` | quick + bundle rebuilds, Rails unit subset, adapter conformance, frontend build, Tauri arch checker, fmt/clippy, Rust workspace tests (7 min ceiling) |
| all | `bin/check all` | affected + full Rails unit (PostgreSQL + SQLite) + Rails system + desktop e2e + web e2e + native benchmark (~18 min, ceiling 45 min) |

PR CI distributes the affected-tier coverage across its required lanes: `desktop-fast` runs every command from `bin/check quick` once in resource-bounded parallel lanes and enforces the same three-minute ceiling; `test` runs the full PostgreSQL Rails suite; `sqlite-test` runs the full SQLite Rails suite and Rails-backed conformance; `system-test` runs Rails-backed conformance on PostgreSQL; and `desktop` runs frontend profile builds plus Rust formatting, lint, feature check, and workspace tests. The required `affected` job aggregates these lane results and fails unless every lane passes. This avoids replaying their work serially while preserving the full check set and both Rails adapters. Run `bin/check affected` locally before handoff; its seven-minute ceiling and command list remain unchanged.

Rails suites need ambient `PGPASSWORD` for the local PostgreSQL test database (same as CI). Browser suites need a graphical harness (`dbus-run-session`, `xvfb-run`, `openbox`, all installed in dev/CI) and /tmp headroom: the client and browser suites stage tens of MB under `/tmp/elef-*`; package test runners remove those temporary bundles on normal exit. A force-killed process can still leave stale entries, so on `ENOSPC` clear stale `elef-*` entries and retry before concluding anything is broken. Keep browser automation headless and run suites one at a time on small machines.

## Fast checks

| Change | First check |
|---|---|
| Rails-owned JavaScript (host adapters, web-only behavior) | npm run test:javascript |
| Host-neutral client UI or behavior | npm run typecheck --prefix packages/client, then npm test --prefix packages/client |
| Shared Stimulus editor shell (`packages/editor-runtime`) | npm run typecheck --prefix packages/editor-runtime, then npm run test:javascript --prefix packages/editor-runtime |
| Pure Work semantics or transforms | npm run typecheck --prefix packages/work-model, then npm test --prefix packages/work-model |
| Desktop transport/native frontend adapter | npm run typecheck --prefix apps/desktop/frontend, then npm test --prefix apps/desktop/frontend |
| E2E harness helpers | npm run test:unit --prefix apps/desktop/e2e |
| Rust work folder storage or archive behavior | cargo test --manifest-path Cargo.toml -p local-store --locked |
| Elef CLI (`apps/cli`, `./bin/elef`) | npm run build --prefix apps/cli && ./node_modules/.bin/tsc --noEmit -p apps/cli/tsconfig.json && npm test --prefix apps/cli |
| Rails model, service, controller, or request behavior | bin/rails test test/path_to_focused_test.rb (from apps/web/) |
| Renderer implementation | npm run typecheck --prefix packages/renderer, then npm run renderer:build, then npm run test:javascript |

Run Rails `bin/*` commands from `apps/web/`; rake tasks resolve the Rakefile from the working directory.

Before handing off shared or native changes, also run the relevant build and boundary checks:

~~~sh
npm run build --prefix apps/desktop/frontend
python3 apps/web/script/check_frontend_ownership.py
python3 apps/desktop/scripts/check_architecture.py
cargo fmt --manifest-path Cargo.toml --all -- --check
cargo clippy --manifest-path Cargo.toml --workspace --all-targets -- -D warnings
~~~

Package TypeScript holds the strictest bar: `strict` + `exactOptionalPropertyTypes` + `noUncheckedIndexedAccess` (see `tsconfig.base.json`). Run the owning package's `typecheck` script for every package you touch — the `npm test` runners bundle with esbuild and do not typecheck. `bin/check quick` runs the typecheck for every TypeScript package (contracts, client, work-model, renderer, editor-runtime). Contortion guard: write explicit narrowing guards instead of `!` assertions; a per-file documented relaxation needs a recorded justification and stays the exception, never the pattern.

## Web and desktop parity

The user-flow definitions live once in `apps/web/test/e2e/scenarios/` with the Rails test suite. Playwright and WebdriverIO adapters under `apps/desktop/e2e/` run those flows against Rails and the real Tauri binary. The runners differ because the Tauri driver uses WebDriver, but the scenarios and expected behavior are shared.

The full local parity envelope is `bin/check all`, which runs the e2e harness plus every suite below it. The harness itself (`npm test --prefix apps/desktop/e2e`) seeds disposable Rails test records and a temporary desktop library, then runs web and native desktop scenarios, including offline and update paths; run it directly when iterating on e2e behavior only. Its Rails test server uses port 3000; do not run this harness while the user's development server occupies that port. CI runs the native matrix on Linux and macOS. A unit test, frontend bundle, or browser-only run does not establish native WebKit behavior.

For Rails browser workflows, run a focused system test first, then the suite as needed:

~~~sh
bin/rails test test/system/path_to_test.rb
bin/rails test test/system
~~~

Rails system tests use Selenium in headless mode. Keep browser automation headless. Distinguish DOM assertions from reproducing the user's exact state and from visual verification based on an inspected screenshot.

## Generated assets and review

The client, editor-runtime, and desktop frontend test runners bundle their source with esbuild before running `node:test`, so they prove current code rather than the last build. Shared editor controller and helper tests live in `packages/editor-runtime/test`; its native runner resolves shared Work-model source directly and uses explicit Stimulus and KaTeX fixtures where those dependencies are outside the behavior under test. Rails-owned controller tests and cross-owner host composition tests live in `apps/web/test/javascript`; `shared/test_module_loader.mjs` bundles the untouched host or package source with explicit fixture aliases into a temporary file. `controller_logic.test.mjs` stays at the web layer because it verifies Rails Stimulus composition and shared controller contracts together; package behavior also has source-level coverage in native runners. The explicit smoke lane still consumes shipped bundles and needs them built: the `composed_renderer` bundle suites (`renderer_fixtures`, `renderer_alignment_grammar`), any suite importing a package-entry subpath (`@elef/*/test-internals`, `@elef/client`, `@elef/work-model/*`, `@elef/renderer`), and the desktop e2e lane. `dist/` bundles are never committed. Both `bin/check quick` and `bin/check affected` build every shared package before running consumers, so a clean checkout and stale ignored output have the same behavior:

~~~sh
npm run build:packages
(cd apps/web && bin/rails tailwindcss:build)
git diff -- apps/web/app/assets/builds/tailwind.css
~~~

Build order is topological in one pass (`npm run build:packages`: work-model, then renderer, then client, then editor-runtime), so always call it whole and never reorder or split its steps. Committing a bundle to "fix" a missing-file failure reintroduces the merge-conflict treadmill — rebuild instead.

## PR evidence rule

Every pull request must let a reviewer verify the change in one pass: what
changed and why, before/after screenshots cropped to the specific changed
parts, hosted as GitHub attachments or on the separate `pr-screenshot-assets`
branch. Never commit PR evidence screenshots into a feature branch destined
for `dev` or `main`; PR hygiene checks the hosted URLs and changed file paths.
Exact validation commands with
results, the full adversarial-review trace until acceptance, parity across
web/desktop/macOS, and known gaps. The form is
`.github/pull_request_template.md`; `tooling/check_pr_description.rb` (PR
hygiene) enforces the required sections. Report only checks that actually
ran — an unrun check is never written as passing. Branch names use a
Conventional Commits type prefix (`feat/`, `fix/`, `build/`, `chore/`,
`ci/`, `docs/`, `style/`, `refactor/`, `perf/`, `test/`, `revert/`) plus a
description; PR hygiene derives the PR title from the branch name.

CI rebuilds the shared bundles before consuming them (they are never committed), checks the one-way frontend ownership and Tauri capability/CSP contracts, runs Rails tests with PostgreSQL and SQLite, runs Rails system tests, and builds/tests desktop on Linux and macOS. The lane design (quick, shadow plan, slow, nightly), the dev shepherd loop, and the manual promotion path live in [CI operations](ci-operations.md). Re-run the smallest relevant check after the final edit; report the exact tier and platform actually exercised.
