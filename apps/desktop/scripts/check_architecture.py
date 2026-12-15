#!/usr/bin/env python3
"""Keep the Tauri invoke surface aligned with its declared capability."""

import hashlib
import json
import re
import sys
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO_ROOT))
sys.dont_write_bytecode = True
from tooling.check_results import CheckResults, application_stylesheet_sources

check_results = CheckResults("Desktop architecture checks")
check = check_results.require

TAURI_ROOT = REPO_ROOT / "apps" / "desktop" / "src-tauri"


def parse_cfg(expression: str):
    # The capture includes the final close for cfg(...) itself; remove it so
    # the remaining expression can be parsed independently.
    expression = expression.strip()
    if expression.endswith(")"):
        expression = expression[:-1].rstrip()
    tokens = re.findall(r'[A-Za-z_][A-Za-z0-9_-]*|"(?:\\.|[^"])*"|[(),=]', expression)
    cursor = 0

    def consume(expected: str | None = None) -> str:
        nonlocal cursor
        if cursor >= len(tokens):
            raise ValueError(f"unexpected end of Rust cfg expression: {expression}")
        token = tokens[cursor]
        cursor += 1
        if expected is not None and token != expected:
            raise ValueError(f"expected {expected!r}, found {token!r} in Rust cfg expression: {expression}")
        return token

    def parse_expression():
        name = consume()
        if name in {"all", "any", "not"}:
            consume("(")
            arguments = []
            while cursor < len(tokens) and tokens[cursor] != ")":
                arguments.append(parse_expression())
                if cursor < len(tokens) and tokens[cursor] == ",":
                    consume(",")
                else:
                    break
            consume(")")
            return (name, arguments)

        consume("=")
        value = consume().strip('"')
        return ("equals", name, value)

    parsed = parse_expression()
    if cursor != len(tokens):
        raise ValueError(f"trailing tokens in Rust cfg expression: {expression}")
    return parsed


def cfg_matches(expression, *, desktop_dev: bool, webdriver: bool, target_os: str) -> bool:
    operator = expression[0]
    if operator == "all":
        return all(cfg_matches(item, desktop_dev=desktop_dev, webdriver=webdriver, target_os=target_os) for item in expression[1])
    if operator == "any":
        return any(cfg_matches(item, desktop_dev=desktop_dev, webdriver=webdriver, target_os=target_os) for item in expression[1])
    if operator == "not":
        return not cfg_matches(expression[1][0], desktop_dev=desktop_dev, webdriver=webdriver, target_os=target_os)

    _, name, value = expression
    features = {"desktop-dev": desktop_dev, "webdriver": webdriver}
    if name == "feature":
        return features[value]
    if name == "target_os":
        return target_os == value
    if name == "target_family":
        return value == "unix" and target_os in {"linux", "macos"}
    raise ValueError(f"unsupported Rust cfg predicate: {name} = {value!r}")


def validate_cfg(expression) -> None:
    operator = expression[0]
    if operator in {"all", "any"}:
        for item in expression[1]:
            validate_cfg(item)
        return
    if operator == "not":
        if len(expression[1]) != 1:
            raise ValueError("Rust cfg not(...) must contain exactly one predicate")
        validate_cfg(expression[1][0])
        return
    if operator != "equals":
        raise ValueError(f"unsupported Rust cfg expression: {operator}")

    _, name, value = expression
    supported_values = {
        "feature": {"desktop-dev", "webdriver"},
        "target_os": {"linux", "macos"},
        "target_family": {"unix"},
    }
    if name not in supported_values:
        raise ValueError(f"unsupported Rust cfg predicate: {name} = {value!r}")
    if value not in supported_values[name]:
        raise ValueError(f"unsupported Rust cfg value: {name} = {value!r}")


check(
    cfg_matches(parse_cfg('all(target_os = "macos", target_family = "unix"))'), desktop_dev=False, webdriver=False, target_os="macos"),
    lambda: 'cfg matcher must model the Unix target family used by macOS',
)
try:
    validate_cfg(parse_cfg('target_vendor = "apple"'))
except ValueError:
    unsupported_cfg_rejected = True
else:
    unsupported_cfg_rejected = False
check(unsupported_cfg_rejected, lambda: 'cfg validator must reject predicates outside its modeled target matrix')


