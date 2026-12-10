#!/usr/bin/env python3
"""Enforce host boundary ownership: Rails owns app source, shared product code
lives in neutral packages, and neither host imports the other's files."""

import hashlib
import json
import os
import re
import subprocess
import sys
from collections import Counter
from pathlib import Path


ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))
sys.dont_write_bytecode = True
from tooling.check_results import CheckResults, application_stylesheet_sources

check_results = CheckResults("Frontend ownership checks")
check = check_results.require

SHARED_RAILS_PATHS = ("apps/web/app", "apps/web/bin", "apps/web/config", "apps/web/lib", "apps/web/script")
DESKTOP_SOURCE_REFERENCE = re.compile(r"apps/desktop/")
MODULE_SPECIFIER = re.compile(r"(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)[\"']([^\"']+)[\"']")
FRONTEND_MODULE_EXTENSIONS = {".js", ".mjs", ".cjs", ".ts", ".mts", ".jsx", ".tsx"}
DESKTOP_DOM_ACCESS = re.compile(
    r"document\.(?:querySelector|getElementById|createElement|body|documentElement)"
    r"|\.textContent|\.innerHTML|\.classList|\.querySelector"
)
checker = Path(__file__).resolve()


def frontend_modules(root):
    return [
        path for path in root.rglob("*")
        if path.is_file() and path.suffix in FRONTEND_MODULE_EXTENSIONS
    ]


def classify_desktop_dom_sources(sources):
    return {
        name
        for name, source in sources.items()
        if Path(name).suffix in FRONTEND_MODULE_EXTENSIONS
        and DESKTOP_DOM_ACCESS.search("\n".join(line for line in source.splitlines() if not line.lstrip().startswith("//")))
    }


def desktop_dom_violations(sources, allowed):
    return classify_desktop_dom_sources(sources) - set(allowed)


dom_fixture_sources = {
    "fixture-adapter.tsx": 'document.getElementById("editor")',
    "fixture-common.cjs": 'document.getElementById("toolbar")',
    "file-library/application.ts": 'document.getElementById("host")',
}
check(
    desktop_dom_violations(dom_fixture_sources, {"file-library/application.ts"}) == {"fixture-adapter.tsx", "fixture-common.cjs"},
    lambda: 'desktop DOM ownership matcher must discover supported module extensions, catch getElementById, and accept allowlisted host-shell modules',
)

violations = []
for directory in SHARED_RAILS_PATHS:
    for path in (ROOT / directory).rglob("*"):
        if not path.is_file() or path == checker:
            continue
        try:
            contents = path.read_text()
        except (UnicodeDecodeError, OSError):
            continue
        if DESKTOP_SOURCE_REFERENCE.search(contents):
            violations.append(path.relative_to(ROOT).as_posix())

check(not violations, lambda: 'Rails-owned source, build scripts, and tests must not depend on desktop files: ' + ', '.join(violations))

app_frontend = ROOT / "apps" / "web" / "app" / "javascript"
desktop_root = (ROOT / "apps" / "desktop").resolve()

# Desktop packages the canonical host template and styles from app/. Do not
# allow a second authored view or stylesheet to appear under apps/desktop/, even if
# its JavaScript happens to import shared modules. Native menus and dialogs
# are implemented with Tauri APIs and do not need frontend markup or CSS.
desktop_ui_extensions = {
    ".html", ".htm", ".css", ".scss", ".sass", ".less",
    ".jsx", ".tsx", ".vue", ".svelte",
}
generated_directories = {"node_modules", "dist", "dist-dev", "dist-e2e", "dist-e2e-stable", "target"}
desktop_ui_files = []
for directory, subdirectories, filenames in os.walk(desktop_root):
    subdirectories[:] = [name for name in subdirectories if name not in generated_directories]
    for filename in filenames:
        path = Path(directory) / filename
        if path.suffix.lower() in desktop_ui_extensions:
            desktop_ui_files.append(path.relative_to(ROOT).as_posix())
check(
    not desktop_ui_files,
    lambda: 'Desktop must consume Rails-owned UI markup and styles; move authored UI files under apps/web/app/: ' + ', '.join(sorted(desktop_ui_files))
)

# Permanent no-host→host tripwire (Phase 12 DO-8, ADR-011): the Stimulus
# editor shell moved to packages/editor-runtime, consumed through its narrowed
# boot API. Desktop frontend sources must never import Rails-host JavaScript
# again, and the retired transitional alias schemes (#elef/*, bare
# controllers/* and lib/*) must stay deleted. Asset packaging (host template,
# stylesheets, registry JSON) is not a module import and stays allowed.
retired_specifier_schemes = ("#elef/", "controllers/", "lib/")
desktop_host_import_violations = []
for path in frontend_modules(ROOT / "apps/desktop/frontend/src"):
    for specifier in MODULE_SPECIFIER.findall(path.read_text()):
        if specifier.startswith(retired_specifier_schemes):
            desktop_host_import_violations.append(f"{path.relative_to(ROOT)} uses retired alias {specifier}")
        elif specifier.startswith(("./", "../")):
            target = (path.parent / specifier).resolve()
            probes = [target] if target.suffix else [target.with_suffix(suffix) for suffix in FRONTEND_MODULE_EXTENSIONS]
            for probe in probes:
                if probe.suffix not in FRONTEND_MODULE_EXTENSIONS:
                    continue
                try:
                    probe.relative_to(app_frontend)
                except ValueError:
                    continue
                desktop_host_import_violations.append(f"{path.relative_to(ROOT)} imports host file {specifier}")
                break
check(
    not desktop_host_import_violations,
    lambda: 'Desktop frontend modules must not import Rails-host JavaScript (use @elef/editor-runtime): ' + ', '.join(desktop_host_import_violations)
)

frontend_import_violations = []
for path in frontend_modules(app_frontend):
    source = path.read_text()
    if "@tauri-apps/" in source or "__TAURI__" in source:
        frontend_import_violations.append(f"{path.relative_to(ROOT)} directly uses Tauri APIs")
    for specifier in MODULE_SPECIFIER.findall(source):
        if specifier.startswith(("@tauri-apps/", "desktop/", "/desktop/")):
            frontend_import_violations.append(f"{path.relative_to(ROOT)} imports {specifier}")
        elif specifier.startswith(("./", "../")):
            target = (path.parent / specifier).resolve()
            if target == desktop_root or desktop_root in target.parents:
                frontend_import_violations.append(f"{path.relative_to(ROOT)} imports {specifier}")

