// Run from the repository root against a disposable SQLite test server.
// ELEF_SQLITE_DATABASE must match the test server's dedicated database.
import { createRequire } from "node:module"
import { execFileSync } from "node:child_process"
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { cpus } from "node:os"

const { chromium } = createRequire(new URL("../../../desktop/e2e/package.json", import.meta.url))("playwright")
const origin = new URL(process.env.PAPER_ORIGIN || "http://127.0.0.1:4197")
assert.equal(origin.hostname, "127.0.0.1")
assert.ok(origin.port && origin.port !== "3000")
assert.match(process.env.ELEF_SQLITE_DATABASE ?? "", /^\/tmp\/elef-paper-[\w-]+\.sqlite3$/)
const seed = `
  abort unless Rails.env.test?
  math = File.read("test/fixtures/performance/elef-visual-100-math.md")
  paragraph = "The tide went out before dawn. Across the inlet the light fell on a line of fishing boats and a solitary grey heron. "
  novel = "# Saltwater\\n\\n" + (1..1000).map { |i| "## Chapter #{i}\\n\\n" + paragraph * 30 + "\\n\\n" }.join
  puts [math, novel].map { |source| Document.create!(title: "Paper fixture #{SecureRandom.hex(5)}", source: source).id }.to_json
`
const ids = JSON.parse(execFileSync("bin/rails", ["runner", seed], {
  cwd: "apps/web", encoding: "utf8", env: { ...process.env, RAILS_ENV: "test", ELEF_USE_SQLITE: "1" }
}).trim().split("\n").at(-1))

const samples = Number(process.env.PAPER_SAMPLES || 100)
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM })
const report = { cpu: cpus()[0].model, browser: browser.version(), samples, fixtures: [] }
const percentile = (values, q) => +values.toSorted((a, b) => a - b)[Math.ceil(values.length * q) - 1].toFixed(2)
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1024 } })
  const errors = []
  page.on("pageerror", error => errors.push(error.message))
  for (const [index, id] of ids.entries()) {
    const opens = []
    const name = index ? "prose" : "math"
    const url = new URL("/documents/" + id + "/edit?editor_mode=visual&canvas=1", origin)
    for (let i = 0; i < samples; i++) {
      const response = await page.goto(url.href)
      assert.equal(response.status(), 200)
      await page.waitForFunction(math => {
        const surface = document.querySelector(".cm-editor[data-paper-ready=true]")
        return surface?.querySelector("[contenteditable=true]") && (!math || surface.querySelector("math"))
      }, !index)
      opens.push(await page.evaluate(async () => {
        await document.fonts.ready
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        return performance.now()
      }))
      if (i % 10 === 0) console.log(name, i + 1, opens.at(-1))
    }
    const size = await page.evaluate(prose => {
      const editor = document.querySelector(".source-field").editorController
      const view = editor.view
      const line = view.state.doc.lineAt(Math.floor(view.state.doc.length / 2))
      let number = line.number
      while (number < view.state.doc.lines && !/^[A-Z][a-z]+ /.test(view.state.doc.line(number).text)) number++
      const target = view.state.doc.line(number)
      if (target.length < 20) throw Error("No middle prose found")
      view.dispatch({ selection: { anchor: target.from + 8 }, scrollIntoView: true })
      view.focus()
      const element = view.contentDOM
      let prosePages
      if (prose) {
        // A4 with 16 mm margins. Count only the repeated paragraph text,
        // ignoring space consumed by the chapter headings and page breaks.
        const probe = document.createElement("p")
        probe.style.cssText = "width:178mm;font:18px/1.6 var(--oradia-sans);white-space:normal;visibility:hidden;position:absolute"
        probe.textContent = target.text
        document.body.append(probe)
        prosePages = Math.floor(probe.getBoundingClientRect().height * 1000 * 25.4 / (265 * 96))
        probe.remove()
      }
      return { prosePages, length: editor.value.length, words: editor.value.split(/\s+/).length, paragraphs: view.state.doc.lines,
        line: number, anchor: target.from + 8, lineHeight: getComputedStyle(element).lineHeight }
    }, index === 1)
    if (index) assert.ok(size.prosePages >= 1000)
    await page.waitForTimeout(300)
    const before = await page.evaluate(() => {
      const editor = document.querySelector(".source-field").editorController
      const target = editor.view.contentDOM
      window.timings = []
      const recordCommit = () => {
        const sample = window.timings.at(-1)
        if (sample && sample.commit === undefined) sample.commit = performance.now() - sample.start
      }
      editor.element.addEventListener("elef:editor-selection-change", () => {
        if (window.timings.at(-1)?.key === "ArrowLeft") recordCommit()
      })
      editor.inputTarget.addEventListener("input", recordCommit)
      target.addEventListener("keydown", event => {
        const start = performance.now()
        const timing = { key: event.key, start }
        window.timings.push(timing)
        requestAnimationFrame(() => { timing.frame = performance.now() - start })
      }, true)
      return editor.value
    })
    const text = "the tide turned again ".repeat(5)
    await page.keyboard.type(text)
    for (let i = 0; i < 80; i++) await page.keyboard.press("ArrowLeft")
    await page.waitForTimeout(250)
    const { timings, after, head } = await page.evaluate(() => {
      const editor = document.querySelector(".source-field").editorController
      return { timings: window.timings, after: editor.value, head: editor.selectionStart }
    })
    assert.equal(after === before.slice(0, size.anchor) + text + before.slice(size.anchor), true, "typing round trip")
    assert.equal(head, size.anchor + text.length - 80)
    assert.equal(timings.length, text.length + 80)
    assert.deepEqual(errors, [])
    const summary = { name, size, p99: percentile(opens, .99), worst: Math.max(...opens) }
    for (const [key, values] of [["typing", timings.slice(0, text.length)], ["motion", timings.slice(text.length)]]) {
      assert.ok(values.every(t => Number.isFinite(t.commit) && Number.isFinite(t.frame)))
      summary[key] = { commitP95: percentile(values.map(t => t.commit), .95), frameP95: percentile(values.map(t => t.frame), .95) }
    }
    console.log(summary)
    report.fixtures.push({ ...summary, opens, timings })
    writeFileSync(process.env.PAPER_REPORT || "/tmp/elef-paper-report.json", JSON.stringify(report, null, 2))
  }
  for (const fixture of report.fixtures) assert.ok(fixture.p99 < 5000)
} finally {
  await browser.close()
}
