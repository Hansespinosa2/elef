const SEARCH_HEADING_TIMEOUT_MS = 120_000;

export function createSearchHeadingWorkerClient({
  WorkerClass = globalThis.Worker,
  workerUrl = new URL("./search-heading-worker.js", import.meta.url),
  timeoutMs = SEARCH_HEADING_TIMEOUT_MS,
} = {}) {
  let worker = null;
  let nextId = 0;
  const pending = new Map();

  function failAll(error) {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
    worker?.terminate();
    worker = null;
  }

  function ensureWorker() {
    if (worker) return worker;
    if (typeof WorkerClass !== "function") {
      throw Object.assign(new Error("Search workers are unavailable."), { code: "unsupported" });
    }
    worker = new WorkerClass(workerUrl, { type: "module", name: "elef-search-indexer" });
    worker.addEventListener("message", ({ data }) => {
      const request = pending.get(data?.id);
      if (!request) return;
      pending.delete(data.id);
      clearTimeout(request.timer);
      if (data.error) request.reject(new Error(String(data.error)));
      else request.resolve(data.metadata);
    });
    worker.addEventListener("error", () => {
      failAll(Object.assign(new Error("The search worker stopped unexpectedly."), { code: "search_worker_error" }));
    });
    return worker;
  }

  function createPendingRequest(id) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const request = pending.get(id);
        pending.delete(id);
        request?.reject(Object.assign(new Error("Search indexing took too long."), { code: "search_timeout" }));
        failAll(Object.assign(new Error("The search worker timed out."), { code: "search_timeout" }));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
    });
  }

  function rejectRequest(id, error) {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    clearTimeout(request.timer);
    request.reject(error);
  }

  return {
    extract(works) {
      const id = ++nextId;
      const result = createPendingRequest(id);
      try {
        ensureWorker().postMessage({ id, works });
      } catch (error) {
        rejectRequest(id, error);
      }
      return result;
    },
    extractStreaming(works, streamSource) {
      const id = ++nextId;
      if (typeof streamSource !== "function") return Promise.reject(new TypeError("A source stream is required."));
      const result = createPendingRequest(id);
      try {
        const currentWorker = ensureWorker();
        currentWorker.postMessage({
          id,
          type: "begin",
          works: works.map(({ workId, kind, source, sourceStreamRequired }) => ({
            workId: String(workId),
            kind: String(kind ?? "document"),
            sourceStreamRequired: sourceStreamRequired === true,
            source: sourceStreamRequired === true ? "" : String(source ?? ""),
          })),
        });
        void (async () => {
          try {
            for (const work of works) {
              const sendChunk = (chunk) => {
                currentWorker.postMessage({
                  id,
                  type: "chunk",
                  workId: String(work.workId),
                  chunk: String(chunk ?? ""),
                });
              };
              const shouldFinish = work.sourceStreamRequired === true
                ? (await streamSource(work, sendChunk)) !== false
                : (sendChunk(work.source), true);
              currentWorker.postMessage({
                id,
                type: shouldFinish ? "finish_work" : "skip_work",
                workId: String(work.workId),
              });
            }
          } catch (error) {
            currentWorker.postMessage({ id, type: "abort" });
            rejectRequest(id, error);
          }
        })();
      } catch (error) {
        rejectRequest(id, error);
      }
      return result;
    },
    terminate() {
      failAll(Object.assign(new Error("Search indexing was cancelled."), { code: "search_cancelled" }));
    },
  };
}
