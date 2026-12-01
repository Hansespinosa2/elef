import assert from "node:assert/strict"
import test from "node:test"
import { markdownCommentProjectionUrl } from "./shared/markdown_comment_projection.mjs"
import { loadPackageBundle, loadPackageSource } from "./shared/package_source.mjs"

const mathSourceUrl = `data:text/javascript;base64,${Buffer.from(await loadPackageBundle("packages/work-model/src/math_source.ts")).toString("base64")}`
const markdownComments = await import(markdownCommentProjectionUrl)
const originalModuleSource = await loadPackageSource("packages/editor-runtime/src/controllers/editor_markdown.ts")
const moduleSource = originalModuleSource
  .replaceAll('"@elef/work-model/math-source"', JSON.stringify(mathSourceUrl))
  .replaceAll('"@elef/work-model/markdown-comments"', JSON.stringify(markdownCommentProjectionUrl))
assert.match(moduleSource, /^import \{ cachedKatex, loadKatex \} from "\.\.\/lib\/katex_loader\.js";/)
assert.doesNotMatch(moduleSource, /globalThis\.katex/)
const source = moduleSource.replace('import { cachedKatex, loadKatex } from "../lib/katex_loader.js"', "const cachedKatex = () => ({ renderToString: () => '<span class=katex>x^2</span>' }); const loadKatex = () => Promise.resolve(cachedKatex())")
const editorMarkdown = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)

test("active display math preserves its block delimiters and line breaks", () => {
  for (const [opening, closing] of [["$$", "$$"], ["\\[", "\\]"]]) {
    const expected = `${opening}\nx=1\n${closing}`
    const activeMath = {
      dataset: { editorMathActive: "true", editorMathOpen: opening, editorMathClose: closing },
      textContent: expected
    }
    const block = {
      querySelectorAll(selector) {
        return selector.includes(":not([data-editor-math-active])") ? [] : [activeMath]
      }
    }

    assert.equal(
      editorMarkdown.markdownForVisibleText(`${opening}\n\n${closing}`, expected, "paragraph", block),
      expected
    )
  }
})

test("an escaped close is literal text, never an active span", () => {
  const sourceNode = {
    textContent: "$\\$",
    parentElement: null,
    replaceWith(fragment) { this.replacement = fragment }
  }
  let treeWalkerUsed = false
  globalThis.document = {
    createTreeWalker() {
      return {
        nextNode() {
          if (treeWalkerUsed) return false
          treeWalkerUsed = true
          this.currentNode = sourceNode
          return true
        }
      }
    },
    createDocumentFragment() { return { children: [], append(node) { this.children.push(node) } } },
    createTextNode(textContent) { return { textContent } },
    createElement() { return {} }
  }
  globalThis.NodeFilter = { SHOW_TEXT: 4 }
  globalThis.window = { getSelection: () => null }

  try {
    assert.equal(editorMarkdown.renderInlineMath({}), 0)
    assert.equal(sourceNode.replacement, undefined)
    const emptyBlock = { querySelectorAll() { return [] } }
    assert.equal(editorMarkdown.markdownForVisibleText("$\\$", "$\\$", "paragraph", emptyBlock), "$\\$")
  } finally {
    delete globalThis.document
    delete globalThis.NodeFilter
    delete globalThis.window
  }
})

