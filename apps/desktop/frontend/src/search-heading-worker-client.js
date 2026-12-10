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
      request.abortController?.abort(error);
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

  function createPendingRequest(id, abortController = null) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        failAll(Object.assign(new Error("The search worker timed out."), { code: "search_timeout" }));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, abortController });
    });
  }

  function rejectRequest(id, error) {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    clearTimeout(request.timer);
    request.abortController?.abort(error);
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
      const abortController = new AbortController();
      const { signal } = abortController;
      const result = createPendingRequest(id, abortController);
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
              if (signal.aborted) return;
              const sendChunk = (chunk) => {
                if (signal.aborted) return;
                currentWorker.postMessage({
                  id,
                  type: "chunk",
                  workId: String(work.workId),
                  chunk: String(chunk ?? ""),
                });
              };
              const shouldFinish = work.sourceStreamRequired === true
                ? (await streamSource(work, sendChunk, { signal, requestId: id })) !== false
                : (sendChunk(work.source), true);
              if (signal.aborted) return;
              currentWorker.postMessage({
                id,
                type: shouldFinish ? "finish_work" : "skip_work",
                workId: String(work.workId),
              });
            }
          } catch (error) {
            if (signal.aborted) return;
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
