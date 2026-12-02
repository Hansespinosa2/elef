export interface PortableDocumentLinks {
  documentKey: string | null;
  aliases: string[];
}

/** Reads system-managed portable document keys and aliases from front matter. */
export function parsePortableDocumentLinks(source: string = ""): PortableDocumentLinks {
  if (typeof source !== "string") return { documentKey: null, aliases: [] }
  let firstLine: string | null = null
  let closed = false
  const values = new Map<string, string>()
  forEachSourceLine(source, (line, index) => {
    if (index === 0) {
      firstLine = line.replace(/^\uFEFF/, "").trimEnd()
      if (firstLine !== "---") return false
      return true
    }
    if (line.trimEnd() === "---") {
      closed = true
      return false
    }
    if (!closed) {
      const match = line.match(/^(elef_document_key|elef_aliases)\s*:\s*(.*)$/)
      const key = match?.[1]
      const raw = match?.[2] ?? ""
      if (key && !values.has(key)) values.set(key, raw.trim())
    }
    return true
  })
  if (firstLine !== "---" || !closed) return { documentKey: null, aliases: [] }

  let documentKey: string | null = null
  try {
    const value = values.get("elef_document_key")
    if (value) {
      const parsed: unknown = JSON.parse(value)
      if (typeof parsed === "string" && parsed.trim()) documentKey = parsed
    }
  } catch (_error) {
    // Invalid optional portable metadata behaves like an absent value.
  }

  let aliases: string[] = []
  try {
    const parsed: unknown = JSON.parse(values.get("elef_aliases") || "null")
    if (Array.isArray(parsed)) aliases = [...new Set(parsed.filter(value => typeof value === "string" && value.trim()).map((value) => (value as string).trim()))]
  } catch (_error) {
    // Invalid optional portable metadata behaves like an absent value.
  }

  return { documentKey, aliases }
}

/** Iterate lines with constant auxiliary memory instead of split()'s full line array. */
function forEachSourceLine(source: string, visit: (line: string, index: number) => boolean | void): void {
  let offset = 0
  let index = 0
  while (offset <= source.length) {
    // Keep the scanner monotonic. Two indexOf calls per line repeatedly walk
    // the full remaining tail when one newline style is absent.
    let end = offset
    while (end < source.length) {
      const character = source.charCodeAt(end)
      if (character === 10 || character === 13) break
      end += 1
    }
    const line = source.slice(offset, end)
    if (visit(line, index) === false) return
    if (end === source.length) return
    offset = end + (source.charCodeAt(end) === 13 && source.charCodeAt(end + 1) === 10 ? 2 : 1)
    index += 1
  }
}