test("insertions on both sides of a protected atom commit without leaking markers", async () => {
  const { parseHTML } = await import("linkedom")
  const { document } = parseHTML(
    `<div data-editor-block-id="b1">Inline math: <span class="katex" data-editor-math-source="E = mc^2" data-editor-math-open="$" data-editor-math-close="$" contenteditable="false">ignore</span>.</div>`
  )
  const previousDocument = globalThis.document
  globalThis.document = document
  try {
    const block = document.querySelector("div")
    const result = editorMarkdown.markdownForVisibleText("Inline math:$E = mc^2$", "", "paragraph", block, { documentMode: true })
    assert.equal(result, "Inline math: $E = mc^2$.")
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

test("comments at the end of inline math keep atom counts and later edits aligned", async () => {
  const { parseHTML } = await import("linkedom")
  const { document } = parseHTML(
    '<div>A <span data-editor-math-source="x" data-editor-math-open="$" data-editor-math-close="$" contenteditable="false">x</span> tail!</div>'
  )
  const source = "A $x<!-- note -->$ tail"
  const previousDocument = globalThis.document
  globalThis.document = document
  try {
    const block = document.querySelector("div")
    assert.equal(
      editorMarkdown.markdownForVisibleText(source, "A x tail!", "paragraph", block, { documentMode: true }),
      "A $x<!-- note -->$ tail!"
    )
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

test("commented math before an empty active math keeps atom recovery aligned", async () => {
  const { parseHTML } = await import("linkedom")
  const { document } = parseHTML(
    '<div><span data-editor-math-source="x" data-editor-math-open="$" data-editor-math-close="$" contenteditable="false">x</span> <span data-editor-math-active="true" data-editor-math-open="$$" data-editor-math-close="$$">$$$$</span> tail!</div>'
  )
  const source = "$x<!-- note $phantom$ -->$ $$$$ tail"
  const previousDocument = globalThis.document
  globalThis.document = document
  try {
    const block = document.querySelector("div")
    assert.equal(
      editorMarkdown.markdownForVisibleText(source, "x $$$$ tail!", "paragraph", block, { documentMode: true }),
      "$x<!-- note $phantom$ -->$ $$$$ tail!"
    )
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

test("an empty active inline-math span recovers delimiters split by a hidden note", async () => {
  const { parseHTML } = await import("linkedom")
  const { document } = parseHTML(
    '<div>A <span data-editor-math-active="true" data-editor-math-open="$" data-editor-math-close="$">$$</span> tail</div>'
  )
  const source = "A $<!-- note -->$ tail"
  const previousDocument = globalThis.document
  globalThis.document = document
  try {
    const block = document.querySelector("div")
    assert.equal(
      editorMarkdown.markdownForVisibleText(source, "A $$ tail!", "paragraph", block, { documentMode: true }),
      "A $<!-- note -->$ tail!"
    )
    assert.equal(editorMarkdown.sourceOffsetForVisiblePosition(source, block, 4), source.indexOf(" tail"))
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

test("math atom counting descends through formats using original commented source", async () => {
  const { parseHTML } = await import("linkedom")
  const { document } = parseHTML(
    '<div><strong><span data-editor-math-source="x" data-editor-math-open="$" data-editor-math-close="$" contenteditable="false">x</span></strong> tail!</div>'
  )
  const source = "**$x<!-- note -->$** tail"
  const previousDocument = globalThis.document
  globalThis.document = document
  try {
    const block = document.querySelector("div")
    assert.equal(
      editorMarkdown.markdownForVisibleText(source, "x tail!", "paragraph", block, { documentMode: true }),
      "**$x<!-- note -->$** tail!"
    )
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

test("segmented edits keep a leading source note before a protected math atom", async () => {
  const { parseHTML } = await import("linkedom")
  const { document } = parseHTML(
    '<div><span class="katex" data-editor-math-source="x" data-editor-math-open="$" data-editor-math-close="$" contenteditable="false">rendered</span> tail</div>'
  )
  const previousDocument = globalThis.document
  globalThis.document = document
  try {
    const block = document.querySelector("div")
    const source = "<!-- note -->$x$ tail"
    const changed = editorMarkdown.markdownForVisibleText(source, "", "paragraph", block)
    assert.equal(changed, source)
    assert.equal(markdownComments.projectMarkdownComments(changed).text, "$x$ tail")
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

test("inline math renders through the imported KaTeX module without a global", () => {
  const mathClasses = new Set()
  const mathNode = { dataset: {}, classList: { add: name => mathClasses.add(name) }, contentEditable: null }
  const sourceNode = {
    textContent: "Inline $x^2$ math",
    parentElement: null,
    replaceWith(fragment) { this.replacement = fragment }
  }
  let treeWalkerUsed = false
  const fragments = []
  globalThis.document = {
    createTreeWalker() {
      return {
        nextNode() {
          if (treeWalkerUsed) return false
          treeWalkerUsed = true
          this.currentNode = sourceNode
          return true
        }
      }
    },
    createDocumentFragment() {
      const fragment = { children: [], append(node) { this.children.push(node) } }
      fragments.push(fragment)
      return fragment
    },
    createTextNode(textContent) { return { textContent } },
    createElement() {
      const wrapper = { firstElementChild: null }
      Object.defineProperty(wrapper, "innerHTML", {
        set(value) {
          assert.equal(value, "<span class=katex>x^2</span>")
          wrapper.firstElementChild = mathNode
        }
      })
      return wrapper
    }
  }
  globalThis.NodeFilter = { SHOW_TEXT: 4 }
  globalThis.window = { getSelection: () => null }

  try {
    assert.equal(editorMarkdown.renderInlineMath({}), 1)
    assert.equal(mathNode.dataset.editorMathSource, "x^2")
    assert.equal(mathClasses.has("editor-live-math-display"), false)
    assert.equal(Object.hasOwn(globalThis, "katex"), false)
    assert.equal(fragments.length, 1)
  } finally {
    delete globalThis.document
    delete globalThis.NodeFilter
    delete globalThis.window
  }
})

test("completing display math leaves an insertion text node outside the atom", async () => {
  const { parseHTML } = await import("linkedom")
  for (const source of ["$$x^2$$", "\\[x^2\\]"]) {
    const { document } = parseHTML("<div><p></p></div>")
    const block = document.querySelector("div")
    const paragraph = block.querySelector("p")
    const sourceNode = document.createTextNode(source)
    paragraph.append(sourceNode)
    const selection = {
      isCollapsed: true,
      anchorNode: sourceNode, focusNode: sourceNode,
      anchorOffset: source.length, focusOffset: source.length,
      setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset) {
        Object.assign(this, { anchorNode, anchorOffset, focusNode, focusOffset })
      }
    }
    const previous = Object.fromEntries(["document", "NodeFilter", "window"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
    Object.assign(globalThis, { document, NodeFilter: { SHOW_TEXT: 4 }, window: { getSelection: () => selection } })
    try {
      assert.equal(editorMarkdown.renderInlineMath(block), 1)
      const atom = block.querySelector("[data-editor-math-source]")
      assert.ok(atom)
      assert.equal(selection.focusNode.nodeType, 3)
      assert.equal(selection.focusNode.previousSibling, atom)
      assert.equal(selection.focusOffset, 0)
      // Model native insertion at the returned text caret and reconcile it.
      selection.focusNode.textContent = " after"
      assert.equal(atom.textContent, "x^2")
      assert.equal(editorMarkdown.markdownForVisibleText(source, "", "paragraph", block, { documentMode: true }), `${source} after`)
    } finally {
      for (const [key, descriptor] of Object.entries(previous)) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else delete globalThis[key]
      }
    }
  }
})