check(
    not frontend_import_violations,
    lambda: 'Rails frontend modules must not depend on Tauri or desktop source: ' + ', '.join(frontend_import_violations)
)

app_host_sources = [*frontend_modules(app_frontend), ROOT / "apps/web/app/views/desktop_host.html"]
desktop_protocol_violations = [
    path.relative_to(ROOT).as_posix()
    for path in app_host_sources
    if re.search(r"\belef(?:-preview|-upload|asset|python)://", path.read_text())
]
check(
    not desktop_protocol_violations,
    lambda: 'Desktop media URL schemes must stay in desktop transport adapters: ' + ', '.join(desktop_protocol_violations)
)

build = (ROOT / "apps/desktop/frontend/build.mjs").read_text()
desktop_main = (ROOT / "apps/desktop/frontend/src/main.js").read_text()
desktop_editor_runtime_dev = (ROOT / "apps/desktop/frontend/src/editor-runtime-dev.js").read_text()
desktop_editor_runtime_stable = (ROOT / "apps/desktop/frontend/src/editor-runtime-stable.js").read_text()
tauri_config = json.loads((ROOT / "apps/desktop/src-tauri/tauri.conf.json").read_text())
desktop_scripts = json.loads((ROOT / "apps/desktop/frontend/package.json").read_text())["scripts"]
desktop_application = (ROOT / "apps/desktop/frontend/src/file-library/application.ts").read_text()
editor_media_controller = (ROOT / "packages/editor-runtime/src/controllers/media_controller.ts").read_text()
work_session = (ROOT / "packages/client/src/session/work_session.ts").read_text()
client_library_app = (ROOT / "packages/client/src/features/library/LibraryApp.tsx").read_text()
client_library_card = (ROOT / "packages/client/src/features/library/LibraryCard.tsx").read_text()
client_library_filtering = (ROOT / "packages/client/src/features/library/filtering.ts").read_text()
web_authoring_settings = (ROOT / "apps/web/app/javascript/controllers/client_shell_controller.js").read_text()
client_authoring_dialog = (ROOT / "packages/client/src/features/settings/AuthoringDialog.tsx").read_text()
desktop_shell_styles = (ROOT / "apps/web/app/assets/stylesheets/file_library_host.css").read_text()
desktop_fetch_monkey_patches = [
    path.relative_to(ROOT).as_posix()
    for path in frontend_modules(ROOT / "apps/desktop/frontend/src")
    if re.search(r"\b(?:globalThis|window)\.fetch\s*=", path.read_text())
]
check(
    not desktop_fetch_monkey_patches,
    lambda: 'Desktop transports must receive fetch callbacks instead of replacing the webview global fetch: ' + ', '.join(desktop_fetch_monkey_patches)
)
check(
    'runtimeMediaUploadHeaders(this.application)' in editor_media_controller and 'csrf-token' not in editor_media_controller,
    lambda: 'Rails upload security headers must come from the injected media host seam'
)
shared_styles = application_stylesheet_sources(ROOT)
client_presentation = (ROOT / "packages/client/src/features/presentation/presentation.ts").read_text()
importmap = (ROOT / "apps/web/config/importmap.rb").read_text()
renderer_build = (ROOT / "packages/renderer/build.mjs").read_text()
renderer_sources = (
    ROOT / "packages/renderer/src/renderer.ts",
    ROOT / "packages/editor-runtime/src/composed_renderer.ts",
    ROOT / "packages/work-model/src/document_links.ts",
    ROOT / "packages/work-model/src/document_map.ts",
)
editor_runtime = (ROOT / "packages/editor-runtime/src/lib/editor_runtime.ts").read_text()
math_modules = (
    ROOT / "packages/client/src/features/editor/live_preview.ts",
    ROOT / "packages/editor-runtime/src/controllers/editor_math.ts",
    ROOT / "packages/editor-runtime/src/controllers/editor_markdown.ts",
)

# Rails browser imports resolve through importmap, while desktop esbuild resolves
# the same app-owned modules directly. Walk the Rails controller dependency graph
# so transitive app-owned modules cannot be missing from the importmap.
pending_modules = frontend_modules(app_frontend / "controllers")
visited_modules = set()
frontend_lib_imports = set()
while pending_modules:
    module = pending_modules.pop().resolve()
    if module in visited_modules:
        continue
    visited_modules.add(module)
    for specifier in MODULE_SPECIFIER.findall(module.read_text()):
        if specifier.startswith("lib/"):
            dependency = app_frontend / f"{specifier}.js"
            frontend_lib_imports.add(specifier)
        elif specifier.startswith(("./", "../")):
            dependency = (module.parent / specifier).resolve()
            if dependency.suffix != ".js" or app_frontend / "lib" not in dependency.parents:
                continue
            frontend_lib_imports.add(f"lib/{dependency.relative_to(app_frontend / 'lib').with_suffix('').as_posix()}")
        else:
            continue
        if dependency.is_file():
            pending_modules.append(dependency)

rails_lib_pins = set(re.findall(r'^pin "(lib/[^\"]+)"', importmap, re.MULTILINE))
missing_frontend_imports = sorted(frontend_lib_imports - rails_lib_pins)
check(
    not missing_frontend_imports,
    lambda: 'Every Rails-owned frontend lib import must be pinned in the Rails importmap: ' + ', '.join(missing_frontend_imports)
)
frontend_shared_aliases = {
    specifier
    for path in frontend_modules(app_frontend)
    for specifier in MODULE_SPECIFIER.findall(path.read_text())
    if specifier.startswith("#elef/")
}
rails_shared_alias_pins = set(re.findall(r'^pin "(#elef/[^\"]+)"', importmap, re.MULTILINE))
missing_shared_alias_pins = sorted(frontend_shared_aliases - rails_shared_alias_pins)
check(
    not missing_shared_alias_pins,
    lambda: 'Every shared Elef module alias must be pinned in the Rails importmap: ' + ', '.join(missing_shared_alias_pins)
)
# The composed renderer bundle entry lives in packages/editor-runtime (see
# its build.mjs), outside the served tree: every @elef/* specifier under
# app/javascript is importmap-served and must be pinned.
frontend_package_imports = {
    specifier
    for path in frontend_modules(app_frontend)
    for specifier in MODULE_SPECIFIER.findall(path.read_text())
    if specifier.startswith("@elef/")
}
rails_package_pins = set(re.findall(r'^pin "(@elef/[^\"]+)"', importmap, re.MULTILINE))
# The work-model barrel is browser-loaded through the importmap, which does
# not rewrite relative specifiers: the barrel must use self-referential bare
# imports, and every barrel subpath must be pinned.
work_model_barrel = (ROOT / "packages/work-model/src/index.ts").read_text()
check(
    '"./' not in work_model_barrel and '"../' not in work_model_barrel,
    lambda: 'packages/work-model/src/index.ts must not use relative imports (browser-loaded)'
)
for subpath in ("@elef/work-model/document-map", "@elef/work-model/document-links"):
    check(subpath in rails_package_pins, lambda: f'work-model barrel subpath must be pinned: {subpath}')