def handler_matrix(source: str):
    pattern = re.compile(
        r"#\[\s*cfg\((?P<cfg>[^\]]*)\]\s*"
        r"let\s+builder\s*=\s*builder\s*\.\s*invoke_handler\s*\(\s*"
        r"app_commands!\s*\((?P<commands>.*?)\)\s*\)\s*;",
        re.DOTALL,
    )
    entries = []
    for match in pattern.finditer(source):
        try:
            cfg = parse_cfg(match.group("cfg"))
            validate_cfg(cfg)
        except ValueError as error:
            check(False, lambda: f"invalid Rust cfg on invoke handler: {error}")
            continue
        commands = set(re.findall(r"\b[a-z_]+\b", match.group("commands")))
        entries.append((cfg, commands))
    return entries


def check_cfg_behavior(label: str, source: str, item_pattern: str, expected) -> None:
    match = re.search(
        r"#\[\s*cfg\((?P<cfg>[^\]]*)\]\s*" + item_pattern,
        source,
        re.DOTALL,
    )
    check(match is not None, lambda: f"{label} must have an explicit cfg gate")
    if not match:
        return
    try:
        cfg = parse_cfg(match.group("cfg"))
        validate_cfg(cfg)
    except ValueError as error:
        check(False, lambda: f"{label} has an invalid cfg gate: {error}")
        return

    for desktop_dev in (False, True):
        for webdriver in (False, True):
            for target_os in ("linux", "macos"):
                environment = {"desktop_dev": desktop_dev, "webdriver": webdriver, "target_os": target_os}
                actual = cfg_matches(cfg, **environment)
                check(actual == expected(**environment), lambda: f"{label} cfg mismatch for {environment}")


