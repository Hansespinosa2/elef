// ElefHost over Tauri invoke against the desktop command surface.
// Transport policy: the library root is a single workspace ("local"); search
// is ranked inside local-store with the WorkSearch weights
// (apps/web/app/services/work_search.rb) over titles plus work sources;
// delete is dialog-mediated in production, so automation runs with
// deleteProgrammatic: false. Exported bytes come from the e2e harness export
// file; import takes archive bytes through import_elef_bytes.
import { createPortSession } from "@elef/client/port-session";
import { extractFirstMarkdownHeading } from "@elef/work-model";
import { Channel } from "@tauri-apps/api/core";
import { createSearchHeadingWorkerClient } from "./search-heading-worker-client.js";
import { getCurrentWebview } from "@tauri-apps/api/webview";

const DEFAULT_ZOOM = 100;
const MIN_ZOOM = 50;
const MAX_ZOOM = 200;
const ZOOM_STEP = 10;
const SEARCH_STREAM_CLIENT_ID = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);
let nextSearchStreamId = 0;

export function installDesktopZoom(target, {
  webview = getCurrentWebview(),
  isMac = target.navigator.userAgent.includes("Macintosh"),
} = {}) {
  let zoom;
  let pending = Promise.resolve();

  function changeZoom(action) {
    pending = pending.then(async () => {
      const current = zoom ?? DEFAULT_ZOOM;
      let next;
      switch (action) {
        case "zoom-in": next = Math.min(current + ZOOM_STEP, MAX_ZOOM); break;
        case "zoom-out": next = Math.max(current - ZOOM_STEP, MIN_ZOOM); break;
        case "reset-zoom": next = DEFAULT_ZOOM; break;
        default: return;
      }
      if (next === zoom) return;
      await webview.setZoom(next / DEFAULT_ZOOM);
      zoom = next;
    }).catch(error => console.error("Could not change desktop zoom", error));
    return pending;
  }

  void changeZoom("reset-zoom");
  target.addEventListener("keydown", event => {
    if (event.defaultPrevented || event.isComposing || event.altKey) return;
    const primaryModifier = isMac ? event.metaKey : event.ctrlKey;
    const otherModifier = isMac ? event.ctrlKey : event.metaKey;
    if (!primaryModifier || otherModifier) return;
    let action;
    switch (event.key) {
      case "+":
      case "=": action = "zoom-in"; break;
      case "-": action = "zoom-out"; break;
      case "0": action = "reset-zoom"; break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    void changeZoom(action);
  }, { capture: true });

  return webview.listen("desktop-zoom", event => changeZoom(event.payload))
    .catch(error => console.error("Could not listen for desktop zoom menu actions", error));
}

export const tauriPolicy = {
  deleteProgrammatic: false,
};

function commandError(error) {
  if (error && typeof error === "object" && "code" in error) return error;
  return { code: "internal", message: String(error), retryable: false };
}

function compareSearchHits(left, right) {
  const leftRank = left?.ranking ?? {};
  const rightRank = right?.ranking ?? {};
  const leftUpdated = BigInt(leftRank.updatedNs ?? "0");
  const rightUpdated = BigInt(rightRank.updatedNs ?? "0");
  const leftTitle = String(leftRank.titleSortKey ?? "");
  const rightTitle = String(rightRank.titleSortKey ?? "");
  const leftId = String(leftRank.idSortKey ?? "");
  const rightId = String(rightRank.idSortKey ?? "");
  return (
    Number(rightRank.score ?? 0) - Number(leftRank.score ?? 0) ||
    (leftUpdated === rightUpdated ? 0 : leftUpdated > rightUpdated ? -1 : 1) ||
    (leftTitle === rightTitle ? 0 : leftTitle < rightTitle ? -1 : 1) ||
    (leftId === rightId ? 0 : leftId > rightId ? -1 : 1) ||
    Number(leftRank.originalPosition ?? 0) - Number(rightRank.originalPosition ?? 0)
  );
}

function mergeSearchHits(indexedHits, metadataHits) {
  const byWorkId = new Map();
  for (const hit of [...indexedHits, ...metadataHits]) {
    const id = String(hit?.work_folder?.id ?? "");
    if (!id) continue;
    const prior = byWorkId.get(id);
    if (!prior || compareSearchHits(hit, prior) < 0) byWorkId.set(id, hit);
  }
  return [...byWorkId.values()].sort(compareSearchHits).slice(0, 30);
}

function searchLibraryGeneration(response) {
  return Number.isSafeInteger(response?.libraryGeneration) && response.libraryGeneration >= 0
    ? response.libraryGeneration
    : null;
}

export function createTauriHost({
  invoke,
  readExportFile,
  initialStatus,
  updaterEnabled = true,
  searchHeadingWorker = null,
}) {
  const call = invoke
  // Boot snapshot reuse: the host already fetched get_library_status at
  // boot, so the client's first list serves it instead of paying two more
  // full-list IPCs racing boot. Single-use: any mutation drops it and the
  // next list re-fetches, so a served list is never older than its fetch.
  let bootStatus = initialStatus ?? null;
  let libraryGeneration = Number.isSafeInteger(initialStatus?.library_generation) && initialStatus.library_generation >= 0
    ? initialStatus.library_generation
    : null;
  // Same-tick refresh note: refreshLibrary lists work folders through the raw
  // transport and hands the result over, so the client's reload in the same
  // refresh consumes it instead of listing a second time. Single-use.
  let notedWorkFolders = null;
  // The root name only changes via chooseLibrary, which invalidates this;
  // every other list serves the cached workspace without a status IPC.
  let cachedWorkspaces = null;
  let rootRevision = 0;
  let rootChangePending = false;
  let rootChangeWait = null;
  let releaseRootChangeWait = null;
  // Latest listed summaries by work id. Snapshots join fresh preview text
  // onto the cached summary so getWork stays read-only: it must never call
  // open_work_folder, which repairs manifestless identities and would invalidate
  // the listed id the caller is holding.
  const summaries = new Map();
  let settingsBinding = null;
  const searchHeadingClient = searchHeadingWorker ?? createSearchHeadingWorkerClient();

  async function streamSearchWorkSource(work, sendChunk, libraryGeneration, { signal } = {}) {
    if (!Number.isSafeInteger(libraryGeneration)) {
      throw Object.assign(new Error("The search library generation is unavailable."), { code: "library_changed" });
    }
    const streamId = `${SEARCH_STREAM_CLIENT_ID}:${++nextSearchStreamId}`;
    const channel = new Channel();
    let receivedDone = false;
    let streamCancelled = false;
    let streamStarted = false;
    let cancelSent = false;
    let resolveDone;
    let rejectDone;
    const done = new Promise((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    let tooLarge = false;
    function requestCancellation() {
      if (!signal?.aborted || receivedDone || cancelSent) return;
      if (!streamStarted) return;
      cancelSent = true;
      void invoke("cancel_search_source_stream", { streamId }).catch(error => {
        console.error("Could not cancel desktop search source stream", error);
      });
    }
    const onAbort = () => requestCancellation();
    signal?.addEventListener("abort", onAbort);
    if (signal?.aborted) requestCancellation();
    channel.onmessage = (event) => {
      try {
        if (event?.started === true) {
          streamStarted = true;
          requestCancellation();
          return;
        }
        if (event?.done === true) {
          tooLarge = event.tooLarge === true;
          streamCancelled = event.cancelled === true;
          receivedDone = true;
          resolveDone();
          return;
        }
        if (!signal?.aborted) sendChunk(String(event?.chunk ?? ""));
      } catch (error) {
        rejectDone(error);
      }
    };
    try {
      await Promise.all([
        invoke("stream_search_source", {
          streamId,
          workId: String(work.workId),
          fingerprint: String(work.fingerprint),
          libraryGeneration,
          onChunk: channel,
        }),
        done,
      ]);
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    if (!receivedDone) throw new Error("The source stream ended without a completion marker.");
    return !tooLarge && !streamCancelled && !signal?.aborted;
  }

  function remember(workFolder) {
    const work = summary(workFolder);
    summaries.set(work.id, work);
    return work;
  }

  function summary(workFolder) {
    // WorkFolderSummary carries kind; OpenWorkFolder (create/open) does not, so derive it
    // from the kind-specific source file for those shapes.
    const kind =
      workFolder.kind ?? (workFolder.source_file === "document.md" ? "document" : "presentation");
    const modifiedMs = workFolder.modified_ms ?? workFolder.fingerprint?.modified_ms;
    const previewVersion = workFolder.preview_version ?? workFolder.previewVersion;
    const workLibraryGeneration = workFolder.library_generation ?? workFolder.libraryGeneration ?? libraryGeneration;
    return {
      id: String(workFolder.id),
      workspaceId: "local",
      title: workFolder.name,
      kind: kind === "presentation" ? "presentation" : "document",
      updatedAt:
        modifiedMs === null || modifiedMs === undefined
          ? new Date().toISOString()
          : new Date(Number(modifiedMs)).toISOString(),
      ...(previewVersion === undefined || previewVersion === null || String(previewVersion) === ""
        ? {}
        : { previewVersion: String(previewVersion) }),
      warnings: [...(workFolder.warnings ?? []), ...(workFolder.notices ?? [])].map(String),
      ...(Number.isSafeInteger(workLibraryGeneration) && workLibraryGeneration >= 0
        ? {
          library_generation: workLibraryGeneration,
          libraryGeneration: workLibraryGeneration,
        }
        : {}),
    };
  }

  function libraryChangedError() {
    return Object.assign(new Error("The selected library changed. Reopen this Work before continuing."), {
      code: "library_changed",
      retryable: true,
    });
  }

  function assertLibraryBinding(revision, generation) {
    if (rootChangePending || revision !== rootRevision || generation !== libraryGeneration) {
      throw libraryChangedError();
    }
  }

  async function currentLibraryGeneration() {
    await waitForStableRoot();
    if (Number.isSafeInteger(libraryGeneration) && libraryGeneration >= 0) return libraryGeneration;
    const revision = rootRevision;
    const status = await call("get_library_status");
    await waitForStableRoot();
    if (revision !== rootRevision) return currentLibraryGeneration();
    const generation = status?.library_generation;
    if (!Number.isSafeInteger(generation) || generation < 0) throw libraryChangedError();
    libraryGeneration = generation;
    return generation;
  }

  // Folder-safe title from a Markdown heading: mirrors web
  // Source::Document.normalize_folder_name plus the desktop store's
  // validate_work_folder_name rejects (leading dots, separators, trailing
  // dots/spaces). Returns null when the heading cannot name a folder, in
  // which case the save keeps the current title.
  function folderNameForHeading(heading) {
    const flat = String(heading ?? "")
      .normalize("NFKC")
      .replace(/[<>:\"/\\|?*\u0000-\u001f]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const stem = flat.replace(/^\.+/, "").replace(/[. ]+$/, "").trim();
    if (!stem || stem === "." || stem === "..") return null;
    const capped = stem.slice(0, 120).replace(/[. ]+$/, "").trim();
    return capped === "" ? null : capped;
  }

  // Document and presentation titles follow the first "# h1" below the
  // YAML front matter: after a save, adopt a changed heading as the folder
  // name so the library shows what the work is called now. No heading, an
  // unrepresentable heading, an unchanged name, or a rejected rename all
  // keep the current title; the save itself always succeeds. Returns the
  // adopted name, or null when the title is unchanged.
  async function syncTitleWithHeading(workFolderId, text, expectedGeneration) {
    const name = folderNameForHeading(extractFirstMarkdownHeading(text));
    if (!name) return null;
    const operationGeneration = Number.isSafeInteger(expectedGeneration)
      ? expectedGeneration
      : (summaries.get(String(workFolderId))?.library_generation ?? await currentLibraryGeneration());
    await waitForStableRoot();
    if (rootChangePending || operationGeneration !== libraryGeneration) return null;
    const current =
      summaries.get(String(workFolderId))?.title ?? (await snapshotOf(workFolderId)).title;
    await waitForStableRoot();
    if (rootChangePending || operationGeneration !== libraryGeneration) return null;
    if (current === name) return null;
    try {
      const renamed = await call("rename_work_folder", {
        id: workFolderId,
        name,
        libraryGeneration: operationGeneration,
      });
      await waitForStableRoot();
      if (rootChangePending || operationGeneration !== libraryGeneration) return null;
      remember(renamed);
      return name;
    } catch {
      // A rejected rename (collision, locked folder) keeps the saved source
      // under its current title; the save itself already succeeded.
      return null;
    }
  }

  async function snapshotOf(workFolderId) {
    await waitForStableRoot();
    const revision = rootRevision;
    const generation = libraryGeneration;
    const snapshot = await call("read_source_snapshot", { id: workFolderId });
    await waitForStableRoot();
    if (revision !== rootRevision || generation !== libraryGeneration) throw libraryChangedError();
    let work = summaries.get(String(workFolderId));
    if (!work) {
      const workFolders = await call("list_work_folders");
      await waitForStableRoot();
      if (revision !== rootRevision || generation !== libraryGeneration) throw libraryChangedError();
      work = workFolders.map(summary).find(entry => entry.id === String(workFolderId)) ?? null;
    }
    if (!work) {
      throw { code: "not_found", message: "The Work could not be found.", retryable: false };
    }
    summaries.set(work.id, work);
    return {
      ...work,
      text: snapshot.source,
      baseline: { revision: String(snapshot.content_hash) },
    };
  }

  async function conflictSnapshotWithoutSource(workFolderId, failure) {
    await waitForStableRoot();
    const revision = rootRevision;
    const generation = libraryGeneration;
    let work = summaries.get(String(workFolderId));
    if (!work) {
      const workFolders = await call("list_work_folders");
      await waitForStableRoot();
      if (revision !== rootRevision || generation !== libraryGeneration) throw libraryChangedError();
      work = workFolders.map(remember).find(entry => entry.id === String(workFolderId)) ?? null;
    }
    if (!work) {
      throw { code: "not_found", message: "The Work could not be found.", retryable: false };
    }
    return {
      ...work,
      text: "",
      textAvailable: false,
      source_file: String(failure.details?.current?.source_file ?? ""),
      baseline: { revision: String(failure.details?.disk_hash ?? "") },
    };
  }

  function workspaceOf(status) {
    return [{ id: "local", name: status?.root ? String(status.root) : "Local library" }];
  }

  function dropListCaches() {
    bootStatus = null;
    notedWorkFolders = null;
  }

  function invalidateRootCaches() {
    rootRevision += 1;
    cachedWorkspaces = null;
    dropListCaches();
    summaries.clear();
  }

  async function waitForStableRoot() {
    while (rootChangePending && rootChangeWait) await rootChangeWait;
  }

  function finishRootChange() {
    rootChangePending = false;
    const release = releaseRootChangeWait;
    rootChangeWait = null;
    releaseRootChangeWait = null;
    invalidateRootCaches();
    release?.();
  }

  const library = {
    async listWorkspaces() {
      while (true) {
        await waitForStableRoot();
        if (cachedWorkspaces) return cachedWorkspaces;
        const revision = rootRevision;
        // Read the boot snapshot without consuming it: listWorks consumes it
        // below, and the workspace cache means this path runs once per root.
        const status = bootStatus ?? (await call("get_library_status"));
        await waitForStableRoot();
        if (revision !== rootRevision) continue;
        if (!Number.isSafeInteger(libraryGeneration) && Number.isSafeInteger(status?.library_generation)) {
          libraryGeneration = status.library_generation;
        }
        cachedWorkspaces = workspaceOf(status);
        return cachedWorkspaces;
      }
    },
    async listWorks() {
      while (true) {
        await waitForStableRoot();
        const revision = rootRevision;
        const noted = notedWorkFolders;
        notedWorkFolders = null;
        if (noted) {
          summaries.clear();
          return noted.map(remember);
        }
        const status = bootStatus;
        bootStatus = null;
        if (status?.work_folders) {
          if (!Number.isSafeInteger(libraryGeneration) && Number.isSafeInteger(status.library_generation)) {
            libraryGeneration = status.library_generation;
          }
          summaries.clear();
          return status.work_folders.map(remember);
        }
        const workFolders = await call("list_work_folders");
        await waitForStableRoot();
        if (revision !== rootRevision) continue;
        summaries.clear();
        return workFolders.map(remember);
      }
    },
    async createWork(input) {
      await waitForStableRoot();
      const revision = rootRevision;
      const expectedGeneration = await currentLibraryGeneration();
      assertLibraryBinding(revision, expectedGeneration);
      dropListCaches();
      const workFolder = await call("create_work_folder", {
        name: input.title,
        kind: input.kind,
        libraryGeneration: expectedGeneration,
      });
      await waitForStableRoot();
      assertLibraryBinding(revision, expectedGeneration);
      remember(workFolder);
      if (input.text !== undefined && input.text !== null) {
        await worksPort.saveWork(workFolder.id, input.text, {
          revision: String(workFolder.content_hash),
        });
      }
      assertLibraryBinding(revision, expectedGeneration);
      const opened = await call("open_work_folder", {
        id: workFolder.id,
        libraryGeneration: expectedGeneration,
      });
      await waitForStableRoot();
      assertLibraryBinding(revision, expectedGeneration);
      return remember(opened);
    },
    async renameWork(workId, title) {
      if (rootChangePending) throw libraryChangedError();
      const revision = rootRevision;
      const expectedGeneration = summaries.get(String(workId))?.library_generation ?? await currentLibraryGeneration();
      if (rootChangePending || revision !== rootRevision || expectedGeneration !== libraryGeneration) {
        throw libraryChangedError();
      }
      dropListCaches();
      const workFolder = await call("rename_work_folder", {
        id: workId,
        name: title,
        libraryGeneration: expectedGeneration,
      });
      await waitForStableRoot();
      if (rootChangePending || revision !== rootRevision || expectedGeneration !== libraryGeneration) {
        throw libraryChangedError();
      }
      return remember(workFolder);
    },
    async deleteWork(workId) {
      dropListCaches();
      const result = await call("delete_work_folder", { id: workId });
      // The backend mediates deletion with a native Trash confirmation; a
      // dismissed dialog resolves instead of rejecting, so translate the
      // negative ack into the port-level cancellation the client swallows.
      if (result && result.deleted === false) {
        throw { code: "cancelled", message: "The deletion was cancelled.", retryable: false };
      }
      summaries.delete(String(workId));
    },
  };

  const worksPort = {
    async getWork(workId) {
      return snapshotOf(workId);
    },
    async getWorkPreview(workId, expectedGeneration) {
      if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) {
        throw libraryChangedError();
      }
      await waitForStableRoot();
      const revision = rootRevision;
      assertLibraryBinding(revision, expectedGeneration);
      const preview = await call("read_work_folder_preview", {
        id: workId,
        libraryGeneration: expectedGeneration,
      });
      await waitForStableRoot();
      assertLibraryBinding(revision, expectedGeneration);
      return { text: String(preview.source ?? "") };
    },
    async saveWork(workId, text, baseline) {
      if (rootChangePending) throw libraryChangedError();
      const revision = rootRevision;
      const expectedGeneration = summaries.get(String(workId))?.library_generation ?? await currentLibraryGeneration();
      if (rootChangePending || revision !== rootRevision || expectedGeneration !== libraryGeneration) {
        throw libraryChangedError();
      }
      // A save bumps the work mtime, so the next list must re-fetch rather
      // than serve the noted work folders, or card keys would not turn over and
      // previews would stay stale after the save that changed them.
      dropListCaches();
      try {
        const result = await call("save_source", {
          id: workId,
          source: text,
          baseHash: baseline.revision,
          libraryGeneration: expectedGeneration,
        });
        await syncTitleWithHeading(workId, text, expectedGeneration);
        return { kind: "saved", baseline: { revision: String(result.content_hash) } };
      } catch (error) {
        const failure = commandError(error);
        if (failure.code === "conflict") {
          const current = failure.details?.current?.source === null
            ? await conflictSnapshotWithoutSource(workId, failure)
            : await snapshotOf(workId);
          return { kind: "conflict", current };
        }
        throw error;
      }
    },
  };

  const mediaPort = {
    async listMedia(workId) {
      await waitForStableRoot();
      const revision = rootRevision;
      const expectedGeneration = await currentLibraryGeneration();
      assertLibraryBinding(revision, expectedGeneration);
      const items = await call("list_media", { id: workId, libraryGeneration: expectedGeneration });
      await waitForStableRoot();
      assertLibraryBinding(revision, expectedGeneration);
      return items.map((item) => ({
        id: String(item.digest),
        workId: String(workId),
        name: `${item.digest}.asset`,
        mimeType: item.content_type,
      }));
    },
    async addMedia(workId, input) {
      if (rootChangePending) throw libraryChangedError();
      const revision = rootRevision;
      const expectedGeneration = await currentLibraryGeneration();
      if (rootChangePending || revision !== rootRevision || expectedGeneration !== libraryGeneration) {
        throw libraryChangedError();
      }
      const uploaded = await call("upload_asset", input.bytes, {
        headers: {
          "x-elef-work-id": workId,
          "x-elef-library-generation": String(expectedGeneration),
          "x-elef-filename": encodeURIComponent(input.name),
          "x-elef-declared-media-type": input.mimeType,
          "x-elef-fit": "contain",
        },
      });
      return {
        id: String(uploaded.digest),
        workId: String(workId),
        name: input.name,
        mimeType: uploaded.content_type ?? input.mimeType,
      };
    },
    async removeMedia(mediaId) {
      await waitForStableRoot();
      const revision = rootRevision;
      const expectedGeneration = await currentLibraryGeneration();
      assertLibraryBinding(revision, expectedGeneration);
      const owner = await findOwningWork(mediaId, expectedGeneration);
      await waitForStableRoot();
      assertLibraryBinding(revision, expectedGeneration);
      await call("remove_media", {
        id: owner.workId,
        digest: mediaId,
        libraryGeneration: expectedGeneration,
      });
    },
    async resolveMedia(mediaId) {
      await waitForStableRoot();
      const revision = rootRevision;
      const expectedGeneration = await currentLibraryGeneration();
      assertLibraryBinding(revision, expectedGeneration);
      const owner = await findOwningWork(mediaId, expectedGeneration);
      await waitForStableRoot();
      assertLibraryBinding(revision, expectedGeneration);
      return {
        id: String(mediaId),
        workId: owner.workId,
        name: `${mediaId}.asset`,
        mimeType: owner.contentType,
        url: `elefasset://localhost/${encodeURIComponent(owner.workId)}/${encodeURIComponent(mediaId)}?library_generation=${expectedGeneration}`,
      };
    },
  };

  async function findOwningWork(mediaId, expectedGeneration) {
    const owner = await call("find_asset_owner", {
      digest: String(mediaId),
      libraryGeneration: expectedGeneration,
    });
    return {
      workId: String(owner.work_id),
      contentType: String(owner.asset.content_type),
    };
  }

  const settingsPort = {
    async getSettings() {
      await waitForStableRoot();
      const revision = rootRevision;
      const generation = await currentLibraryGeneration();
      assertLibraryBinding(revision, generation);
      const config = await call("read_library_config", { libraryGeneration: generation });
      await waitForStableRoot();
      assertLibraryBinding(revision, generation);
      settingsBinding = { revision, generation };
      return config;
    },
    async updateSettings(patch) {
      if (!settingsBinding) await this.getSettings();
      const { revision, generation } = settingsBinding;
      assertLibraryBinding(revision, generation);
      const current = await call("read_library_config", { libraryGeneration: generation });
      await waitForStableRoot();
      assertLibraryBinding(revision, generation);
      const merged = { ...current, ...patch };
      await call("write_library_config", { config: merged, libraryGeneration: generation });
      await waitForStableRoot();
      assertLibraryBinding(revision, generation);
      return call("read_library_config", { libraryGeneration: generation });
    },
  };

  const searchPort = {
    async search(input) {
      const query = String(input.query ?? "").trim();
      if (query === "") return { requestId: input.requestId, hits: [] };
      await waitForStableRoot();
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await waitForStableRoot();
        const searchRootRevision = rootRevision;
        const metadataHits = [];
        let cursor = 0;
        let metadata = [];
        let epoch = null;
        let response = await call("search_library", { query, metadata, cursor });
        if (rootChangePending || rootRevision !== searchRootRevision || response?.status === "library_changed") continue;
        const searchGeneration = searchLibraryGeneration(response);
        let restart = false;
        while (response?.status === "needs_metadata") {
          const responseEpoch = Number.isSafeInteger(response.epoch) ? response.epoch : null;
          if (epoch !== null && responseEpoch !== epoch) {
            restart = true;
            break;
          }
          if (responseEpoch !== null) epoch = responseEpoch;
          if (Array.isArray(response.metadataHits)) {
            metadataHits.splice(0, metadataHits.length, ...mergeSearchHits(metadataHits, response.metadataHits));
          }
          const works = Array.isArray(response.works) ? response.works : [];
          if (works.length === 0) {
            throw { code: "invalid_response", message: "Search metadata request was empty.", retryable: false };
          }
          let parsed;
          try {
            if (works.some((work) => work.sourceStreamRequired === true)) {
              parsed = await searchHeadingClient.extractStreaming(
                works.map((work) => ({
                  workId: String(work.workId),
                  fingerprint: String(work.fingerprint),
                  source: String(work.source ?? ""),
                  sourceStreamRequired: work.sourceStreamRequired === true,
                  kind: work.kind === "presentation" ? "presentation" : "document",
                })),
                (work, sendChunk, options) => streamSearchWorkSource(work, sendChunk, searchGeneration, options),
              );
            } else {
              parsed = await searchHeadingClient.extract(works.map((work) => ({
                source: String(work.source ?? ""),
                mode: work.kind === "presentation" ? "presentation" : "document",
              })));
            }
          } catch (error) {
            if (rootChangePending || rootRevision !== searchRootRevision || error?.code === "library_changed") {
              restart = true;
              break;
            }
            throw error;
          }
          if (rootChangePending || rootRevision !== searchRootRevision) {
            restart = true;
            break;
          }
          metadata = works.map((work, index) => {
            const derived = parsed[index] ?? { headingText: "", headingCheckpoints: [], aliases: [] };
            const commentProjectionComplete = derived.commentProjectionComplete === true;
            return {
              workId: String(work.workId),
              fingerprint: String(work.fingerprint),
              headingText: String(derived.headingText ?? ""),
              headingCheckpoints: Array.isArray(derived.headingCheckpoints) ? derived.headingCheckpoints : [],
              aliases: commentProjectionComplete && Array.isArray(derived.aliases) ? derived.aliases : [],
              sourceRemovedRanges: commentProjectionComplete && Array.isArray(derived.sourceRemovedRanges)
                ? derived.sourceRemovedRanges
                : [],
              commentProjectionComplete,
            };
          });
          if (Number.isSafeInteger(response.nextCursor) && response.nextCursor >= 0) {
            cursor = response.nextCursor;
          }
          response = await call("search_library", { query, metadata, cursor });
          if (
            response?.status === "library_changed" ||
            rootChangePending ||
            rootRevision !== searchRootRevision ||
            searchLibraryGeneration(response) !== searchGeneration
          ) {
            restart = true;
            break;
          }
        }
        if (restart) continue;
        if (rootChangePending || rootRevision !== searchRootRevision) continue;
        const responseEpoch = Number.isSafeInteger(response?.epoch) ? response.epoch : null;
        if (epoch !== null && responseEpoch !== epoch) continue;
        if (responseEpoch !== null) epoch = responseEpoch;
        if (response?.status !== "complete" || !Array.isArray(response.hits)) {
          throw { code: "invalid_response", message: "Search returned an unrecognized result.", retryable: false };
        }
        if (Array.isArray(response.metadataHits)) {
          metadataHits.splice(0, metadataHits.length, ...mergeSearchHits(metadataHits, response.metadataHits));
        }
        const results = mergeSearchHits(response.hits, metadataHits);
        const hits = results.map((result) => ({
          work: summary(result.work_folder),
          excerpt: String(result.excerpt ?? ""),
        }));
        return { requestId: input.requestId, hits };
      }
      throw { code: "search_changed", message: "Library changed while search was running.", retryable: true };
    },
  };

  const transferPort = {
    async exportElef(workId) {
      if (Array.isArray(workId)) throw new Error("exportElef accepts one Work per call");
      if (typeof readExportFile !== "function") {
        throw new Error("tauri export bytes require the e2e harness export file");
      }
      await call("export_elef", { id: workId });
      return readExportFile();
    },
    async importElef(bytes) {
      dropListCaches();
      try {
        const rawBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        const result = await call("import_elef_bytes", rawBytes);
        if (!result) throw new Error("import produced no Work");
        return [summary(result.work_folder)];
      } catch (error) {
        if (error?.code !== "import_conflict") throw error;
        const resolved = await call("resolve_import_conflict", { resolution: "keep_both" });
        if (!resolved) throw new Error("import conflict could not be resolved");
        return [summary(resolved.work_folder)];
      }
    },
  };

  return {
    capabilities: {
      accounts: false,
      collaboration: false,
      entitlements: false,
      updater: updaterEnabled,
      nativeMenus: true,
      localFilesystem: true,
    },
    library,
    works: worksPort,
    media: mediaPort,
    settings: settingsPort,
    search: searchPort,
    transfer: transferPort,
    // Desktop-internal title follow, not part of the ElefHost ports: the
    // application calls this after every successful session save (autosave
    // included) so H1 edits retitle the work, not just at creation time.
    // Web hosts simply lack this method, so shared code skips them.
    followHeadingTitle(workFolderId, text) {
      return syncTitleWithHeading(workFolderId, text);
    },
    // Desktop-internal list coordination, not part of the ElefHost ports:
    // the application hands its same-tick list over so the client's reload
    // in the same refresh consumes it instead of listing twice.
    noteListedWorkFolders(workFolders) {
      notedWorkFolders = workFolders;
    },
    noteRootChanging() {
      if (!rootChangePending) {
        rootChangePending = true;
        rootChangeWait = new Promise((resolve) => {
          releaseRootChangeWait = resolve;
        });
      }
      invalidateRootCaches();
    },
    noteRootChanged(nextLibraryGeneration) {
      if (!Number.isSafeInteger(nextLibraryGeneration) || nextLibraryGeneration < 0) {
        throw new TypeError("A valid library generation is required after changing the library root.");
      }
      libraryGeneration = nextLibraryGeneration;
      finishRootChange();
    },
    noteRootChangeCancelled() {
      finishRootChange();
    },
    async createWorkSession(workId) {
      return createPortSession(worksPort, workId);
    },
  };
}