missing_package_pins = sorted(frontend_package_imports - rails_package_pins)
check(
    not missing_package_pins,
    lambda: 'Every shared Elef package import must be pinned in the Rails importmap: ' + ', '.join(missing_package_pins)
)

for module in math_modules:
    source = module.read_text()
    # Static import, same-module dynamic import, or the shared lazy loader:
    # all three spellings resolve the one pinned "katex" specifier.
    check(
        re.search('^import katex from "katex"$', source, re.MULTILINE) or re.search('import\\("katex"\\)', source) or re.search('from "\\.\\./lib/katex_loader\\.js"', source),
        lambda: f'{module.relative_to(ROOT)} must import the shared KaTeX module directly'
    )
    check(
        'globalThis.katex' not in source,
        lambda: f'{module.relative_to(ROOT)} must not rely on a KaTeX global initialized by one runtime'
    )
katex_loader = (ROOT / "packages/editor-runtime/src/lib/katex_loader.ts").read_text()
check(
    re.search('import\\("katex"\\)', katex_loader),
    lambda: 'packages/editor-runtime/src/lib/katex_loader.ts must lazily import the shared KaTeX module'
)
check(
    'globalThis.katex' not in katex_loader,
    lambda: 'packages/editor-runtime/src/lib/katex_loader.ts must not rely on a KaTeX global initialized by one runtime'
)
check(
    'loadKatex' not in editor_runtime and 'globalThis.katex' not in editor_runtime,
    lambda: 'Desktop bootstrap must not initialize a KaTeX global that Rails does not provide'
)

check(
    tauri_config['build']['beforeDevCommand']['script'] == tauri_config['build']['beforeBuildCommand'],
    lambda: 'Tauri dev and production launches must build the same shared frontend'
)
check(
    tauri_config['build']['beforeDevCommand']['wait'] is True,
    lambda: 'Tauri dev must wait for the frontend build before loading static assets'
)
check(
    'npm run build' not in desktop_scripts['tauri:dev'],
    lambda: 'The Tauri dev wrapper must use the config hook instead of building twice'
)

# The Rails importmap and desktop bundle must run the same shared editor
# packages. Tauri-only packages stay in the desktop manifest.
desktop_package = json.loads((ROOT / "apps/desktop/frontend/package.json").read_text())
root_package = json.loads((ROOT / "package.json").read_text())
desktop_shared_versions = {
    name: version
    for name, version in desktop_package["dependencies"].items()
    if not name.startswith("@tauri-apps/")
}
rails_pins = {
    name: version
    for name, version in re.findall(
        r'^pin "([^"]+)"(?:,\s*to:\s*"[^"]+")?(?:,\s*preload:\s*false)?\s+#\s*@([0-9][^\s]*)',
        importmap,
        re.MULTILINE,
    )
}
rails_shared_versions = {name: rails_pins.get(name) for name in desktop_shared_versions}
check(
    all(rails_shared_versions.values()),
    lambda: 'Every desktop-shared package must have an explicit version on its Rails importmap pin: ' + ', '.join(sorted((name for name, version in rails_shared_versions.items() if not version)))
)
check(
    rails_shared_versions == desktop_shared_versions,
    lambda: 'Rails importmap and desktop frontend package versions must match: ' + ', '.join((f'{name} Rails={rails_shared_versions[name]} desktop={desktop_shared_versions[name]}' for name in sorted(desktop_shared_versions) if rails_shared_versions.get(name) != desktop_shared_versions[name]))
)
root_katex_version = root_package["devDependencies"].get("katex")
check(
    root_katex_version == desktop_package['dependencies'].get('katex') == rails_pins.get('katex'),
    lambda: 'Rails browser math, the shared renderer, and desktop must use one exact KaTeX package version'
)
check('pin "katex", to: "katex.js"' in importmap, lambda: 'Rails must load the npm KaTeX browser module with a JavaScript MIME type')

def check_same_file(left, right, description):
    left_hash = hashlib.sha256(left.read_bytes()).hexdigest()
    right_hash = hashlib.sha256(right.read_bytes()).hexdigest()
    check(left_hash == right_hash, lambda: f'{description} must be byte-identical ({left} != {right})')


katex_dist = ROOT / "node_modules/katex/dist"
# Propshaft never minifies, so the vendored browser module is the pinned
# npm ESM build minified in place (262K vs 589K). Provenance stays
# mechanical: exact header plus a body byte-identical to the pinned
# esbuild's minification of the pinned npm file.
katex_version = rails_pins.get("katex")
katex_vendor = ROOT / "apps/web/vendor/javascript/katex.js"
expected_katex_header = (
    f"/* KaTeX {katex_version} ESM build (katex.mjs), minified with esbuild "
    "--format=esm --minify. Regenerate: esbuild node_modules/katex/dist/katex.mjs "
    "--format=esm --minify --outfile=apps/web/vendor/javascript/katex.js */\n"
)
katex_vendor_text = katex_vendor.read_text()
check(
    katex_vendor_text.startswith(expected_katex_header),
    lambda: "Rails' browser KaTeX module must carry the exact pinned-version provenance header"
)
esbuild_bin = ROOT / "node_modules/.bin/esbuild"
if esbuild_bin.is_file():
    fresh_katex = subprocess.run(
        [str(esbuild_bin), str(katex_dist / "katex.mjs"), "--format=esm", "--minify"],
        capture_output=True, text=True, check=True, timeout=120,
    ).stdout
    check(
        katex_vendor_text[len(expected_katex_header):] == fresh_katex,
        lambda: "Rails' browser KaTeX module body must be byte-identical to the pinned esbuild's minification of the pinned npm package"
    )
