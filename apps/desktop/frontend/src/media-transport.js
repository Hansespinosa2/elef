const MAX_MEDIA_BYTES = 50 * 1024 * 1024

export function mediaUrlsForWorkFolder(workFolder) {
  const id = encodeURIComponent(workFolder?.id || "")
  if (!id) throw new TypeError("A work folder id is required to build media URLs.")
  const generation = workFolder.library_generation
  if (!Number.isSafeInteger(generation) || generation < 0) {
    throw new TypeError("A library generation is required to build media URLs.")
  }
  return {
    previewUrl: `elef-preview://localhost/${id}?library_generation=${generation}`,
    uploadUrl: `elef-upload://localhost/${id}?libraryGeneration=${generation}`,
    assetBaseUrl: `elefasset://localhost/${id}?library_generation=${generation}`
  }
}

export function createMediaFetch({ invoke, fetchImpl = globalThis.fetch.bind(globalThis) }) {
  return async (input, init = {}) => {
    let url
    try {
      url = new URL(typeof input === "string" ? input : input.url)
    } catch (_error) {
      return fetchImpl(input, init)
    }
    if (url.protocol !== "elef-upload:") return fetchImpl(input, init)

    if ((init.method || "GET").toUpperCase() !== "POST") {
      return jsonResponse({ error: "Media uploads require POST." }, 405)
    }
    const file = init.body instanceof FormData ? init.body.get("file") : null
    if (!(file instanceof Blob)) return jsonResponse({ error: "Choose a media file to upload." }, 400)
    if (file.size === 0 || file.size > MAX_MEDIA_BYTES) {
      return jsonResponse({ error: "Media files must be between 1 byte and 50 MB." }, 413)
    }
    const workFolderPath = url.pathname.slice(1).split("/")
    let workFolderId
    try {
      workFolderId = decodeURIComponent(workFolderPath[0])
    } catch (_error) {
      return jsonResponse({ error: "The media upload destination is invalid." }, 400)
    }
    if (url.hostname !== "localhost" || workFolderPath.length !== 1 || !workFolderId || workFolderId.includes("/")) {
      return jsonResponse({ error: "The media upload destination is invalid." }, 400)
    }
    const libraryGeneration = Number(url.searchParams.get("libraryGeneration"))
    if (!Number.isSafeInteger(libraryGeneration) || libraryGeneration < 0) {
      return jsonResponse({ error: "Reopen this Work before adding media." }, 409)
    }

    try {
      const rawBytes = new Uint8Array(await file.arrayBuffer())
      const result = await invoke("upload_asset", rawBytes, {
        headers: {
          // Tauri assigns content-type to raw IPC bodies. Carry the browser's
          // hint separately and let Rust verify it against the file signature.
          "x-elef-declared-media-type": file.type || "application/octet-stream",
          "x-elef-work-id": workFolderId,
          "x-elef-library-generation": String(libraryGeneration),
          "x-elef-filename": encodeURIComponent(file.name || "image"),
          "x-elef-fit": init.body.get("fit") || "contain"
        }
      })
      return jsonResponse(result, 201)
    } catch (error) {
      const status = error?.code === "too_large" ? 413 : 422
      return jsonResponse({ error: error?.message || "Media could not be uploaded." }, status)
    }
  }
}

function jsonResponse(payload, status) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" }
  })
}
