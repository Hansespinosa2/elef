import { extractMarkdownSearchProjection, parsePortableDocumentLinks } from "@elef/work-model";

self.addEventListener("message", (event) => {
  const { id, works = [] } = event.data ?? {};
  try {
    const metadata = works.map(({ source, mode }) => ({
      ...extractMarkdownSearchProjection(source, mode),
      aliases: mode === "document" ? parsePortableDocumentLinks(source).aliases : [],
    }));
    self.postMessage({ id, metadata });
  } catch (error) {
    self.postMessage({
      id,
      error: error instanceof Error ? error.message : "Search metadata could not be built.",
    });
  }
});