build_source = (TAURI_ROOT / "build.rs").read_text()
app_source = (TAURI_ROOT / "src" / "lib.rs").read_text()
capability = json.loads((TAURI_ROOT / "capabilities" / "main.json").read_text())
e2e_capability = json.loads((TAURI_ROOT / "capabilities" / "e2e.json").read_text())
macos_updater_capability = json.loads((TAURI_ROOT / "capabilities" / "macos-updater.json").read_text())
config = json.loads((TAURI_ROOT / "tauri.conf.json").read_text())
e2e_config = json.loads((TAURI_ROOT / "tauri.e2e.conf.json").read_text())
e2e_stable_config = json.loads((TAURI_ROOT / "tauri.e2e-stable.conf.json").read_text())
performance_config = json.loads((TAURI_ROOT / "tauri.performance.conf.json").read_text())
check(
    performance_config == {'plugins': {'updater': {'endpoints': ['https://127.0.0.1:8888/manifest']}}},
    lambda: 'release measurement must keep secure transport and a loopback-only offline check'
)
performance_benchmark = (REPO_ROOT / "apps" / "desktop" / "e2e" / "benchmark-native.mjs").read_text()
ci_workflow = (REPO_ROOT / ".github" / "workflows" / "ci.yml").read_text()
performance_workflow = (REPO_ROOT / ".github" / "workflows" / "native-performance.yml").read_text()
check(
    'process.argv.includes("--report-runner")' in performance_benchmark,
    lambda: 'hosted native performance must be identified explicitly'
)
check(
    'report.budgetMode = reportOnly ? "runner-report-only" : "enforced"' in performance_benchmark,
    lambda: "hosted measurements must label whether runner budgets are enforced",
)
check(
    'assert.deepEqual(report.misses, [], "Native release application performance exceeded its budgets")' in performance_benchmark,
    lambda: 'target-device performance runs must keep hard budget assertions'
)
check('benchmark-native.mjs' not in ci_workflow, lambda: 'native measurements must not gate a pull-request CI job')
check(
    performance_workflow.count('benchmark-native.mjs --binary') == 2,
    lambda: 'the scheduled workflow must keep one benchmark invocation per platform'
)
check(
    performance_workflow.count('--launch-count 20 --report-runner') == 2,
    lambda: 'scheduled measurements must use an explicit bounded launch count on both platforms'
)
check(
    'schedule:' in performance_workflow and 'push:\n    branches:\n      - dev' in performance_workflow and ('pull_request:' not in performance_workflow),
    lambda: 'native measurements must run on dev pushes and outside pull-request authorization'
)
check(
    'DEFAULT_LAUNCH_COUNT = 20' in (REPO_ROOT / 'apps' / 'desktop' / 'e2e' / 'native-benchmark-config.js').read_text(),
    lambda: 'local/target measurement default remains twenty launches'
)
feature_flags_source = (REPO_ROOT / "apps" / "desktop" / "frontend" / "src" / "file-library" / "feature_flags.ts").read_text()
feature_flags_doc = (REPO_ROOT / "docs" / "desktop" / "feature-flags.md").read_text()
document_model = (REPO_ROOT / "apps" / "web" / "app" / "lib" / "source" / "document.rb").read_text()
javascript_renderer = (REPO_ROOT / "apps" / "web" / "app" / "lib" / "source" / "javascript_renderer.rb").read_text()
renderer_global = (REPO_ROOT / "packages" / "editor-runtime" / "src" / "composed_renderer.ts").read_text()
renderer_worker = (REPO_ROOT / "apps" / "desktop" / "frontend" / "src" / "renderer-worker.js").read_text()
desktop_main = (REPO_ROOT / "apps" / "desktop" / "frontend" / "src" / "main.js").read_text()
desktop_application = (REPO_ROOT / "apps" / "desktop" / "frontend" / "src" / "file-library" / "application.ts").read_text()
native_render_styles = (REPO_ROOT / "apps" / "web" / "app" / "assets" / "stylesheets" / "file_library_host.css").read_text()
shared_application_styles = application_stylesheet_sources(REPO_ROOT)
app_javascript_source = REPO_ROOT / "apps" / "web" / "app" / "javascript"
check(
    not re.search('(?m)(?:^|,)\\s*h[1-6]\\s*(?:,|\\{)', native_render_styles),
    lambda: 'desktop host heading rules must stay scoped away from shared view markup'
)
shared_library_sources = [
    (REPO_ROOT / "packages" / "client" / "src" / "features" / "library" / name).read_text()
    for name in ("LibraryApp.tsx", "LibraryCard.tsx")
]
shared_library_sources.append(
    (REPO_ROOT / "packages" / "client" / "src" / "features" / "graph" / "graphView.ts").read_text()
)
shared_library_sources.append(
    (REPO_ROOT / "packages" / "client" / "src" / "features" / "graph" / "graphController.ts").read_text()
)
check(
    '"./performance_measurement.js"' in desktop_application,
    lambda: 'desktop performance UI must use its frontend-owned measurement helper'
)
check(
    (REPO_ROOT / 'apps' / 'desktop' / 'frontend' / 'src' / 'file-library' / 'performance_measurement.ts').is_file(),
    lambda: 'desktop performance measurement must stay in the frontend owner'
)
check(
    not re.search('^\\.(?:slide-frame|slide-content|presentation-surface|document-surface|katex)(?:\\s|\\{|:)', native_render_styles, re.MULTILINE),
    lambda: 'the Rails-owned host stylesheet must not duplicate rendered-content styles'
)
shared_library_classes = set()
for source in shared_library_sources:
    for class_list in re.findall(r"\bclass(?:Name)?\s*=\s*['\"]([^'\"]*)['\"]", source):
        shared_library_classes.update(class_list.split())
    # The client graph view builds DOM through element()/svgElement() helpers
    # rather than JSX: element(document, "tag", "classes") and class: "...".
    for class_list in re.findall(r"\belement\(\s*document\s*,\s*\"[^\"]*\"\s*,\s*\"([^\"]*)\"", source):
        shared_library_classes.update(class_list.split())
    for class_list in re.findall(r"(?m)^\s*class:\s*\"([^\"]+)\"", source):
        shared_library_classes.update(class_list.split())
    for arguments in re.findall(r"classList\.(?:add|remove|toggle)\(([^)]*)\)", source):
        for class_list in re.findall(r"['\"]([^'\"]+)['\"]", arguments):
            shared_library_classes.update(class_list.split())
host_styled_classes = {
    class_name
    for selector_list in re.findall(r"([^{}]+)\{", native_render_styles)
    if not selector_list.strip().startswith("@")
    for class_name in re.findall(r"\.([\w-]+)", selector_list)
}
# State classes are generic across unrelated native dialogs and shared views;
# require the component class itself to stay on the owning Rails stylesheet.
host_styled_classes.discard("is-active")
duplicate_library_styles = shared_library_classes & host_styled_classes
check(
    not duplicate_library_styles,
    lambda: f'shared library UI classes must not be styled by the host stylesheet: {sorted(duplicate_library_styles)}'
)
for shared_selector in (
    ".library-shared-view h1",
    ".library-shared-view .library-card",
    ".library-shared-view .search-box",
    ".library-shared-view .library-card-preview",
    ".library-shared-view .work-action",
    ".library-shared-view .work-warning",
    ".library-shared-view .notice",
    ".library-tabs",
    ".library-tab",
    ".library-no-results",
    ".app-dialog",
):
    check(
        shared_selector in shared_application_styles,
        lambda: f'shared library styles must be owned by application.css: {shared_selector}'
    )
