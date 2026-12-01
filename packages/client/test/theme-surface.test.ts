import assert from "node:assert/strict"
import test from "node:test"
import { parseHTML } from "linkedom"
import { rgbLuminance, surfaceIsDark } from "../src/features/editor/theme_surface.js"

test("shared RGB luminance handles dark, light, and invalid colors", () => {
  assert.equal(rgbLuminance("rgb(0, 0, 0)"), 0)
  assert.equal(rgbLuminance("rgb(255, 255, 255)"), 1)
  assert.equal(rgbLuminance("currentColor"), null)
})

test("surface theme resolution retains explicit theme and image foreground policies", () => {
  const { document } = parseHTML(`
    <html><body>
      <div class="work-theme-dark"><div id="themed"></div></div>
      <div id="image-surface"></div>
      <div id="white-parent"><div id="unknown-surface"></div></div>
    </body></html>
  `)
  const scope = globalThis as Record<string, unknown>
  const previousWindow = scope["window"]
  const previousDocument = scope["document"]
  scope["document"] = document
  scope["window"] = {
    getComputedStyle: (node: Element) => {
      const style = {
        backgroundColor: node === document.body || node.id === "white-parent"
          ? "rgb(255, 255, 255)"
          : node.id === "unknown-surface" ? "lab(0 none none)" : "rgba(0, 0, 0, 0)",
        backgroundImage: node.id === "image-surface" ? "url(surface.png)" : "none",
        color: "rgb(255, 255, 255)",
        getPropertyValue: () => ""
      }
      return style as unknown as CSSStyleDeclaration
    }
  }

  try {
    const themed = document.querySelector("#themed")
    const imageSurface = document.querySelector("#image-surface")
    const unknownSurface = document.querySelector("#unknown-surface")
    assert.ok(themed)
    assert.ok(imageSurface)
    assert.ok(unknownSurface)
    assert.equal(surfaceIsDark(themed, { explicitThemeClasses: true }), true)
    assert.equal(surfaceIsDark(imageSurface), false)
    assert.equal(surfaceIsDark(imageSurface, { backgroundImageUsesForeground: true }), true)
    assert.equal(surfaceIsDark(unknownSurface, { unknownBackgroundIsDark: true }), true)
  } finally {
    if (previousWindow === undefined) delete scope["window"]
    else scope["window"] = previousWindow
    if (previousDocument === undefined) delete scope["document"]
    else scope["document"] = previousDocument
  }
})
