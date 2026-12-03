import assert from "node:assert/strict"
import { readFile, readdir } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
const ci = await readFile(path.join(repoRoot, ".github/workflows/ci.yml"), "utf8")
const release = await readFile(path.join(repoRoot, ".github/workflows/desktop-release.yml"), "utf8")
const rootPackage = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"))
const tierRunner = await readFile(path.join(repoRoot, "bin/check"), "utf8")
const workflowDirectory = path.join(repoRoot, ".github/workflows")
const workflowFiles = (await readdir(workflowDirectory)).filter(file => file.endsWith(".yml"))
const workflows = new Map(await Promise.all(workflowFiles.map(async file => [
  file,
  await readFile(path.join(workflowDirectory, file), "utf8")
])))
const prHygiene = workflows.get("pr-hygiene.yml")
const pdfEvidence = workflows.get("pdf-export-evidence.yml")
const slowLane = workflows.get("slow-lane.yml")
const dependabot = await readFile(path.join(repoRoot, ".github/dependabot.yml"), "utf8")

function jobBlock(workflow, file, name) {
  const headings = [...workflow.matchAll(/^  ([a-z0-9_-]+):$/gm)]
  const index = headings.findIndex(match => match[1] === name)
  assert.ok(index >= 0, `${file} is missing the ${name} job`)
  const start = headings[index].index
  const end = index + 1 < headings.length ? headings[index + 1].index : workflow.length
  return workflow.slice(start, end)
}

function needsList(block, file, name) {
  const match = block.match(/\n    needs: \[([^\]]+)\]/)
  assert.ok(match, `${file} ${name} must declare its evidence jobs as an inline needs list`)
  return match[1].split(",").map(entry => entry.trim()).filter(entry => entry.length > 0)
}

function runBodies(workflow) {
  const lines = workflow.split("\n")
  const bodies = []
  for (let index = 0; index < lines.length; index += 1) {
    const header = /^([ ]*)(-[ ]+)?run:\s*[|>]([+-]?[1-9][+-]?|[+-])?(?:[ ]+#.*)?\s*$/.exec(lines[index])
    if (!header) continue
    const keyIndent = header[1].length + (header[2]?.length ?? 0)
    const parentIndent = Math.max(0, keyIndent - 2)
    const explicitIndent = header[3]?.match(/[1-9]/)
    let bodyIndent = explicitIndent ? keyIndent + Number(explicitIndent[0]) : null
    const body = []
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      const line = lines[cursor]
      if (line.trim()) {
        const lineIndent = line.match(/^[ ]*/)[0].length
        if (bodyIndent === null) {
          if (lineIndent <= parentIndent) break
          bodyIndent = lineIndent
        } else if (lineIndent < bodyIndent) {
          break
        }
      }
      body.push(line)
    }
    bodies.push(body.join("\n"))
  }
  return bodies
}