shared_settings_sources = [
    (REPO_ROOT / "packages" / "client" / "src" / "features" / "settings" / name).read_text()
    for name in ("SettingsApp.tsx", "AuthoringDialog.tsx")
]
shared_settings_classes = set()
for source in shared_settings_sources:
    for class_list in re.findall(r"""\bclass(?:Name)?\s*=\s*['"]([^'"]*)['"]""", source):
        shared_settings_classes.update(class_list.split())
duplicate_settings_styles = shared_settings_classes & host_styled_classes
# dialog-copy is generic across unrelated native dialogs and shared views,
# like is-active above; the component classes themselves must stay off the
# native host stylesheet.
duplicate_settings_styles.discard("dialog-copy")
check(
    not duplicate_settings_styles,
    lambda: f'shared settings UI classes must not be styled by the host stylesheet: {sorted(duplicate_settings_styles)}'
)
for shared_selector in (
    ".settings-card",
    ".settings-control",
    ".authoring-entry-card",
    ".authoring-entry-actions",
    ".authoring-entry-form",
    ".snippet-card",
    ".snippet-example-preview",
    ".snippet-template",
    ".math-shortcut-card",
    ".math-shortcut-alias",
    ".authoring-settings-status",
    ".authoring-settings-list",
):
    check(
        shared_selector in shared_application_styles,
        lambda: f'shared settings styles must be owned by application.css: {shared_selector}'
    )
web_shell = (REPO_ROOT / "apps" / "web" / "app" / "views" / "library" / "shell.html.erb").read_text()
web_controller = (REPO_ROOT / "apps" / "web" / "app" / "javascript" / "controllers" / "client_shell_controller.js").read_text()
client_index = (REPO_ROOT / "packages" / "client" / "src" / "index.ts").read_text()
graph_view = (REPO_ROOT / "packages" / "client" / "src" / "features" / "graph" / "graphView.ts").read_text()
graph_controller = (REPO_ROOT / "packages" / "client" / "src" / "features" / "graph" / "graphController.ts").read_text()
graph_partial = (REPO_ROOT / "apps" / "web" / "app" / "views" / "presentations" / "_document_graph.html.erb").read_text()
check('export { mountElef }' in client_index, lambda: 'the shared client must expose a single mount entry point')
check(
    '"@elef/client"' in web_controller and 'mountElef' in web_controller,
    lambda: 'Rails must mount library UI through the shared client entry'
)
check(
    '"@elef/client"' in desktop_application and 'mountElef' in desktop_application,
    lambda: 'desktop must mount the same shared client entry'
)
check('data-controller="client-shell"' in web_shell, lambda: 'Rails library routes must mount the client shell')
check('<article' not in web_shell, lambda: 'Rails library shell must not duplicate client card markup')
check(
    '<article' not in desktop_application and 'createElement("article")' not in desktop_application,
    lambda: 'desktop must not keep a second library card template'
)
check(
    'renderLibraryCard' not in desktop_application and 'renderLibraryCard' not in web_controller,
    lambda: 'both hosts must use the client mount, not the retired card renderer'
)
for retired in ("apps/web/app/javascript/lib/library_view.js", "apps/web/app/javascript/lib/library_card.js", "apps/web/app/views/library/_work_card.html.erb"):
    check(not (REPO_ROOT / retired).exists(), lambda: f'retired library implementation must stay deleted: {retired}')
check(
    'renderGraphView' in graph_view and 'GraphController' in graph_controller,
    lambda: 'the shared client must own graph rendering and interaction'
)
dev_graph_runtime = (REPO_ROOT / "apps" / "desktop" / "frontend" / "src" / "document-graph-runtime-dev.js").read_text()
stable_graph_runtime = (REPO_ROOT / "apps" / "desktop" / "frontend" / "src" / "document-graph-runtime-stable.js").read_text()
check(
    'renderGraphView' in dev_graph_runtime and 'GraphController' in dev_graph_runtime and ('"@elef/client"' in dev_graph_runtime),
    lambda: 'the Dev graph runtime must assemble the shared client graph pieces'
)
check(
    'buildDocumentGraph' in dev_graph_runtime and '"@elef/work-model"' in dev_graph_runtime,
    lambda: 'the Dev graph runtime must build from the shared work-model resolver'
)
check('documentGraphRuntime = null' in stable_graph_runtime, lambda: 'the Stable graph runtime must be null')
check('documentGraphRuntime' in desktop_application, lambda: 'desktop must receive the graph runtime as an injected input')
static_imports = [line for line in desktop_application.splitlines() if line.startswith("import ") and "import type" not in line]
check(
    not any(('GraphController' in line or 'renderGraphView' in line or 'buildDocumentGraph' in line or ('createDocumentGraphCache' in line) or ('mountHostPresentationEditor' in line) for line in static_imports)),
    lambda: 'the shared desktop application must receive excluded slices as injected inputs, never static imports'
)
check(
    'renderGraphView' in web_controller and 'GraphController' in web_controller,
    lambda: 'Rails must render the graph through the shared client module'
)
check('document-graph-node' not in graph_partial, lambda: 'Rails must not keep a second document graph node template')
check('data-controller="document-graph"' not in graph_partial, lambda: 'Rails must not keep the retired Stimulus graph mount')
check(
    'createElementNS' not in desktop_application and 'document-graph-node' not in desktop_application,
    lambda: 'desktop must not keep a second document graph node template'
)

