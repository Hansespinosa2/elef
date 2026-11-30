import assert from "node:assert/strict"
import { browser, $ } from "@wdio/globals"
import { execFileSync } from "node:child_process"

const width = () => browser.execute(() => innerWidth)
const zoomKey = chord => execFileSync("xdotool", ["key", "--clearmodifiers", chord])

describe("native zoom recovery", () => {
  it("keeps one scale while switching views, then synchronizes after a full reload", async () => {
    await $("#library-view").waitForDisplayed()
    await $("#library-search").click()
    const unscaled = await width()
    zoomKey("ctrl+equal")
    await browser.waitUntil(async () => Math.abs(await width() - unscaled / 1.1) <= 2)
    const zoomed = await width()
    const work = await $('//*[normalize-space(text())="Legacy presentation"]')
    await work.click()
    await $("#work-view").waitForDisplayed()
    assert.ok(Math.abs(await width() - zoomed) <= 2)
    await browser.execute(() => {
      window.__zoomEvidenceBeforeReload = true
      setTimeout(() => location.reload(), 10)
    })
    await browser.waitUntil(async () => await browser.execute(() =>
      !window.__zoomEvidenceBeforeReload && document.readyState === "complete"
    ))
    await browser.waitUntil(async () => Math.abs(await width() - unscaled) <= 2)
    await browser.execute(() => window.focus())
    zoomKey("ctrl+minus")
    await browser.waitUntil(async () => Math.abs(await width() - unscaled / 0.9) <= 2)
  })
})
