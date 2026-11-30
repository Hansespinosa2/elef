const source = `export function projectMarkdownComments(markdown) {
  const removedRanges = [...markdown.matchAll(/<!--[\\s\\S]*?-->/g)].map(match => ({ from: match.index, to: match.index + match[0].length }))
  return { removedRanges }
}`

export const markdownCommentProjectionUrl = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
