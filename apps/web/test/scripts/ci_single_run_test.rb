#!/usr/bin/env ruby

require "yaml"
require "json"
require "open3"

workflow_path = File.expand_path("../../../../.github/workflows/ci.yml", __dir__)
workflow = YAML.load_file(workflow_path, aliases: true)
events = workflow["on"] || workflow[true]
jobs = workflow.fetch("jobs")

required_checks = %w[
  desktop-fast
  scan_ruby
  scan_js
  test
  sqlite-test
  system-test
  affected
  desktop
  desktop-macos
  renderer-macos
  production-smoke
  development-smoke
]

branch_push_checks = %w[desktop-fast desktop desktop-macos renderer-macos]
(required_checks - branch_push_checks).each do |job_name|
  job = jobs.fetch(job_name)
  expected_condition = job_name == "affected" ? "always() && github.event_name != 'push'" : "github.event_name != 'push'"
  abort "#{job_name} must run for pull requests and dispatch, but not branch pushes" unless
    job["if"] == expected_condition
end

branch_push_checks.each do |job_name|
  abort "#{job_name} must also run on dev and main pushes" if jobs.fetch(job_name).key?("if")
end

abort "CI must run for pull requests" unless events.key?("pull_request")
abort "CI must retain manual validation" unless events.key?("workflow_dispatch")

attestation = jobs.fetch("record-ci-attestation")
evidence_jobs = required_checks + ["arch-package"]
abort "the attestation must depend on every evidence job" unless
  attestation.fetch("needs").sort == evidence_jobs.sort
abort "the attestation must only be recorded for pull requests" unless
  attestation["if"] == "github.event_name == 'pull_request'"

gate = jobs.fetch("release-gate")
abort "release-gate must wait for exactly the thirteen evidence jobs, never the plan or matrix jobs" unless
  gate.fetch("needs").sort == evidence_jobs.sort

affected = jobs.fetch("affected")
affected_lanes = %w[desktop-fast test sqlite-test system-test desktop]
abort "the affected result gate must wait for every lane that owns its checks" unless
  affected.fetch("needs").sort == affected_lanes.sort &&
    affected["if"] == "always() && github.event_name != 'push'"
affected_gate = affected.fetch("steps").find { |step| step["name"] == "Require every lane that covers the affected tier" }
expected_affected_results = {
  "DESKTOP_FAST_RESULT" => "${{ needs.desktop-fast.result }}",
  "POSTGRES_RESULT" => "${{ needs.test.result }}",
  "SQLITE_RESULT" => "${{ needs.sqlite-test.result }}",
  "SYSTEM_RESULT" => "${{ needs.system-test.result }}",
  "DESKTOP_RESULT" => "${{ needs.desktop.result }}"
}
abort "the affected result gate must fail unless every coverage lane succeeds" unless
  affected_gate&.dig("env") == expected_affected_results &&
    affected_gate.fetch("run", "").include?('if [[ "$result" != success ]]') &&
    affected_gate.fetch("run", "").include?("exit 1")

pg_tests = jobs.fetch("test").fetch("steps").find { |step| step["name"] == "Run tests" }
abort "the required PostgreSQL lane must run the full Rails suite" unless
  pg_tests&.fetch("run", "").include?("bin/rails db:test:prepare test") &&
    pg_tests.fetch("env", {})["PGUSER"] == "postgres" &&
    pg_tests.fetch("env", {}).key?("PGTESTDATABASE")
pg_conformance = jobs.fetch("system-test").fetch("steps").find { |step| step["name"] == "Run rails-backed contract conformance" }
abort "the required PostgreSQL lane must run Rails-backed conformance" unless
  pg_conformance&.fetch("run", "").include?("node tests/host-conformance/run-node.js rails") &&
    pg_conformance.fetch("env", {})["PGUSER"] == "postgres" &&
    pg_conformance.fetch("env", {}).key?("PGTESTDATABASE")

desktop_steps = jobs.fetch("desktop").fetch("steps")
desktop_run = desktop_steps.filter_map { |step| step["run"] }.join("\n")
[
  "npm run build --prefix apps/desktop/frontend",
  "npm run build --prefix apps/desktop/frontend -- --profile=dev",
  "python3 apps/desktop/scripts/check_architecture.py",
  "npm run check:desktop-profiles",
  "npm run check:release-fixtures",
  "cargo fmt --manifest-path Cargo.toml --all -- --check",
  "cargo clippy --manifest-path Cargo.toml --workspace --all-targets -- -D warnings",
  "cargo check --manifest-path Cargo.toml -p elef-desktop --features desktop-dev",
  "cargo test --manifest-path Cargo.toml --workspace --locked"
].each do |command|
  abort "the required desktop lane must retain #{command}" unless desktop_run.include?(command)