function actionReferences(workflow) {
  return [...workflow.matchAll(/^[ ]*(?:-[ ]+)?uses:\s*([^\s#]+)/gm)].map(match => match[1])
}

function stepBlock(workflow, stepStart) {
  const lineEnd = workflow.indexOf("\n", stepStart)
  const line = workflow.slice(stepStart, lineEnd < 0 ? workflow.length : lineEnd)
  const sequenceUses = /^([ ]*)-[ ]+uses:/.exec(line)
  const propertyUses = /^([ ]*)uses:/.exec(line)
  assert.ok(sequenceUses || propertyUses, "step parser must start on a uses field")
  const indentation = sequenceUses ? sequenceUses[1].length : propertyUses[1].length - 2
  let blockStart = stepStart

  if (!sequenceUses) {
    const before = workflow.slice(0, stepStart)
    const sequenceItem = new RegExp(`^${" ".repeat(indentation)}- `, "gm")
    const precedingItems = [...before.matchAll(sequenceItem)]
    assert.ok(precedingItems.length > 0, "uses fields must belong to a workflow step")
    blockStart = precedingItems.at(-1).index
  }

  const blockLines = workflow.slice(blockStart).split("\n")
  let consumed = blockLines[0].length + 1
  let blockEnd = workflow.length
  for (const candidate of blockLines.slice(1)) {
    const candidateIndent = candidate.match(/^[ ]*/)[0].length
    if (candidate.trim() && candidateIndent <= indentation) {
      blockEnd = blockStart + consumed
      break
    }
    consumed += candidate.length + 1
  }
  return workflow.slice(blockStart, blockEnd)
}

function assertStableRustToolchains(workflow, file) {
  for (const match of workflow.matchAll(/^[ ]*(?:-[ ]+)?uses:\s*dtolnay\/rust-toolchain@[0-9a-f]{40}\s*(?:#.*)?$/gm)) {
    const block = stepBlock(workflow, match.index)
    assert.match(block, /\n\s+with:\n\s+toolchain:\s+stable(?:\s|$)/, `${file} must specify stable explicitly when rust-toolchain is SHA-pinned`)
  }
}

const parserCanary = [
  "jobs:",
  "  scan_ruby:",
  "    steps:",
  "      - uses: actions/checkout@0123456789012345678901234567890123456789",
  "      - run: >- # folded shell canary",
  "          echo ${{ github.ref_name }}",
  "      - name: Explicit indentation canary",
  "        run: |2- # explicit indentation canary",
  "          echo ${{ github.base_ref }}"
].join("\n")
assert.deepEqual(actionReferences(parserCanary), ["actions/checkout@0123456789012345678901234567890123456789"])
assert.deepEqual(runBodies(parserCanary), [
  "          echo ${{ github.ref_name }}",
  "          echo ${{ github.base_ref }}"
])
assert.match(parserCanary, /^  ([a-z0-9_-]+):$/m, "job parsing must recognize underscore IDs such as scan_ruby")
const rustPinCanary = [
  "jobs:",
  "  audit:",
  "    steps:",
  "      - name: Set up Rust",
  "        uses: dtolnay/rust-toolchain@0123456789012345678901234567890123456789 # reviewed pin"
].join("\n")
assert.throws(() => assertStableRustToolchains(rustPinCanary, "canary"), /must specify stable explicitly/)
assert.doesNotThrow(() => assertStableRustToolchains(`${rustPinCanary}\n        with:\n          toolchain: stable`, "canary"))
assert.doesNotThrow(() => assertStableRustToolchains([
  "jobs:",
  "  audit:",
  "    steps:",
  "      - uses: dtolnay/rust-toolchain@0123456789012345678901234567890123456789 # reviewed pin",
  "        with:",
  "          toolchain: stable"
].join("\n"), "sequence canary"))

// Every external Action is pinned to an immutable commit. Dependabot keeps
// those reviewed pins current through the github-actions ecosystem updater.
assert.match(dependabot, /package-ecosystem:\s*github-actions/, "Dependabot must update pinned GitHub Actions")
for (const [file, workflow] of workflows) {
  const actionRefs = actionReferences(workflow)
  for (const reference of actionRefs) {
    if (reference.startsWith("./")) continue
    assert.match(reference, /@[0-9a-f]{40}$/, `${file} action must use a full commit SHA: ${reference}`)
  }
  assertStableRustToolchains(workflow, file)
  assert.match(workflow, /^permissions:\s*(?:\{\}|\n)/m, `${file} must declare top-level permissions`)

  const missingTimeouts = []
  const jobsStart = workflow.search(/^jobs:\s*$/m)
  if (jobsStart >= 0) {
    const jobsSource = workflow.slice(jobsStart)
    const jobHeads = [...jobsSource.matchAll(/^  ([a-z0-9_-]+):\s*$/gm)]
    for (let index = 0; index < jobHeads.length; index += 1) {
      const start = jobHeads[index].index
      const end = index + 1 < jobHeads.length ? jobHeads[index + 1].index : jobsSource.length
      const block = jobsSource.slice(start, end)
      if (!/^    timeout-minutes:\s*\d+\s*$/m.test(block)) missingTimeouts.push(jobHeads[index][1])
    }
  }
  assert.deepEqual(missingTimeouts, [], `${file} jobs need explicit timeout-minutes`)

  const interpolatedRuns = runBodies(workflow).filter(body => /\$\{\{/.test(body))
  assert.deepEqual(interpolatedRuns, [], `${file} must pass workflow values to shell steps through env, not expression interpolation`)
  assert.doesNotMatch(workflow, /^[ ]*(?:-[ ]+)?run:\s*[^|>\n].*\$\{\{/m, `${file} inline shell commands must not interpolate expressions`)
}

// The evidence artifact remains manual-only, and release writes are scoped
// to the jobs that create or publish a release.
assert.doesNotMatch(pdfEvidence, /^  push:\s*$/m, "PDF evidence must not retain branch-only temporary push triggers")
const releasePermissions = new Map(["macos", "arch-asset", "publish", "aur-publish"].map(name => [name, jobBlock(release, "desktop-release.yml", name)]))
assert.match(release, /^permissions:\s*\{\}\s*$/m, "desktop release must default to no permissions")
assert.match(releasePermissions.get("macos"), /permissions:\n      contents: write/, "macOS release creation needs only contents write")
assert.match(releasePermissions.get("arch-asset"), /permissions:\n      contents: write/, "Arch release uploads need only contents write")
assert.match(releasePermissions.get("publish"), /permissions:\n      contents: write/, "release publication needs only contents write")
assert.match(releasePermissions.get("aur-publish"), /permissions:\n      contents: write/, "AUR publication must update the public release notes after publishing")

assert.match(prHygiene, /if: github\.actor != 'dependabot\[bot\]'/, "description hygiene must use the actor identity for Dependabot")
assert.doesNotMatch(prHygiene, /startsWith\([^\n]*dependabot\//, "PR hygiene must not infer the actor from the branch prefix")
assert.match(prHygiene, /pull-requests: read/, "description hygiene needs read access to enumerate PR files")
assert.match(prHygiene, /github\.rest\.pulls\.listFiles/, "description hygiene must pass changed paths to the screenshot policy")
assert.match(slowLane, /SLOW_LANE_RESULT: \$\{\{ needs\.slow-lane-full\.result \}\}/, "slow-lane result must enter the shell through the environment")

// CI keeps its existing triggers: pull requests, pushes to dev/main, manual dispatch.
assert.match(ci, /\n  pull_request:\n/, "CI must keep running for pull requests")
assert.match(ci, /\n  push:\n    branches: \[ main, dev \]\n/, "CI must keep running on dev and main pushes")

// The Arch package gate runs in the pinned official container.
const archPackage = jobBlock(ci, "ci.yml", "arch-package")
assert.ok(archPackage.includes("docker run --rm --pull=always"), "the arch-package job must always pull a fresh image")
assert.ok(archPackage.includes("--platform linux/amd64"), "the arch-package job must pin the x86-64 platform")
assert.ok(archPackage.includes("bash apps/desktop/scripts/arch_package_ci.sh"), "the arch-package job must run the Arch gate script")
assert.ok(archPackage.includes("ELEF_BUILD_SHA: ${{ github.sha }}"), "the arch-package job must build the exact pushed SHA")

// Every workflow Arch image reference stays pinned, and all three agree on one digest.
const pinnedImages = [...(ci + release).matchAll(/ghcr\.io\/archlinux\/archlinux@(sha256:[0-9a-f]{64})/g)]
assert.ok(pinnedImages.length >= 3, "expected pinned Arch image references in the CI and release workflows")
assert.equal(new Set(pinnedImages.map(match => match[1])).size, 1, "every workflow Arch image reference must pin the same digest")

// Both desktop suites build the Dev profile and run the profile and fixture gates.
for (const job of ["desktop", "desktop-macos"]) {
  const block = jobBlock(ci, "ci.yml", job)
  assert.ok(block.includes("--profile=dev"), `the ${job} job must build the Dev frontend profile`)
  assert.ok(block.includes("npm run check:desktop-profiles"), `the ${job} job must run the Stable/Dev profile gate`)
  assert.ok(block.includes("npm run check:release-fixtures"), `the ${job} job must run the release fixture gate`)
}

// The fast tier re-verifies the Gate A wiring on every pull request.
assert.ok(jobBlock(ci, "ci.yml", "desktop-fast").includes("npm run check:release-ci"), "desktop-fast must run this checker")

// The shadow plan and result matrix stay informational: they compute and
// report, but never gate anything.
const plan = jobBlock(ci, "ci.yml", "plan")
assert.ok(plan.includes("tooling/ci_affected.py"), "the plan job must compute the affected-job plan")
assert.ok(plan.includes("shadow"), "the plan job must stay in shadow mode")
assert.ok(plan.includes('ELEF_CI_PLAN_ENFORCE: "0"'), "the plan job must not enforce skips")
const matrix = jobBlock(ci, "ci.yml", "ci-gate")
assert.ok(matrix.includes("always()"), "ci-gate must always publish its matrix")
assert.ok(matrix.includes("plan"), "ci-gate must aggregate the shadow plan")

// Gate A aggregates every evidence job, records the exact SHA, and re-verifies itself.
const gate = jobBlock(ci, "ci.yml", "release-gate")
const evidenceJobs = [
  "desktop-fast",
  "scan_ruby",
  "scan_js",
  "test",
  "sqlite-test",
  "system-test",
  "affected",
  "desktop",
  "arch-package",
  "desktop-macos",
  "renderer-macos",
  "production-smoke",
  "development-smoke"
]
assert.deepEqual(needsList(gate, "ci.yml", "release-gate").sort(), [...evidenceJobs].sort(), "release-gate must wait for every evidence job exactly once")
assert.ok(!needsList(gate, "ci.yml", "release-gate").some(job => job === "plan" || job === "ci-gate"), "release-gate must never wait for the plan or matrix jobs")
const attestation = jobBlock(ci, "ci.yml", "record-ci-attestation")
assert.ok(!needsList(attestation, "ci.yml", "record-ci-attestation").some(job => job === "plan" || job === "ci-gate"), "record-ci-attestation must never wait for the plan or matrix jobs")
assert.deepEqual(needsList(attestation, "ci.yml", "record-ci-attestation").sort(), [...evidenceJobs].sort(), "record-ci-attestation must wait for the same evidence jobs as release-gate")
const manifestMatch = attestation.match(/required_jobs='(\[[^']+\])'/)
assert.ok(manifestMatch, "the attestation must include its required evidence job manifest")
assert.deepEqual(JSON.parse(manifestMatch[1]), evidenceJobs, "the attestation manifest must match the release evidence list")
const verifier = await readFile(path.join(repoRoot, "tooling/release/verify-deployment-authorization"), "utf8")
const verifierJobs = verifier.match(/^required_checks=\(([^)]+)\)$/m)
assert.ok(verifierJobs, "deployment authorization must declare its required jobs")
assert.deepEqual(verifierJobs[1].trim().split(/\s+/), evidenceJobs, "deployment authorization must verify the same evidence jobs")
assert.ok(!gate.includes("ref_name =="), "release-gate follows the CI triggers; it must not add a push-only branch condition")
assert.ok(gate.includes("SOURCE_SHA: ${{ github.sha }}"), "release-gate must record the exact gated SHA")
assert.ok(gate.includes("ref: ${{ github.sha }}"), "release-gate must check out the exact gated SHA")
assert.ok(gate.includes("node apps/desktop/scripts/check_release_ci.mjs"), "release-gate must re-verify its own wiring")

// The release workflow is tag-driven: desktop-v* tags only, draft first, then publish.
assert.ok(release.includes('on:\n  push:\n    tags: ["desktop-v*"]\n'), "desktop-release.yml must trigger on desktop-v* tags only")
assert.ok(release.includes("releaseDraft: true"), "the macOS job must open the release as a draft")
assert.ok(release.includes('gh release edit "$RELEASE_TAG" --draft=false'), "the publish job must flip the complete draft to published")
assert.ok(release.includes("--bundles app,dmg"), "the macOS job must ship the app plus DMG bundles")
assert.ok(!release.match(/appimage/i), "the release must not publish AppImage updater artifacts")
assert.equal((release.match(/uploadUpdaterJson: true/g) || []).length, 1, "only the macOS job may write the updater JSON")
for (const token of ["SAFE_UPDATE_ENDPOINT", "ledger", "coordinator", "gh-pages", "pages-publisher"]) {
  assert.ok(!release.toLowerCase().includes(token.toLowerCase()), `the tag-driven release must not reference ${token}`)
}

// The Arch asset job replaces the cut Linux updater job: a plain archive plus sidecars, no updater JSON.
const archAsset = jobBlock(release, "desktop-release.yml", "arch-asset")
assert.ok(archAsset.includes("needs: macos"), "the Arch asset job must follow the macOS draft")
assert.ok(archAsset.includes("elef-${version}-x86_64.tar.zst"), "the Arch asset job must upload the versioned native archive")
assert.ok(archAsset.includes(".sha256"), "the Arch asset job must upload the SHA-256 sidecar")
assert.ok(archAsset.includes(".provenance.json"), "the Arch asset job must upload the provenance sidecar")
assert.ok(!archAsset.includes("uploadUpdaterJson"), "the Arch asset job must not write updater JSON")
assert.ok(!archAsset.includes("latest.json"), "the Arch asset job must not touch the macOS update feed")
assert.deepEqual(needsList(jobBlock(release, "desktop-release.yml", "publish"), "desktop-release.yml", "publish").sort(),
  ["arch-asset", "macos"], "the publish job must wait for the macOS draft and the Arch asset")

// AUR publication runs only after publish, inside its protected environment.
const aurPublish = jobBlock(release, "desktop-release.yml", "aur-publish")
assert.ok(aurPublish.includes("needs: publish"), "AUR publication must wait for the published release")
assert.ok(aurPublish.includes("environment: desktop-aur-publishing"), "AUR publication must use its protected environment")
assert.ok(aurPublish.includes("node apps/desktop/scripts/publish_desktop_aur_minimal.mjs"), "AUR publication must run the minimal tag-flow publisher")

const macos = jobBlock(ci, "ci.yml", "desktop-macos")
assert.ok(macos.includes("cargo audit --file Cargo.lock --deny warnings"), "desktop-macos must audit Rust dependencies")
assert.ok(macos.includes("cargo install cargo-audit --version 0.22.2 --locked"), "desktop-macos must install the pinned audit tool with --locked")
assert.ok(macos.includes("cargo test --manifest-path Cargo.toml --workspace --locked"), "desktop-macos must test the locked Rust dependency graph")
assert.doesNotMatch(ci, /expiry 2026-12-01/, "expired Cargo audit exceptions must be reviewed and renewed")

// Secrets discipline: pull-request CI receives none; the release workflow scopes each secret.
assert.ok(!ci.includes("secrets."), "CI jobs must not receive secrets; pull-request runs stay credential-free")
const releaseSecrets = [...release.matchAll(/secrets\.([A-Z_]+)/g)].map(match => match[1])
assert.ok(releaseSecrets.length > 0, "expected scoped release secrets")
assert.deepEqual([...new Set(releaseSecrets)].sort(), [
  "AUR_SSH_PRIVATE_KEY",
  "TAURI_SIGNING_PRIVATE_KEY",
  "TAURI_SIGNING_PRIVATE_KEY_PASSWORD"
].sort(), "the release workflow must scope exactly the signing and AUR secrets")
assert.ok(aurPublish.includes("secrets.AUR_SSH_PRIVATE_KEY"), "the AUR key must live in the protected AUR job")
assert.ok(!archPackage.includes("secrets.") && !gate.includes("secrets."), "evidence and gate jobs must stay credential-free")

// The gate stays wired into the local tiers: fast unit proof in quick, release evidence in affected.
assert.equal(rootPackage.scripts["check:release-ci"], "node apps/desktop/scripts/check_release_ci.mjs", "the root scripts must expose this checker")
assert.ok(tierRunner.includes('"npm run test:arch-package"'), "bin/check quick must run the Arch package unit suite")
assert.ok(tierRunner.includes('"npm run check:release-fixtures"'), "bin/check affected must run the release fixture gate")
assert.ok(tierRunner.includes('"npm run check:release-ci"'), "bin/check affected must run this checker")