core_match = re.search(r"const\s+CORE_COMMANDS\s*:\s*&\[\s*&str\s*\]\s*=\s*&\[(.*?)\]", build_source, re.DOTALL)
check(core_match is not None, lambda: "build.rs must define the production CORE_COMMANDS list")
declared = set(re.findall(r'"([a-z_]+)"', core_match.group(1))) if core_match else set()
check("document_graph" not in declared, lambda: "the Dev graph command must stay out of the production command base")
check("install_update" not in declared, lambda: "the updater command must stay out of the production command base")

handler_macro = re.search(
    r"macro_rules!\s+app_commands[\s\S]*?generate_handler!\s*\[([\s\S]*?)\$\(\s*\$extra\s*\)\s*,\s*\*",
    app_source,
)
check(handler_macro is not None, lambda: "lib.rs must define the base Tauri handler macro")
registered = set(re.findall(r"^\s*([a-z_]+),\s*$", handler_macro.group(1), re.MULTILINE)) if handler_macro else set()
check(declared == registered, lambda: f"build ACL and runtime base handler differ: {sorted(declared ^ registered)}")

check(
    re.search(r'let\s+desktop_dev\s*=\s*std::env::var_os\("CARGO_FEATURE_DESKTOP_DEV"\)\.is_some\(\)\s*;', build_source),
    lambda: "the graph command must be gated on the desktop-dev feature"
)
check(
    re.search(r'let\s+webdriver\s*=\s*std::env::var_os\("CARGO_FEATURE_WEBDRIVER"\)\.is_some\(\)\s*;', build_source),
    lambda: "test-only commands must be gated on the WebDriver feature"
)
check(
    re.search(r'let\s+target_os\s*=\s*std::env::var\("CARGO_CFG_TARGET_OS"\)', build_source),
    lambda: "build.rs must select native commands using Cargo's target OS"
)
check(
    re.search(r'let\s+has_update_command\s*=\s*target_os\s*==\s*"macos"\s*\|\|\s*\(desktop_dev\s*&&\s*webdriver\)\s*;', build_source),
    lambda: "the install command must exist only on macOS or in the Dev WebDriver harness"
)
for command, condition in (
    ("document_graph", "desktop_dev"),
    ("install_update", "has_update_command"),
    ("export_diagnostics_fixture", "webdriver"),
):
    check(
        re.search(rf'if\s+{condition}\s*\{{\s*app_commands\.push\("{command}"\);\s*\}}', build_source),
        lambda: f"build.rs must append {command} only when {condition} is enabled"
    )
check(
    re.search(
        r"\.app_manifest\(\s*tauri_build::AppManifest::new\(\)\s*\.commands\(app_commands\)\s*\)",
        build_source,
    ),
    lambda: "build.rs must pass the feature-selected command list to AppManifest",
)

handler_entries = handler_matrix(app_source)
matrix_errors = []
for desktop_dev in (False, True):
    for webdriver in (False, True):
        for target_os in ("linux", "macos"):
            environment = {"desktop_dev": desktop_dev, "webdriver": webdriver, "target_os": target_os}
            matching = [commands for cfg, commands in handler_entries if cfg_matches(cfg, **environment)]
            expected = set()
            if desktop_dev:
                expected.add("document_graph")
            if target_os == "macos" or (desktop_dev and webdriver):
                expected.add("install_update")
            if webdriver:
                expected.add("export_diagnostics_fixture")
            if len(matching) != 1:
                matrix_errors.append(f"{environment} selects {len(matching)} handler cells")
            elif matching[0] != expected:
                matrix_errors.append(f"{environment} registers {sorted(matching[0])}, expected {sorted(expected)}")