check_same_file(
    ROOT / "apps/web/app/assets/stylesheets/katex/katex.min.css",
    katex_dist / "katex.min.css",
    "Rails' KaTeX stylesheet must match the pinned npm package",
)
rails_katex_fonts = ROOT / "apps/web/app/assets/stylesheets/katex/fonts"
npm_katex_fonts = katex_dist / "fonts"
rails_font_names = {path.name for path in rails_katex_fonts.iterdir() if path.is_file()}
npm_font_names = {path.name for path in npm_katex_fonts.iterdir() if path.is_file()}
check(rails_font_names == npm_font_names, lambda: 'Rails and npm KaTeX font asset sets must match')
for font_name in sorted(rails_font_names & npm_font_names):
    check_same_file(
        rails_katex_fonts / font_name,
        npm_katex_fonts / font_name,
        f"Rails KaTeX font {font_name} must match the pinned npm package",
    )

check(rails_pins.get('mermaid') == '11.17.2', lambda: 'Rails must pin the reviewed vendored Mermaid version')
check('apps/web/vendor/javascript/mermaid.min.js' in build, lambda: "Desktop must package Rails' vendored Mermaid asset")
check(
    'mermaid@11.17.2' in (ROOT / 'apps/web/vendor/javascript/mermaid.min.js').read_text()[:200],
    lambda: 'The shared Mermaid asset must match its versioned Rails importmap pin'
)

# Both runners need the same shared workflow imports and executions. Explicit
# required exports make removing a flow from both adapters fail this check too.
shared_workflows = {
    "appearanceWorkflow",
    "artRenderingWorkflow",
    "authoringSettingsWorkflow",
    "displayMathEnterWorkflow",
    "documentLinkCompletionWorkflow",
    "documentPageAspectRatioWorkflow",
    "documentPageFlowWorkflow",
    "editAndPreviewWorkflow",
    "exportWorkflow",
    "externalEditConflictWorkflow",
    "hostileWorkNeutralizedWorkflow",
    "libraryAndGraphWorkflow",
    "libraryCreateDeleteWorkflow",
    "libraryDeepLinksWorkflow",
    "mathInputWorkflow",
    "presentationModeWorkflow",
    "pythonRenderingWorkflow",
    "richRenderingMediaWorkflow",
    "slidePositionGrammarWorkflow",
    "snippetInsertWorkflow",
    "sourcePreviewScrollWorkflow",
    "sourcePreviewResizeWorkflow",
    "vimRelativeLineNumbersWorkflow",
}
shared_scenario_root = (ROOT / "apps/web/test/e2e/scenarios").resolve()
check(shared_scenario_root.is_dir(), lambda: 'shared web/desktop scenarios must live under apps/web/test/')
check(not (ROOT / 'apps/desktop/e2e/scenarios').exists(), lambda: 'desktop must not own shared scenario definitions')
for scenario_path in shared_scenario_root.glob("*.js"):
    for specifier in MODULE_SPECIFIER.findall(scenario_path.read_text()):
        check(
            not specifier.startswith('@tauri-apps/'),
            lambda: f'shared scenario must not depend on Tauri: {scenario_path.relative_to(ROOT)}'
        )
        if specifier.startswith("."):
            resolved = (scenario_path.parent / specifier).resolve()
            check(
                resolved.is_relative_to(shared_scenario_root),
                lambda: f'shared scenario imports must stay within apps/web/test/e2e/scenarios: {scenario_path.relative_to(ROOT)} -> {specifier}'
            )
scenario_imports = {}
scenario_calls = {}
for runner in ("web", "desktop"):
    source = (ROOT / f"apps/desktop/e2e/specs/{runner}.spec.js").read_text()
    imports = {}
    for clause, module in re.findall(
        r'^import\s+\{([^}]+)\}\s+from\s+["\']\.\./\.\./\.\./\.\./apps/web/test/e2e/scenarios/([^"\']+)["\']',
        source,
        re.MULTILINE,
    ):
        check((shared_scenario_root / module).is_file(), lambda: f'{runner} runner imports a missing shared scenario: {module}')
        imports[module] = set(re.findall(r"\b([A-Za-z_$][\w$]*Workflow)\b", clause))
    calls = Counter(re.findall(r"\bawait\s+([A-Za-z_$][\w$]*Workflow)\s*\(", source))
    imported_workflows = set().union(*imports.values()) if imports else set()
    check(
        imported_workflows == shared_workflows,
        lambda: f'{runner} runner must import the complete shared workflow set; missing={sorted(shared_workflows - imported_workflows)}, extra={sorted(imported_workflows - shared_workflows)}'
    )
    check(
        set(calls) == shared_workflows,
        lambda: f'{runner} runner must execute every imported shared workflow; missing={sorted(shared_workflows - set(calls))}, extra={sorted(set(calls) - shared_workflows)}'
    )
    scenario_imports[runner] = imports
    scenario_calls[runner] = calls
check(
    scenario_imports['web'] == scenario_imports['desktop'],
    lambda: 'Web and desktop must import the same shared scenario modules and workflow exports'
)
check(
    scenario_calls['web'] == scenario_calls['desktop'],
    lambda: 'Web and desktop must execute the same shared workflow scenarios with matching counts'
)
for runner_source in (ROOT / "apps/desktop/e2e/run.mjs",):
    for specifier in MODULE_SPECIFIER.findall(runner_source.read_text()):
        if "scenarios/" in specifier:
            resolved = (runner_source.parent / specifier).resolve()
            check(
                resolved.is_relative_to(shared_scenario_root) and resolved.is_file(),
                lambda: f'desktop E2E helpers must consume shared scenarios: {specifier}'
            )

