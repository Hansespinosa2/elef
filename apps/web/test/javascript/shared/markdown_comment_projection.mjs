import { build } from "esbuild"
import { fileURLToPath } from "node:url"

const entry = fileURLToPath(new URL("../../../../../packages/work-model/src/markdown_comments.ts", import.meta.url))
const { outputFiles } = await build({
  entryPoints: [entry],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  write: false
})

export const markdownCommentProjectionUrl = `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
