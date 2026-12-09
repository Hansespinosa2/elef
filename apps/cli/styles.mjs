import { readFileSync } from "node:fs";
import path from "node:path";

/** Escape literal closing style tags inside embedded CSS without altering semantics. */
function escapeStyleClose(css) {
  return css.replace(/<\/style/gi, "\\3c /style");
}

/** Replace local font-face src lists with data-URI woff2 fonts for standalone HTML. */
function inlineWoff2Fonts(css, cssDir) {
  const fontFaceUrl = /src\s*:\s*([^;{}]+)(;|(?=\}))/g;
  return css.replace(fontFaceUrl, (full, srcValue, terminator) => {
    const woff2Match = /url\(\s*(['"]?)([^)'"\s]+\.woff2)\1\s*\)\s*format\(\s*(['"]?)woff2\3\s*\)/i.exec(srcValue);
    if (!woff2Match) return full;
    const relPath = woff2Match[2];
    if (!relPath || relPath.startsWith("data:") || relPath.startsWith("#")) return full;
    const resolved = path.resolve(cssDir, relPath);
    const b64 = readFileSync(resolved).toString("base64");
    return `src:url(data:font/woff2;base64,${b64}) format("woff2")${terminator}`;
  });
}

/**
 * Compile canonical Elef stylesheets from apps/web/app/assets at build time
 * so the CLI bundle stays self-contained with zero duplicated product CSS.
 */
export function buildStandaloneStyles(repoRoot) {
  const assetsRoot = path.join(repoRoot, "apps", "web", "app", "assets");
  const stylesheetsRoot = path.join(assetsRoot, "stylesheets");

  const tailwindRaw = readFileSync(path.join(assetsRoot, "builds", "tailwind.css"), "utf8");
  const katexDir = path.join(stylesheetsRoot, "katex");
  const katexRaw = readFileSync(path.join(katexDir, "katex.min.css"), "utf8");
  const katexCss = escapeStyleClose(inlineWoff2Fonts(katexRaw, katexDir));

  const appIndex = readFileSync(path.join(stylesheetsRoot, "application.css"), "utf8");
  const layerOrders = [];
  const layerOrderPattern = /^\s*@layer\s+([^;{]+);/gm;
  let orderMatch;
  while ((orderMatch = layerOrderPattern.exec(appIndex)) !== null) {
    layerOrders.push(`@layer ${orderMatch[1].trim()};`);
  }

  const importPattern = /^\s*@import\s+url\(\s*(['"]?)\.\/([^'"\n)]+\.css)\1\s*\)\s+layer\(([^)]+)\)\s*;/gm;
  const importedLayers = [];
  let importMatch;
  while ((importMatch = importPattern.exec(appIndex)) !== null) {
    const relCssPath = importMatch[2];
    const layerName = importMatch[3].trim();
    const fullCssPath = path.join(stylesheetsRoot, relCssPath);
    const rawPart = readFileSync(fullCssPath, "utf8");
    const inlinedPart = inlineWoff2Fonts(rawPart, path.dirname(fullCssPath));
    importedLayers.push(`@layer ${layerName} {\n${inlinedPart}\n}`);
  }

  if (importedLayers.length === 0) {
    throw new Error("Could not resolve @import layers from apps/web/app/assets/stylesheets/application.css");
  }

  const applicationCss = escapeStyleClose([...layerOrders, ...importedLayers].join("\n"));

  return {
    tailwindCss: escapeStyleClose(tailwindRaw),
    katexCss,
    applicationCss,
  };
}

/** Esbuild plugin exposing compiled canonical stylesheets as a virtual module. */
export function createStylesPlugin(repoRoot) {
  let cachedStyles = null;
  return {
    name: "elef-cli-canonical-styles",
    setup(build) {
      build.onResolve({ filter: /^#elef-cli\/styles$/ }, () => ({
        path: "virtual:elef-cli-styles",
        namespace: "elef-cli-styles",
      }));
      build.onLoad({ filter: /.*/, namespace: "elef-cli-styles" }, () => {
        cachedStyles ??= buildStandaloneStyles(repoRoot);
        const contents = `export const ELEF_STYLES = ${JSON.stringify(cachedStyles)};\n`;
        return { contents, loader: "js" };
      });
    },
  };
}