check(
    'path.join(repoRoot, "apps/web/app/views/desktop_host.html")' in build,
    lambda: 'the Rails-owned host template must be packaged by the desktop build'
)
check(
    'path.join(repoRoot, "apps/web/app/assets/stylesheets/file_library_host.css")' in build,
    lambda: 'the Rails-owned host stylesheet must be packaged by the desktop build'
)
check(
    '"apps/web/app/assets/builds/tailwind.css"' in build,
    lambda: 'desktop must package the checked-in Rails-generated utility stylesheet'
)
check((ROOT / 'apps/web/app/assets/builds/tailwind.css').is_file(), lambda: 'shared utility CSS must be present in a clean checkout')
check(
    '"packages/editor-runtime/dist/composed_renderer.js"' in build,
    lambda: 'desktop must package the package-owned composed renderer artifact'
)
check('bin/rails' not in build and 'execFileSync' not in build, lambda: 'desktop packaging must not boot Rails')
check('manifest.exports' in build, lambda: 'desktop bundling must resolve shared editor code as workspace packages')
check('preview_sanitizer' not in build, lambda: 'desktop must not keep the retired preview-sanitizer alias')
check(
    'controllers/' not in build and 'sharedModuleAliases' not in build,
    lambda: 'desktop must not keep the retired app-source alias scheme'
)
check(
    'import "../../../../apps/web/app/assets/stylesheets/application.css"' in desktop_main,
    lambda: 'desktop must bundle the Rails-owned application styles'
)
check(
    'startFileLibraryApplication' in desktop_main and 'document.querySelector' not in desktop_main,
    lambda: 'the desktop entry point must only wire native services into the shared application'
)
check('from "#desktop/editor-runtime"' in desktop_main, lambda: 'desktop must consume its profile-selected shared Stimulus editor runtime')
check(
    'from "@elef/editor-runtime"' in desktop_editor_runtime_dev,
    lambda: 'desktop Dev must consume the shared Stimulus editor runtime package'
)
check(
    'from "@elef/editor-runtime"' in desktop_editor_runtime_stable,
    lambda: 'desktop Stable must consume the shared Stimulus editor runtime package'
)
check(
    '@tauri-apps/' not in desktop_application and 'desktop/' not in desktop_application,
    lambda: 'the shared file-library application must depend on injected host services, not desktop code'
)
check('packages/renderer/build.mjs' not in build, lambda: 'desktop must consume the renderer build, not own it')
check(
    'createWorkSession' in desktop_application and '"lib/work_session"' not in desktop_application,
    lambda: 'desktop save behavior must import the client-owned session factory, not a host copy'
)
check(
    'sanitizePreview' in client_library_card and '"../../ui/sanitize.js"' in client_library_card,
    lambda: 'desktop library previews must sanitize through the shared client module'
)
check('"./save_flow.js"' in work_session, lambda: 'the shared work-session factory must consume the client-owned save state machine')
check('from "@elef/client"' in desktop_application, lambda: 'desktop library behavior must mount the shared client')
check('export function filterWorks' in client_library_filtering, lambda: 'desktop library filtering must use the shared client rules')
check(
    'openAuthoringSettings' in desktop_application and 'mountElef' in desktop_application,
    lambda: 'desktop authoring settings UI must mount the shared client'
)
check(
    'authoringTransport' in desktop_application and 'platform.authoringTransport' in desktop_application,
    lambda: 'desktop authoring settings must persist through the injected registry transport seam'
)
check(
    'createRailsAuthoringSettingsTransport' in web_authoring_settings,
    lambda: 'web authoring settings must persist through the same registry transport seam as desktop'
)
settings_page = (ROOT / "apps/web/app/views/shared/settings_page.html.erb").read_text()
check(
    'render "shared/client_settings_mount"' in settings_page,
    lambda: 'web settings routes must mount the shared client instead of server-rendered settings markup'
)
for view_dir in ("apps/web/app/views/snippets", "apps/web/app/views/math_shortcuts", "apps/web/app/views/workspace_settings"):
    check(
        not list((ROOT / view_dir).glob('*.html.erb')),
        lambda: f'{view_dir} must not keep per-route settings shells; routes render the single shared settings page'
    )
for controller in (
    "apps/web/app/controllers/snippets_controller.rb",
    "apps/web/app/controllers/math_shortcuts_controller.rb",
    "apps/web/app/controllers/workspace_settings_controller.rb",
):
    check(
        'render template: "shared/settings_page"' in (ROOT / controller).read_text(),
        lambda: f'{controller} must render the single shared settings page for HTML settings routes'
    )
