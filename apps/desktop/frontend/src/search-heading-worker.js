import { extractMarkdownSearchProjection, parsePortableDocumentLinks } from "@elef/work-model";

const streamedRequests = new Map();

self.addEventListener("message", (event) => {
  const { id, type, works = [], workId, chunk = "" } = event.data ?? {};
  if (type === "begin") {
    streamedRequests.set(id, {
      works: works.map((work) => ({ ...work, source: "" })),
      byId: new Map(works.map((work, index) => [String(work.workId), index])),
      metadata: new Array(works.length),
      completed: 0,
    });
    return;
  }
  if (type === "abort") {
    streamedRequests.delete(id);
    return;
  }
  if (type === "skip_work") {
    const request = streamedRequests.get(id);
    const index = request?.byId.get(String(workId));
    if (!request || index === undefined) return;
    request.works[index].source = "";
    request.metadata[index] = {
      headingText: "",
      headingCheckpoints: [],
      aliases: [],
      sourceRemovedRanges: [],
      commentProjectionComplete: false,
    };
    request.completed += 1;
    if (request.completed === request.works.length) {
      streamedRequests.delete(id);
      self.postMessage({ id, metadata: request.metadata });
    }
    return;
  }
  if (type === "chunk" || type === "finish_work") {
    const request = streamedRequests.get(id);
    const index = request?.byId.get(String(workId));
    if (!request || index === undefined) return;
    const work = request.works[index];
    if (type === "chunk") {
      work.source += String(chunk);
      return;
    }
    try {
      const source = work.source;
      work.source = "";
      request.metadata[index] = buildMetadata(source, work.kind);
      work.source = "";
      request.completed += 1;
      if (request.completed === request.works.length) {
        streamedRequests.delete(id);
        self.postMessage({ id, metadata: request.metadata });
      }
    } catch (error) {
      streamedRequests.delete(id);
      self.postMessage({
        id,
        error: error instanceof Error ? error.message : "Search metadata could not be built.",
      });
    }
    return;
  }

  try {
    const metadata = works.map(({ source, mode }) => buildMetadata(String(source ?? ""), mode));
    self.postMessage({ id, metadata });
  } catch (error) {
    self.postMessage({
      id,
      error: error instanceof Error ? error.message : "Search metadata could not be built.",
    });
  }
});

function buildMetadata(source, mode) {
  const projection = extractMarkdownSearchProjection(source, mode);
  return {
    ...projection,
    aliases: projection.commentProjectionComplete && mode === "document"
      ? parsePortableDocumentLinks(source).aliases
      : [],
  };
}
