export function createPreviewFetch({ renderer, getContext = () => ({}), fetchImpl = globalThis.fetch.bind(globalThis), onEvent = () => {}, onFailure = () => {} }) {
  const trace = (event) => {
    try {
      onEvent({ time: performance.now(), ...event })
    } catch (_error) {
      // Diagnostics must never change preview behavior.
    }
  }

  return async (input, init = {}) => {
    const url = typeof input === "string" ? input : input?.url || ""
    if (!url.startsWith("elef-preview://localhost/")) {
      trace({ stage: "passthrough", url })
      return fetchImpl(input, init)
    }

    try {
      const requestUrl = new URL(url)
      const requestPath = requestUrl.pathname.slice(1)
      const generationValues = requestUrl.searchParams.getAll("library_generation")
      const requestGeneration = generationValues.length === 1 ? Number(generationValues[0]) : NaN
      let requestWorkId = ""
      try {
        requestWorkId = decodeURIComponent(requestPath)
      } catch (_error) {
        // Invalid path encoding is reported as a stale/invalid preview below.
      }
      if (
        requestUrl.hostname !== "localhost" ||
        !requestWorkId || requestWorkId.includes("/") ||
        !Number.isSafeInteger(requestGeneration) || requestGeneration < 0
      ) {
        throw new Error("This preview request is no longer bound to an active Work.")
      }
      trace({ stage: "request", url })
      const body = init.body
      if (!(body instanceof FormData)) throw Object.assign(new Error("Preview request was invalid."), { code: "invalid_input" })
      const fieldName = [...body.keys()].find((key) => key.endsWith("[source]"))
      const source = fieldName ? String(body.get(fieldName) || "") : ""
      trace({ stage: "context-start", sourceLength: source.length })
      const context = await getContext(source)
      trace({ stage: "context-ready", documentCount: context.documentNodes?.length || 0 })
      if (context.workId !== requestWorkId || context.libraryGeneration !== requestGeneration) {
        throw new Error("This preview request is no longer bound to an active Work.")
      }
      trace({ stage: "render-start" })
      const result = await renderer.render({
        source,
        kind: context.kind || "presentation",
        title: context.title || "Untitled",
        workId: context.workId || "",
        mediaBaseUrl: context.mediaBaseUrl || "",
        documentNodes: context.documentNodes || []
      })
      trace({ stage: "render-ready", hasHtml: typeof result?.html === "string" })
      return jsonResponse(result)
    } catch (error) {
      try {
        onFailure()
      } catch (_diagnosticError) {
        // Diagnostics must never change preview behavior.
      }
      trace({ stage: "error", name: error?.name || "Error", message: error?.message || String(error) })
      return jsonResponse({ html: null, warnings: [error.message || "Preview could not be rendered."], editor_map: null }, 422)
    }
  }
}

function jsonResponse(payload, status = 200) {
  const response = new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" }
  })
  Object.defineProperty(response, "json", { value: () => Promise.resolve(payload) })
  return response
}