check(
    'id="authoring-settings-dialog"' in client_authoring_dialog,
    lambda: 'the shared client dialog must own the authoring DOM contract both hosts assert'
)
check(
    '"apps/web/app/views/shared/_authoring_settings_dialog.html.erb"' not in build,
    lambda: 'desktop must not package the retired server-rendered authoring dialog'
)
check('"lib/library_card"' not in desktop_application, lambda: 'desktop must not keep the retired card renderer')
check('export function cardDomId' in client_library_card, lambda: 'desktop library cards must be owned by the shared client')
check('"@elef/editor-runtime"' in desktop_application, lambda: 'desktop editor lookup must use the package-owned controller helper')
dev_graph_runtime = (ROOT / "apps/desktop/frontend/src/document-graph-runtime-dev.js").read_text()
check(
    '"@elef/work-model"' in dev_graph_runtime and 'buildDocumentGraph' in dev_graph_runtime,
    lambda: 'desktop graph construction must consume the shared work-model resolver'
)
check(
    'documentGraphRuntime' in desktop_application,
    lambda: 'desktop graph construction must receive the profile-selected runtime as an injected input'
)
check(
    '"ElefRenderer.buildDocumentGraph"' in (ROOT / 'apps/web/app/lib/source/javascript_renderer.rb').read_text(),
    lambda: 'Rails graph construction must use the same app-owned resolver'
)
check(
    'markdown_document_links' not in (ROOT / 'crates/local-store/src/lib.rs').read_text(),
    lambda: 'desktop core must not keep a parallel document-link parser'
)
check(
    'markdown_document_title' not in (ROOT / 'crates/local-store/src/lib.rs').read_text(),
    lambda: 'desktop core must return source and folder name; shared work-model derives Markdown graph labels'
)
check(
    'extractFirstMarkdownHeading' in (ROOT / 'packages/work-model/src/document_links.ts').read_text(),
    lambda: 'document graph labels must use the shared work-model Markdown rules'
)
check('transport.readRegistries' in client_authoring_dialog, lambda: 'authoring UI must load through the injected transport seam')
check('writeRegistry' in client_authoring_dialog, lambda: 'authoring UI must persist through the injected transport seam')
check(
    'globalThis.fetch(' not in client_authoring_dialog and 'invoke(' not in client_authoring_dialog,
    lambda: 'authoring UI must not reach a network or native layer past its transport seam'
)
check(
    '"controllers/presentation_controller"' not in editor_runtime,
    lambda: 'the retired Stimulus presentation controller must not load on demand'
)
check(
    not (ROOT / 'apps/web/app/javascript/controllers/presentation_controller.js').is_file(),
    lambda: 'the retired Stimulus presentation controller must be absent'
)
check(
    not (ROOT / 'apps/web/test/javascript/shared/presentation_controller.test.js').is_file(),
    lambda: 'the retired Stimulus presentation controller test must be absent'
)
check(
    not (ROOT / 'apps/web/app/javascript/controllers/presentation_canvas_controller.js').is_file(),
    lambda: 'the retired Stimulus presentation canvas controller must be absent'
)
check(
    '"controllers/presentation_canvas_controller"' not in editor_runtime,
    lambda: 'the retired Stimulus presentation canvas controller must not load on demand'
)
check('splitting: true' in build, lambda: 'desktop must emit lazy ESM chunks instead of parsing every editor controller at launch')
check(
    'import editorController from "../controllers/editor_controller.js"' in editor_runtime,
    lambda: 'shared editor controllers register synchronously from the bundle'
)
check('register("editor", editorController)' in editor_runtime, lambda: 'shared editor controllers register synchronously from the bundle')
check(
    'import("../controllers/' not in editor_runtime,
    lambda: 'dynamic controller imports race the host lazy loader and 404 as undigested siblings under Propshaft'
)
check(
    'import("controllers/document_graph_controller")' not in editor_runtime,
    lambda: 'the retired Stimulus graph controller must not load on demand'
)
check('loadLibraryRuntime' not in editor_runtime, lambda: 'no host may keep the retired graph controller loader')
check(
    'renderGraphView' in dev_graph_runtime and 'GraphController' in dev_graph_runtime,
    lambda: 'desktop graph rendering must use the shared client graph module'
)
check(
    'from "@elef/editor-runtime/worker"' in (ROOT / 'apps/desktop/frontend/src/renderer-worker.js').read_text(),
    lambda: "desktop worker bootstrap must delegate renderer response behavior to the shared editor runtime's DOM-free worker entry"
)
check(
    'path.join(frontendRoot, "src/renderer-worker.js")' in build,
    lambda: 'desktop must bundle its worker bootstrap with the shared app-owned worker behavior'
)
check(
    (ROOT / 'packages/editor-runtime/test/renderer_worker.test.js').is_file(),
    lambda: 'shared renderer worker behavior must be tested by the editor-runtime package runner'
)
check('mountPresentation' in desktop_application, lambda: 'desktop presentation mode must mount slide behavior from the shared client')
check(
    'getControllerForElementAndIdentifier(elements.editorForm, "presentation")' not in desktop_application,
    lambda: 'desktop presentation mode must not reach the retired Stimulus presentation controller'
)
check(
    'createPresentationNavigation' not in desktop_application and 'presentationActionForKey' not in desktop_application,
    lambda: 'desktop must not maintain its own slide navigation behavior'
)
check('setLibraryViewTab' not in desktop_application, lambda: 'desktop must not keep the retired tab helper')
check(
    'data-library-tab={name}' in client_library_app and 'shell.setFilter' in desktop_application,
    lambda: 'desktop library tabs must use the shared client view behavior'
)
check('elements.description.textContent' not in desktop_application, lambda: 'library tab descriptions belong to the Rails-owned view')
check(
    'elements.graphView.hidden = libraryTab' not in desktop_application,
    lambda: 'shared library graph visibility belongs to the Rails-owned view'
)
check('lib/presentation_navigation' not in importmap, lambda: 'Rails must not pin the retired host-owned navigation module')
check(
    '"./navigation.js"' in client_presentation,
    lambda: 'the client presentation controller must consume key mapping from the shared navigation module'
)
check(
    'pin "@elef/editor-runtime", to: "index.js"' in importmap,
    lambda: 'Rails must resolve the shared editor runtime (the controller lookup ships inside its dist)'
)
check('"lib/presentation_navigation"' not in client_presentation, lambda: 'the shared controller must not keep host-owned key mapping')
for desktop_module in (
    "diagnostics_export", "desktop_menu_keys", "work_open_flow",
    "performance_measurement", "request_identity", "editor_binding",
    "follow_heading_title", "renderer_worker_client", "feature_flags", "print",
):
    check(f'"./{desktop_module}.js"' in desktop_application, lambda: f'desktop application must own and import its {desktop_module} module')
check(
    '"@elef/editor-runtime"' in desktop_application,
    lambda: 'the desktop application must consume shared editor seams through the package API'
)
check(
    '"@elef/editor-runtime"' in dev_graph_runtime and 'createDocumentGraphCache' in dev_graph_runtime,
    lambda: 'the Dev graph runtime must consume the shared cache factory from the editor-runtime barrel'
)
stable_editor_runtime = (ROOT / "packages/editor-runtime/src/lib/editor_runtime_stable.ts").read_text()
check(
    'register("editor", editorController)' in stable_editor_runtime,
    lambda: 'the Stable registration must mount the retained source editor synchronously'
)
check('import("../controllers/' not in stable_editor_runtime, lambda: 'the Stable registration must not lazily import controllers')
for excluded in ("visual-editor", "slide-overview", "document-link-palette"):
    check(
        f'register("{excluded}"' not in stable_editor_runtime,
        lambda: f'the Stable registration must not mount the excluded {excluded} controller'
    )