check(not matrix_errors, lambda: "Tauri handler matrix differs: " + "; ".join(matrix_errors))
shared_command_references = sorted(
    f"{source_file.relative_to(REPO_ROOT)} -> {command}"
    for source_file in app_javascript_source.rglob("*.js")
    for command in declared | {"document_graph", "install_update"}
    if re.search(rf"(?<![\w])['\"]{re.escape(command)}['\"]", source_file.read_text())
)
check(
    not shared_command_references,
    lambda: 'Rails-owned frontend must call named platform services; keep Tauri command names in desktop adapters: ' + ', '.join(shared_command_references)
)
check(not re.search('\\binvoke\\s*\\(', desktop_application), lambda: 'Desktop file-library orchestration must not call raw Tauri IPC')
update_command = lambda *, desktop_dev, webdriver, target_os: target_os == "macos" or (desktop_dev and webdriver)
check_cfg_behavior(
    "updater and process plugins",
    app_source,
    r"let\s+builder\s*=\s*builder\s*\.\s*plugin\s*\(\s*tauri_plugin_process::init\(\)\s*\)\s*\.\s*plugin\s*\(\s*updater\.build\(\)\s*\)\s*;",
    update_command,
)
check_cfg_behavior(
    "updater command import",
    app_source,
    r"use\s+crate::updates::install_update\s*;",
    update_command,
)
check_cfg_behavior(
    "Dev graph command import",
    app_source,
    r"use\s+crate::work_folders::document_graph\s*;",
    lambda *, desktop_dev, **_: desktop_dev,
)
check_cfg_behavior(
    "WebDriver plugin",
    app_source,
    r"let\s+builder\s*=\s*builder\s*\.\s*plugin\s*\(\s*tauri_plugin_wdio_webdriver::init\(\)\s*\)\s*;",
    lambda *, webdriver, **_: webdriver,
)
check_cfg_behavior(
    "WebDriver command plugin",
    app_source,
    r"let\s+builder\s*=\s*builder\s*\.\s*plugin\s*\(\s*tauri_plugin_wdio::init\(\)\s*\)\s*;",
    lambda *, webdriver, **_: webdriver,
)
check('"check-for-updates" => {' in app_source, lambda: 'the Stable macOS menu must keep its update-check action')
permissions = set(capability["permissions"])
allowed = {
    permission.removeprefix("allow-").replace("-", "_")
    for permission in permissions
    if permission.startswith("allow-")
    and not permission.startswith("core:")
}