end
e2e_frontend = desktop_steps.find { |step| step["name"] == "Bundle the Stable E2E desktop frontend" }
abort "the required desktop lane must build the Stable E2E frontend" unless
  e2e_frontend&.fetch("env", {}) == { "ELEF_E2E_BUILD" => "1", "ELEF_DESKTOP_PROFILE" => "stable" } &&
    e2e_frontend.fetch("run", "").include?("npm run build --prefix apps/desktop/frontend")

plan = jobs.fetch("plan")
abort "the plan job must run for pull requests and dispatch, but not branch pushes" unless
  plan["if"] == "github.event_name != 'push'"
plan_run = plan.fetch("steps").flat_map { |step| [step["name"], step["run"]] }.join("\n")
abort "the plan job must compute the shadow plan with the affected-job planner" unless
  plan_run.include?("tooling/ci_affected.py") && plan_run.include?("shadow")
abort "the plan job must stay in shadow mode (ELEF_CI_PLAN_ENFORCE=0)" unless
  plan.fetch("steps").any? { |step| step["env"].is_a?(Hash) && step["env"]["ELEF_CI_PLAN_ENFORCE"] == "0" }

matrix = jobs.fetch("ci-gate")
abort "the result matrix must always run after the plan and every evidence job" unless
  matrix["if"] == "always()" &&
    matrix.fetch("needs").sort == (["plan"] + evidence_jobs).sort

publisher = jobs.fetch("publish-deployment-ref")
abort "deployment publishing must be a lightweight post-merge push job" unless
  publisher["if"] == "github.event_name == 'push' && (github.ref_name == 'dev' || github.ref_name == 'main')" &&
    !publisher.key?("needs")
abort "deployment authorization requires only scoped read access plus ref-write access" unless
  publisher.fetch("permissions") == {
    "contents" => "write",
    "actions" => "read",
    "checks" => "read",
    "pull-requests" => "read"
  }

run_steps = jobs.flat_map do |job_name, job|
  job.fetch("steps", []).filter_map do |step|
    [job_name, step["run"]] if step["run"]
  end
end