desktop_boot = (ROOT / "apps/desktop/frontend/src/main.js").read_text()
check('"lib/' not in desktop_boot and "'lib/" not in desktop_boot, lambda: 'desktop boot must not import host-owned lib modules')
editor_binding = (ROOT / "apps/desktop/frontend/src/file-library/editor_binding.ts").read_text()
check(
    '"@elef/editor-runtime/editor-source"' in editor_binding,
    lambda: 'the CodeMirror binding must apply sources through the shared guarded path'
)
check(
    'renderPreviewCore' in client_library_card and '"@elef/client/preview-core"' in client_library_card,
    lambda: 'desktop library previews must render through the shared renderer core'
)
preview_core_entry = (ROOT / "packages/client/src/features/library/preview-core.ts").read_text()
check(
    '"@elef/renderer"' in preview_core_entry and 'renderPreviewCore' in preview_core_entry,
    lambda: 'the deferred preview entry must re-export the shared renderer core, not fork it'
)
check(
    'pin "@elef/client/preview-core", to: "preview-core.js"' in importmap,
    lambda: 'Rails must serve the deferred preview renderer entry'
)
check(
    'pin "elef-renderer", to: "composed_renderer.js"' in importmap,
    lambda: 'Rails must serve the editor-runtime-owned composed renderer bundle under the stable elef-renderer pin'
)
client_presentation_editor = (ROOT / "packages/client/src/features/presentation/editor.ts").read_text()
check(
    '"lib/projection_editability"' not in client_presentation_editor,
    lambda: 'the client presentation editor must receive editing utilities through injection, not host imports'
)
check(
    not (ROOT / 'apps/web/app/javascript/controllers/presentation_editor_controller.js').is_file(),
    lambda: 'the retired Stimulus presentation editor must be absent'
)
check(
    '"controllers/presentation_editor_controller"' not in editor_runtime,
    lambda: 'the retired Stimulus presentation editor must not load on demand'
)
check(
    'mountHostPresentationEditor' in (ROOT / 'packages/editor-runtime/src/lib/presentation_editor_host.ts').read_text(),
    lambda: 'both hosts must mount the client presentation editor through the shared host seam'
)
check(
    not (ROOT / 'apps/web/app/javascript/controllers/pptx_export_controller.js').is_file(),
    lambda: 'the retired Stimulus PPTX export controller must be absent'
)
client_export_registry = (ROOT / "packages/client/src/features/export/registry.ts").read_text()
check(
    '"pptx"' in client_export_registry and '"print"' in client_export_registry and ('"elef"' in client_export_registry),
    lambda: 'the client export registry must declare every user-facing format in one place'
)
check(
    'exportPptxModel' in (ROOT / 'apps/web/app/javascript/controllers/pptx_export_host_controller.js').read_text(),
    lambda: 'the Rails export adapter must orchestrate through the shared client engine'
)
check(
    '"../lib/presentation_editor_host.js"' in (ROOT / 'packages/editor-runtime/src/controllers/visual_editor_controller.ts').read_text(),
    lambda: 'the thin visual-editor adapter must mount through the shared presentation editor host seam'
)
check(
    '"./projection_editability.js"' in (ROOT / 'packages/editor-runtime/src/lib/presentation_editor_host.ts').read_text(),
    lambda: 'projection editability must flow through the shared presentation editor host seam'
)
check(
    'pin "@elef/editor-runtime/editor-chrome", to: "preview_chrome.js"' in importmap,
    lambda: 'Rails must serve the shared editor chrome entry'
)
assets_initializer = (ROOT / "apps/web/config/initializers/assets.rb").read_text()
check(
    'packages", "*", "dist' in assets_initializer,
    lambda: 'Propshaft may expose only built package dist directories'
)
check(
    'assets.paths << Rails.root.join("..", "..", "packages")' not in assets_initializer,
    lambda: 'Propshaft must not expose package source, test, or build files'
)
check('pin "lib/' not in importmap, lambda: 'retired host-owned lib pins must not linger in the Rails importmap')
check(
    all((path.is_file() for path in renderer_sources)),
    lambda: 'renderer sources must stay in shared apps/web/app/javascript or packages'
)
check('desktop/' not in renderer_build, lambda: 'Rails renderer generation must not reference desktop files')
bundle_entry = (ROOT / "packages/editor-runtime/src/composed_renderer.ts").read_text()
check(
    not (ROOT / 'packages/renderer/src/renderer_global.ts').is_file(),
    lambda: 'the renderer-owned bundle entry is retired with the build cycle'
)
check(
    not (ROOT / 'apps/web/app/javascript/lib/preview_chrome.js').is_file(),
    lambda: 'editor chrome moved to the shared editor runtime package'
)
check(
    (ROOT / 'packages/editor-runtime/src/preview_chrome.ts').is_file(),
    lambda: 'editor chrome must live in the shared editor runtime package'
)
check(
    '"./preview_chrome.js"' in bundle_entry and 'editorChrome' in bundle_entry,
    lambda: 'the bundle entry must compose bare projection with package-owned editor chrome'
)
check(
    '"@elef/editor-runtime/editor-chrome"' not in bundle_entry,
    lambda: 'the editor-runtime-owned bundle entry must not import its own package seam'
)
for bridge_function in (
    "parsePortableDocumentLinks", "extractFirstMarkdownHeading", "frontMatterHasKey",
    "readStyle", "readStyleOverrides", "normalizeThemeValue", "normalizeTypographyValue",
    "withFrontMatterValue", "replaceFirstHeading", "sourceAnchorLines",
):
    check(bridge_function in bundle_entry, lambda: f'the bundle must export the work-model bridge function {bridge_function}')
# Propshaft serves only digested URLs, so a browser bundle's imports must all
# be importmap pins: relative siblings 404 (Phase 12 system-test proof). The
# editor-runtime build fails closed on relative imports; here every surviving
# bare import must resolve to a pin.
runtime_bundle_imports = set()
for runtime_entry in ("packages/editor-runtime/dist/index.js", "packages/editor-runtime/dist/preview_chrome.js"):
    runtime_bundle_imports |= set(re.findall(r'(?:from\s*|import\()\s*"([^"./][^"]*)"', (ROOT / runtime_entry).read_text()))