check(declared == allowed, lambda: f'capability command permissions differ: {declared ^ allowed}')
dev_capability = json.loads((TAURI_ROOT / "capabilities" / "main-dev.json").read_text())
dev_allowed = {
    permission.removeprefix("allow-").replace("-", "_")
    for permission in dev_capability["permissions"]
    if permission.startswith("allow-")
    and not permission.startswith("core:")
}
check(
    dev_allowed == declared | {'document_graph'},
    lambda: f"the Dev capability must add exactly the graph command: {dev_allowed ^ (declared | {'document_graph'})}"
)
macos_updater_allowed = {
    permission.removeprefix("allow-").replace("-", "_")
    for permission in macos_updater_capability["permissions"]
    if permission.startswith("allow-")
    and not permission.startswith("core:")
}
check(
    macos_updater_allowed == {'install_update'},
    lambda: f'only the macOS updater capability may activate a signed update: {sorted(macos_updater_allowed)}'
)
check(macos_updater_capability['platforms'] == ['macOS'], lambda: 'updater command permissions must be macOS-only')
check('core:default' not in permissions, lambda: 'use only the individual core permissions needed')
check(
    {permission for permission in permissions if permission.startswith('core:')} == {'core:app:allow-version', 'core:event:allow-listen', 'core:event:allow-unlisten', 'core:webview:allow-set-webview-zoom', 'core:window:allow-close', 'core:window:allow-destroy', 'core:window:allow-set-fullscreen', 'core:resources:allow-close'},
    lambda: 'grant only the About version query, events, desktop zoom, window close completion, presentation fullscreen, and releasing updater resources'
)
check(
    'await this.destroy();' in (REPO_ROOT / 'apps/desktop/frontend/node_modules/@tauri-apps/api/window.js').read_text(),
    lambda: 'recheck window permissions when the close-listener implementation changes'
)
check(
    not any((permission.startswith(('fs:', 'shell:', 'dialog:')) for permission in permissions)),
    lambda: "the renderer must not receive broad filesystem, shell, or dialog permissions",
)
check(
    config['app']['security']['capabilities'] == ['main-capability', 'macos-updater-capability'],
    lambda: 'Stable must attach only its common and macOS-only updater capabilities'
)
check(
    e2e_config['app']['security']['capabilities'] == ['main-dev-capability', 'e2e-webdriver'],
    lambda: 'the Dev test build must attach only the Dev and E2E capabilities'
)
check(
    e2e_stable_config['app']['security']['capabilities'] == ['main-capability', 'macos-updater-capability', 'e2e-stable-webdriver'],
    lambda: 'Stable runtime tests must use Stable native permissions'
)
e2e_updater = e2e_config["plugins"]["updater"]
check(e2e_updater['endpoints'] == ['http://127.0.0.1:8888/manifest'], lambda: 'the E2E updater fixture must stay loopback-only')
check(
    e2e_updater.get('dangerousInsecureTransportProtocol') is True,
    lambda: 'only the release-mode E2E fixture may opt into its loopback HTTP updater'
)
check(
    not performance_config.get('plugins', {}).get('updater', {}).get('dangerousInsecureTransportProtocol'),
    lambda: 'the release measurement config must keep secure updater transport'
)
check(
    set(e2e_capability['permissions']) == {'wdio:default', 'wdio-webdriver:default', 'allow-install-update', 'updater:allow-check', 'updater:allow-download', 'process:allow-restart', 'allow-export-diagnostics-fixture', 'core:app:allow-version', 'core:window:allow-is-fullscreen'},
    lambda: 'only the test-only Dev capability may expose WebdriverIO and the loopback updater fixture'
)
check(
    'allow-export-diagnostics-fixture' not in permissions,
    lambda: 'the diagnostics export fixture must stay out of the production capability'
)
check(e2e_config['app'].get('withGlobalTauri') is True, lambda: 'global Tauri access is enabled only for the test-only WebdriverIO build')
check(config['app'].get('withGlobalTauri') is not True, lambda: 'production must not expose the global Tauri API')
production_frontend = (REPO_ROOT / "apps/desktop/frontend/dist/assets/app.js").read_text()
check(
    '__elefPerformanceTestHooks' not in production_frontend,
    lambda: 'native measurement hooks must be absent from the production frontend'
)
check(
    '__elefPresentationTestHooks' not in production_frontend,
    lambda: 'presentation test hooks must be absent from the production frontend'
)
check(config['plugins']['updater'].get('requireSignedVersion') is True, lambda: 'bind update versions to signed artifacts')
check(
    all((url.startswith('https://') for url in config['plugins']['updater']['endpoints'])),
    lambda: 'production updater transport must use HTTPS'
)
check(not config['plugins']['updater'].get('dangerousInsecureTransportProtocol'), lambda: 'production must reject HTTP updater endpoints')
tauri_manifest = (TAURI_ROOT / "Cargo.toml").read_text()
check(
    'webdriver = ["dep:tauri-plugin-wdio", "dep:tauri-plugin-wdio-webdriver"]' in tauri_manifest,
    lambda: 'WebdriverIO plugins must remain opt-in'
)
check('desktop-dev = []' in tauri_manifest, lambda: 'the Dev profile must stay an explicit Cargo feature')
check(
    not re.search('^default\\s*=.*\\bdesktop-dev\\b', tauri_manifest, re.MULTILINE),
    lambda: "production's default Cargo features must exclude the Dev profile"
)
check(
    not re.search('^default\\s*=.*\\bwebdriver\\b', tauri_manifest, re.MULTILINE),
    lambda: "production's default Cargo features must exclude WebDriver"
)
check(
    'frontendDist": "../frontend/dist-e2e"' in (TAURI_ROOT / 'tauri.e2e.conf.json').read_text(),
    lambda: 'WebdriverIO code must load from the isolated E2E frontend build'
)

feature_flags = {
    name: value == "true"
    for name, value in re.findall(r"^\s*(ELEF_ENABLE_[A-Z_]+): (true|false)", feature_flags_source, re.MULTILINE)
}
check(
    feature_flags == {'ELEF_ENABLE_REVISIONS': False, 'ELEF_ENABLE_LINEAGE': False},
    lambda: f'desktop deferred-feature defaults must stay explicitly off: {feature_flags}'
)
for flag in feature_flags:
    check(re.search(f'\\| `{flag}` \\| off \\| on \\|', feature_flags_doc), lambda: f'{flag} is missing from the feature register')