desktop_fast_run = run_steps.select { |job_name, _| job_name == "desktop-fast" }.map(&:last).join("\n")
repo_root = File.expand_path("../../../../", __dir__)
quick_commands_json, quick_commands_stderr, quick_commands_status = Open3.capture3(
  "python3", "-c", "import json, runpy; print(json.dumps(runpy.run_path('bin/check')['QUICK_COMMANDS_1']))",
  chdir: repo_root
)
abort "could not load the canonical quick command list: #{quick_commands_stderr}" unless quick_commands_status.success?
JSON.parse(quick_commands_json).each do |command|
  matches = desktop_fast_run.scan(/#{Regexp.escape(command)}(?= && |'|"|\n|\z)/).length
  abort "desktop-fast must run #{command.inspect} exactly once, found #{matches}" unless matches == 1
end
abort "desktop-fast must retain the release CI wiring check" unless desktop_fast_run.scan("npm run check:release-ci").length == 1
abort "desktop-fast must preserve the quick tier's 180-second ceiling" unless desktop_fast_run.include?('test "$elapsed" -lt 180')
abort "desktop-fast must enforce and reap a hard quick-tier deadline for builds and every lane" unless
  desktop_fast_run.include?('timeout --signal=TERM --kill-after=5s "${command_timeout}s" bash -c "$command"') &&
    desktop_fast_run.include?('timeout --signal=TERM --kill-after=5s "${command_timeout}s" bash -c "$lane_command"') &&
    desktop_fast_run.scan('remaining=$((180 - (SECONDS - started)))').length == 2 &&
    desktop_fast_run.scan('command_timeout=$((remaining - 5))').length == 2

abort "the explicit JavaScript file block must stay removed" if
  workflow.to_s.include?("node test/javascript/")

runner_source = File.read(File.expand_path("../../../../apps/desktop/e2e/run.mjs", __dir__))
abort "the runner must keep one sequential shared-web phase" unless
  runner_source.scan('["test", "--project=web"]').length == 1 &&
    runner_source.include?('env.ELEF_E2E_SKIP_WEB !== "1"')
web_phase = runner_source.index('const webResult = spawnSync(playwright, ["test", "--project=web"]')
native_phase = runner_source.index('const desktopResult = spawnSync(webdriverio, ["run", "wdio.conf.js"]')
updater_gate = native_phase && runner_source.index('if (env.ELEF_E2E_PACKAGED_UPDATES === "1") {', native_phase)
updater_phase = updater_gate && runner_source.index('const upgradedResult = spawnSync(webdriverio, ["run", "wdio.conf.js"]', updater_gate)
final_source_assertion = runner_source.index('assert.equal(normalizeLineEndings(desktopSource), expectedDesktopSource)')
abort "the runner must preserve web, native, updater, and final source assertion order" unless
  web_phase && native_phase && updater_gate && updater_phase && final_source_assertion &&
    web_phase < native_phase && native_phase < updater_gate && updater_gate < updater_phase &&
    updater_phase < final_source_assertion
abort "web and desktop scenarios must retain their shared final-source parity gate" unless
  runner_source.include?('const expectedDesktopSource = expectedSharedSource') &&
    runner_source.include?('const expectedWebSource = expectedSharedSource') &&
    runner_source.include?('assert.equal(normalizeLineEndings(desktopSource), expectedDesktopSource)') &&
    runner_source.include?('assert.equal(normalizeLineEndings(JSON.parse(savedSource)), expectedWebSource)')
mac_desktop_run = jobs.fetch("desktop-macos").fetch("steps").find do |step|
  step.fetch("name", "").include?("macOS native and updater scenarios")
end
abort "macOS must run the shared scenario adapter without repeating Chromium web scenarios" unless
  mac_desktop_run&.dig("env", "ELEF_E2E_SKIP_WEB") == "1"

sqlite_run = jobs.fetch("sqlite-test").fetch("steps").find { |step| step["name"] == "Run the full Rails suite on SQLite" }
abort "PR SQLite must run the full Rails suite, including adapter compatibility coverage" unless
  sqlite_run&.fetch("run", "").include?("bin/rails db:test:prepare test") &&
    sqlite_run.fetch("env", {})["ELEF_USE_SQLITE"] == "1"
sqlite_conformance = jobs.fetch("sqlite-test").fetch("steps").find { |step| step["name"] == "Run Rails-backed contract conformance on SQLite" }
abort "PR SQLite must run Rails-backed conformance with the SQLite adapter" unless
  sqlite_conformance&.fetch("run", "").include?("node tests/host-conformance/run-node.js rails") &&
    sqlite_conformance.fetch("run", "").include?("-P tmp/pids/sqlite-conformance-server.pid") &&
    sqlite_conformance.fetch("env", {})["ELEF_USE_SQLITE"] == "1" &&
    sqlite_conformance.fetch("env", {})["ELEF_CONFORMANCE_RAILS_URL"] == "http://127.0.0.1:3101"

sqlite_workflow = YAML.load_file(File.expand_path("../../../../.github/workflows/sqlite-compatibility.yml", __dir__))
sqlite_events = sqlite_workflow["on"] || sqlite_workflow[true]
full_sqlite_commands = sqlite_workflow.fetch("jobs").values.flat_map { |job| job.fetch("steps", []) }.filter_map { |step| step["run"] }
abort "the full SQLite suite must run on dev pushes, on a schedule, and manually" unless
  sqlite_events.dig("push", "branches") == ["dev"] && sqlite_events.key?("schedule") &&
    sqlite_events.key?("workflow_dispatch") &&
    full_sqlite_commands.any? { |run| run.include?("bin/rails db:test:prepare test") }

performance_workflow = YAML.load_file(File.expand_path("../../../../.github/workflows/native-performance.yml", __dir__))
performance_events = performance_workflow["on"] || performance_workflow[true]
abort "native performance must remain outside PR authorization" unless
  performance_events.dig("push", "branches") == ["dev"] && performance_events.key?("schedule") &&
    performance_events.key?("workflow_dispatch") && !performance_events.key?("pull_request") &&
    performance_workflow.fetch("jobs").values.flat_map { |job| job.fetch("steps", []) }.any? do |step|
      step.fetch("run", "").include?("--launch-count 20 --report-runner")
    end
abort "native benchmark must not run in a required CI job" if workflow.to_s.include?("benchmark-native.mjs")

attestation_step = attestation.fetch("steps").find { |step| step["name"] == "Record the tested source tree" }
attestation_run = attestation_step.fetch("run", "")
abort "the attestation must name the required CI jobs and non-gating measurement policy" unless
  attestation_run.include?("schema_version: $schema_version") &&
    attestation_run.include?("required_jobs: $required_jobs") &&
    attestation_run.include?("non_gating_measurements: $non_gating_measurements") &&
    attestation_run.include?('["native-performance"]')
abort "the attestation must record the schema-4 job manifest and shadow plan block" unless
  attestation_run.include?("--argjson schema_version 4") &&
    attestation_run.include?("plan: $plan") &&
    attestation_run.include?('"mode":"shadow"') &&
    attestation_run.include?("tooling/ci_affected.py")
verifier = File.read(File.expand_path("../../../../tooling/release/verify-deployment-authorization", __dir__))
abort "the verifier must validate the benchmark policy and required-job manifest" unless
  verifier.include?(".schema_version == 4") &&
    verifier.include?(".required_jobs == $required_jobs") &&
    verifier.include?('.non_gating_measurements == ["native-performance"]') &&
    verifier.include?('.plan.mode == "shadow"') &&
    verifier.include?(".plan.enforced == false") &&
    verifier.include?('.plan.planner == "tooling/ci_affected.py"')

puts "CI keeps all required checks, runs full Rails and host-conformance coverage on both adapters, and verifies the attested tree before publishing"