rails_all_pins = set(re.findall(r'^pin "([^"]+)"', importmap, re.MULTILINE))
unpinned_runtime = sorted(runtime_bundle_imports - rails_all_pins)
check(
    not unpinned_runtime,
    lambda: 'every editor-runtime browser import must be pinned in the Rails importmap: ' + ', '.join(unpinned_runtime)
)
desktop_sources = ROOT / "apps/desktop/frontend/src"
desktop_source_reasons = {
    "authoring-registry-loader.js": "loads the library's native authoring-registry commands",
    "bootstrap-flow.js": "orders native app startup and its readiness handshake",
    "close-flow.js": "coordinates native window close with the save transport",
    "desktop-profile.js": "derives the Stable/Dev feature and flag inputs from the build-defined profile",
    "desktop-drop-guard.js": "swallows file drops outside the shared editor so the chromeless webview never navigates to file:// URLs",
    "diagnostic-failures.js": "reports preview and startup failures to fixed native diagnostics commands",
    "document-graph-runtime-dev.js": "assembles the shared graph pieces for the Dev profile",
    "document-graph-runtime-stable.js": "withholds the graph runtime from the Stable profile",
    "editor-runtime-dev.js": "registers the full controller set for the Dev profile",
    "editor-runtime-stable.js": "registers the source-only controller set for the Stable profile",
    "export-transport.js": "drives the shared PPTX engine over IPC-resolved media into the native save dialog",
    "file-library/application.ts": "wires the desktop-owned shell to shared client features and injected native ports",
    "file-library/delete_active_work.ts": "holds the active editor session through a final save and native Trash confirmation",
    "input_blocker.ts": "keeps body input blocked until every overlapping native lifecycle transition releases it",
    "file-library/desktop_menu_keys.ts": "routes desktop menu chords to shared palette and presentation actions",
    "file-library/diagnostics_export.ts": "maps the shared diagnostics export contract to the native save dialog",
    "file-library/editor_binding.ts": "connects the shared editor surface to the native media transport",
    "file-library/feature_flags.ts": "projects desktop feature availability onto host-shell controls",
    "file-library/follow_heading_title.ts": "keeps the desktop document title synchronized after heading saves",
    "file-library/performance_measurement.ts": "records host-shell timing around desktop work transitions",
    "file-library/performance_metrics.d.mts": "types desktop performance entries emitted by the host shell",
    "file-library/performance_metrics.mjs": "emits host-shell startup timing entries for desktop diagnostics",
    "file-library/print.ts": "coordinates desktop print delivery and shared preview freeze lifecycle",
    "file-library/renderer_worker_client.ts": "adapts the shared renderer worker protocol to the desktop worker",
    "file-library/request_identity.ts": "guards desktop work requests against stale asynchronous responses",
    "file-library/types.ts": "types the injected desktop platform and file-library contracts",
    "file-library/work_open_flow.ts": "coordinates the desktop work-open workflow through shared session ports",
    "file-library-transport-base.js": "maps the profile-shared operations to the native file-library command surface",
    "file-library-transport-stable.js": "re-exports the graph-free transport for the Stable profile",
    "file-library-transport.js": "extends the shared transport base with the Dev-only graph reader",
    "main.js": "boots the shared application with Tauri services and native lifecycle",
    "media-transport.js": "adapts browser media fetches to Tauri IPC and asset protocols",
    "preview-transport.js": "adapts the shared renderer to the desktop preview endpoint",
    "quiet-save-policy.js": "declares desktop quiet-save timing injected into the shared session factory",
    "renderer-worker.js": "starts the packaged renderer bundle in a Web Worker",
    "search-heading-worker-client.js": "coordinates desktop Web Worker requests for local-library search metadata",
    "search-heading-worker.js": "runs shared work-model heading and alias extraction off the desktop UI thread",
    "tauri-authoring-transport.js": "implements the shared authoring-registry seam over native registry commands",
    "tauri-adapters.js": "composes desktop Tauri services around one shared command client",
    "tauri-command-client.js": "normalizes Tauri results and restores WebDriver command errors for every adapter",
    "tauri-host.js": "implements the ElefHost contract over Tauri invoke for the desktop shell",
    "transport-adapter.js": "maps Rails-shaped requests to native command calls",
    "update-flow.js": "drives the Tauri updater and native relaunch",
    "update-runtime-disabled.js": "reports the package-managed updater boundary on Linux and repository Dev",
    "update-runtime-macos.js": "drives the macOS-only signed update check, native confirmed install, and safe-quit arming",
}
actual_desktop_sources = {
    path.relative_to(desktop_sources).as_posix()
    for path in frontend_modules(desktop_sources)
}
check(
    actual_desktop_sources == set(desktop_source_reasons),
    lambda: f'Every desktop frontend source needs a reviewed shell-specific reason; move host-neutral UI and workflows into packages/client, pure Work semantics into packages/work-model, and Rails-only host logic into apps/web. Missing classification: {sorted(actual_desktop_sources - set(desktop_source_reasons))}; stale classification: {sorted(set(desktop_source_reasons) - actual_desktop_sources)}'
)
check(all(desktop_source_reasons.values()), lambda: 'Every desktop frontend source classification needs a reason')

check(
    not re.search('\\.document-graph(?:-[\\w-]+)?', desktop_shell_styles),
    lambda: 'document graph styles must be shared from the Rails-owned stylesheet'
)
check('.document-graph-canvas' in shared_styles, lambda: 'Rails must retain the canonical document graph styles')
check((ROOT / 'apps/web/app/views/desktop_host.html').is_file(), lambda: 'the workbench host template must be owned by the Rails app')
check(
    (ROOT / 'apps/web/app/assets/stylesheets/file_library_host.css').is_file(),
    lambda: 'the workbench stylesheet must be owned by the Rails app'
)
check(not (ROOT / 'apps/desktop/frontend/index.html').exists(), lambda: 'desktop must not maintain a second host template')
check(not (ROOT / 'apps/desktop/frontend/src/desktop-shell.css').exists(), lambda: 'desktop must not own product layout styles')
check(
    not (ROOT / 'apps/desktop/frontend/src/desktop-rendered-content.css').exists(),
    lambda: 'desktop must not own rendered-content styles'
)
check(len(desktop_main.splitlines()) < 80, lambda: 'the desktop frontend entry point must remain a thin native bootstrap')
check(
    all((path.suffix not in {'.html', '.css'} for path in (ROOT / 'apps/desktop/frontend/src').rglob('*'))),
    lambda: 'HTML and CSS product source must stay in apps/web/app/'
)
desktop_dom_host_sources = {
    "file-library/application.ts": "mounts the desktop host shell and delegates product views to shared packages",
    "file-library/feature_flags.ts": "projects host feature state onto controls from the Rails-owned desktop template",
    "file-library/print.ts": "coordinates native print lifecycle against the shared preview DOM",
    "export-transport.js": "prepares shared PPTX media in a detached DOM stage for native export delivery",
}
desktop_frontend_sources = frontend_modules(desktop_sources)
desktop_dom_source_texts = {
    path.relative_to(desktop_sources).as_posix(): path.read_text()
    for path in desktop_frontend_sources
}
desktop_dom_sources = classify_desktop_dom_sources(desktop_dom_source_texts)
desktop_frontend_dom_violations = sorted(desktop_dom_violations(desktop_dom_source_texts, desktop_dom_host_sources))
check(
    not desktop_frontend_dom_violations,
    lambda: 'Desktop frontend DOM access must stay in the reviewed host-shell modules: ' + ', '.join(desktop_frontend_dom_violations)
)
check(
    desktop_dom_sources == set(desktop_dom_host_sources),
    lambda: f'Desktop host-shell DOM exceptions need an explicit reason; missing classification: {sorted(desktop_dom_sources - set(desktop_dom_host_sources))}; stale classification: {sorted(set(desktop_dom_host_sources) - desktop_dom_sources)}'
)
check(
    "innerHTML" not in desktop_application and "document.createElement" not in desktop_application,
    lambda: 'the desktop shell must mount shared product views instead of rendering duplicate product markup'
)
for shared_test in ("authoring-settings.test.js", "work-open-flow.test.js", "feature-flags.test.js", "renderer-client.test.js", "renderer.test.js", "renderer-fixtures.test.js"):
    check(
        not (ROOT / 'apps/desktop/frontend/tests' / shared_test).exists(),
        lambda: f'shared behavior tests must stay under apps/web/test/javascript: {shared_test}'
    )
check(
    not (ROOT / 'apps/desktop/frontend/tests/host-page.test.js').exists(),
    lambda: 'host template tests must stay with the Rails-owned frontend'
)

check_results.finish()
print("Frontend ownership checks passed: Rails owns shared source; desktop consumes it one-way.")
