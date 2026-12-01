import { omitMarkdownComments, projectMarkdownComments } from "./markdown_comments.js"
import { initialFrontMatter } from "./style_vocab.js"

// First-h1 extraction shared by every host. This lives outside the document
// link/graph slices on purpose: the desktop Stable profile excludes those
// modules from its bundle (OQ-A4), but host code such as the Tauri title
// sync still needs the heading. Pure string parsing, no link machinery.
interface CodeFence {
  character: string;
  length: number;
}

export function extractFirstMarkdownHeading(source: string = ""): string | null {
  if (typeof source !== "string") return null
  const frontMatter = initialFrontMatter(source)
  const projection = frontMatter ? projectMarkdownComments(source) : null
  const visibleSource = projection?.text ?? omitMarkdownComments(source)
  const bodyStart = frontMatter && projection ? projection.projectedOffset(frontMatter.bodyStart) : 0
  const lines = visibleSource.slice(bodyStart).split(/\r\n?|\n/)

  let fence: CodeFence | null = null
  for (const line of lines) {
    let marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
    if (marker?.[1]?.startsWith("`") && (marker[2] ?? "").includes("`")) marker = null
    if (marker) {
      const run = marker[1] ?? ""
      const rest = marker[2] ?? ""
      if (!fence) fence = { character: run[0] ?? "", length: run.length }
      else if (run[0] === fence.character && run.length >= fence.length && !rest.trim()) fence = null
      continue
    }
    if (fence) continue

    const heading = line.match(/^\s{0,3}#(?!#)(?:[ \t]+(.*?))?[ \t]*$/)
    const title = heading?.[1]?.replace(/(?:^|[ \t]+)#+[ \t]*$/, "").trim()
    if (title) return title
  }
  return null
}
