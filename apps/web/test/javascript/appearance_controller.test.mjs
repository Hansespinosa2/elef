import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const testPath = fileURLToPath(import.meta.url)
const importmapPath = path.resolve(path.dirname(testPath), "../../config/importmap.rb")

test("Rails importmap pins the shared appearance source mapper", async () => {
  const importmap = await readFile(importmapPath, "utf8")
  assert.match(importmap, /pin "@elef\/work-model", to: "elef-work-model\.js"/)
  assert.match(importmap, /pin "@elef\/work-model\/art-source", to: "art-source\.js"/)
  assert.match(importmap, /pin "@elef\/work-model\/heading", to: "heading\.js"/)
  assert.match(importmap, /pin "@elef\/work-model\/portable-metadata", to: "portable-metadata\.js"/)
  assert.match(importmap, /pin "@elef\/work-model\/style-vocab", to: "style-vocab\.js"/)
})