check(
    'applyDesktopFeatureFlags(document, featureFlags)' in desktop_application,
    lambda: 'the desktop file-library application must apply the host feature flags at startup'
)
check(
    re.search('def editor_map\\([^)]*\\).*?Source::JavascriptRenderer\\.editor_map', document_model, re.DOTALL),
    lambda: 'Rails editor maps must delegate to the shared JavaScript implementation'
)
check(
    '"ElefRenderer.buildEditorMap"' in javascript_renderer,
    lambda: 'the Rails wrapper must call the shared map exported by the renderer bundle'
)
check(
    'buildEditorMap' in renderer_global and 'buildEditorStructure' in renderer_global,
    lambda: 'the renderer bundle must expose the shared editor map and structure'
)
check('import "./composed_renderer.js"' in renderer_worker, lambda: 'the desktop worker must load the same renderer bundle as Rails')
package_bundle = REPO_ROOT / "packages" / "editor-runtime" / "dist" / "composed_renderer.js"
desktop_bundle = REPO_ROOT / "apps" / "desktop" / "frontend" / "dist" / "assets" / "composed_renderer.js"
check(package_bundle.is_file(), lambda: 'build the editor-runtime composed renderer before checking the shared renderer bundle')
check(desktop_bundle.is_file(), lambda: 'build the desktop frontend before checking the shared renderer bundle')
if package_bundle.is_file() and desktop_bundle.is_file():
    package_hash = hashlib.sha256(package_bundle.read_bytes()).hexdigest()
    desktop_hash = hashlib.sha256(desktop_bundle.read_bytes()).hexdigest()
    check(package_hash == desktop_hash, lambda: 'package and desktop renderer bundle hashes differ; run npm run build:packages')
check(
    not re.search('def (?:editor_blocks|editable_region_for_block|utf16_range)\\b', document_model),
    lambda: 'Rails must not retain a second editor-map implementation'
)
check(
    not any((':' in permission for permission in permissions if not permission.startswith('core:'))),
    lambda: 'Stable common capability must not expose updater plugins'
)
check(
    set(macos_updater_capability['permissions']) == {'allow-install-update', 'updater:allow-check', 'process:allow-restart'},
    lambda: 'grant only signed macOS update checks, restart, and the native confirmed install command'
)

csp = config["app"]["security"]["csp"]
directives = {}
for part in csp.split(";"):
    tokens = part.strip().split()
    if tokens:
        directives[tokens[0]] = tokens[1:]
check(
    directives.get('script-src') == ["'self'", "'wasm-unsafe-eval'", 'elefpython:', 'http://elefpython.localhost'],
    lambda: 'script-src must allow only self, WebAssembly compilation, and the verified elefpython protocol'
)
check(
    "'unsafe-eval'" not in csp and "'unsafe-inline'" not in directives.get('script-src', []),
    lambda: "script-src must not allow unsafe-eval or inline scripts",
)
check(
    directives.get('style-src') == ["'self'", "'unsafe-inline'"],
    lambda: "CodeMirror's style-mod runtime inserts its base and theme rules in inline style elements"
)
check(
    directives.get('style-src-attr') == ["'unsafe-inline'"],
    lambda: 'allow inline geometry and formula styles used by CodeMirror and KaTeX'
)
check(
    "CodeMirror 6's `style-mod` inserts its base and theme rules in a `<style>` element" in (REPO_ROOT / 'docs/desktop/data-format.md').read_text(),
    lambda: 'document why desktop CSP permits inline style elements'
)
check(
    directives.get('frame-src') == ["'none'"],
    lambda: "the desktop content security policy must block frames",
)
check(
    'https:' not in directives.get('img-src', []),
    lambda: "desktop images must not load from arbitrary HTTPS origins",
)
check(
    '*' not in directives.get('img-src', []),
    lambda: "desktop images must not load from arbitrary origins",
)

associations = config["bundle"].get("fileAssociations", [])
check(
    any(('elef' in association.get('ext', []) and association.get('exportedType', {}).get('identifier') == 'com.elef.work' for association in associations)),
    lambda: 'register the portable .elef archive with the operating system'
)

for menu_action in (
    "open-work",
    "refresh-library",
    "save",
    "export-elef",
    "export-pptx",
    "import-elef",
    "print",
    "settings",
    "check-for-updates",
    "export-diagnostics",
):
    check(menu_action in app_source, lambda: f'native menu action {menu_action!r} is not wired')

check_results.finish()
print(f"Tauri command capability and CSP checks passed ({len(declared)} commands).")
