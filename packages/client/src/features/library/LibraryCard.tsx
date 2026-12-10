import { memo, useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent, JSX, MouseEvent, RefObject } from "react";
import type { ElefHost, WorkKind, WorkSummary } from "@elef/contracts";
import { presentationTheme } from "@elef/work-model/style-vocab";
// The preview renderer (KaTeX, highlight.js, markdown-it) stays out of the
// boot bundle: CardPreview loads "@elef/client/preview-core" beside the work
// snapshot, so hosts serve it as a separate deferred file.
import type { CardAction, ElefMountOptions, NoticeTone } from "../../application/types.js";
import { SafeHtml } from "../../ui/SafeHtml.js";
import { sanitizePreview } from "../../ui/sanitize.js";
import { useSlideScale } from "./useSlideScale.js";

export interface LibraryCardProps {
  readonly host: ElefHost;
  readonly work: WorkSummary;
  readonly documentNodes: readonly unknown[];
  readonly options: ElefMountOptions;
  readonly onChanged: (notice: string | null, tone?: NoticeTone) => void;
  readonly isSelected?: boolean;
  readonly onSelect?: (work: WorkSummary) => void;
  readonly onHover?: (work: WorkSummary | null) => void;
}

export function cardDomId(work: WorkSummary): string {
  return `${work.kind === "presentation" ? "presentation" : "document"}_${work.id}`;
}

function localTarget(value: string, label: string): string {
  if (!/^(?:\/(?!\/)|#)/.test(value)) throw new TypeError(`${label} must be a local target`);
  return value;
}

function formattedUpdateDate(updatedAt: string | undefined): string {
  const timestamp = Date.parse(updatedAt ?? "");
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "date unavailable";
  return UPDATE_DATE_FORMATTER.format(new Date(timestamp));
}

const UPDATE_DATE_FORMATTER = new Intl.DateTimeFormat("en", {
  year: "numeric",
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

function libraryMetadata(kind: WorkKind, updatedAt: string | undefined): string {
  const description = kind === "document" ? "Continuous Markdown" : "Markdown slides";
  return `${description} · Updated ${formattedUpdateDate(updatedAt)}`;
}

interface PreviewState {
  readonly phase: "idle" | "loading" | "ready" | "unavailable";
  readonly html?: string;
  readonly theme?: string;
  readonly typography?: string;
  readonly message?: string;
}

const previewCache = new WeakMap<ElefHost, Map<string, PreviewState>>();
interface PreviewLoad {
  readonly promise: Promise<PreviewState>;
  readonly consumers: Set<() => boolean>;
}
const previewLoads = new WeakMap<ElefHost, Map<string, PreviewLoad>>();
const previewListeners = new WeakMap<ElefHost, Set<() => void>>();
const PREVIEW_CACHE_LIMIT = 64;
const PREVIEW_CACHE_MAX_CHARACTERS = 8 * 1024 * 1024;
const documentNodeRevisions = new WeakMap<readonly unknown[], number>();
let nextDocumentNodeRevision = 1;

function documentNodeRevision(nodes: readonly unknown[]): number {
  const cached = documentNodeRevisions.get(nodes);
  if (cached !== undefined) return cached;
  const revision = nextDocumentNodeRevision++;
  documentNodeRevisions.set(nodes, revision);
  return revision;
}

function previewCacheKey(
  work: WorkSummary,
  nodes: readonly unknown[],
  mediaBaseUrl: string,
): string {
  return `${work.kind}:${work.id}:${work.previewVersion ?? work.updatedAt ?? ""}:${work.title}:${documentNodeRevision(nodes)}:${mediaBaseUrl}`;
}

function previewCharacters(state: PreviewState): number {
  return state.html?.length ?? 0;
}

function readPreviewCache(host: ElefHost, key: string): PreviewState | undefined {
  const map = previewCache.get(host);
  const state = map?.get(key);
  if (!map || !state) return state;
  map.delete(key);
  map.set(key, state);
  return state;
}

function cachePreview(host: ElefHost, key: string, state: PreviewState): void {
  // An entry larger than the entire budget can never become reusable. Keep it
  // with the active view's state instead of flushing every smaller preview
  // and notifying listeners that would immediately request it again.
  if (previewCharacters(state) > PREVIEW_CACHE_MAX_CHARACTERS) return;

  let map = previewCache.get(host);
  if (map === undefined) {
    map = new Map();
    previewCache.set(host, map);
  }
  map.delete(key);
  map.set(key, state);
  let characters = [...map.values()].reduce((sum, item) => sum + previewCharacters(item), 0);
  while (map.size > PREVIEW_CACHE_LIMIT || characters > PREVIEW_CACHE_MAX_CHARACTERS) {
    const oldest = map.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    const evicted = map.get(oldest);
    map.delete(oldest);
    if (evicted) characters -= previewCharacters(evicted);
  }
  previewListeners.get(host)?.forEach((listener) => listener());
}

function previewMessage(error: unknown): string {
  const code = (error as { readonly code?: unknown } | null)?.code;
  return code === "too_large"
    ? "Preview unavailable for large source files."
    : "Preview unavailable.";
}

function loadPreview(
  host: ElefHost,
  key: string,
  work: WorkSummary,
  documentNodes: readonly unknown[],
  mediaBaseUrl: string,
  consumerIsActive: () => boolean = () => true,
): Promise<PreviewState> {
  const cached = readPreviewCache(host, key);
  if (cached?.phase === "ready" || cached?.phase === "unavailable") return Promise.resolve(cached);

  let loads = previewLoads.get(host);
  if (loads === undefined) {
    loads = new Map();
    previewLoads.set(host, loads);
  }
  const pending = loads.get(key);
  if (pending) {
    pending.consumers.add(consumerIsActive);
    return pending.promise;
  }

  const consumers = new Set([consumerIsActive]);
  const load = (async (): Promise<PreviewState> => {
    try {
      if (host.works.getWorkPreview === undefined) {
        return { phase: "unavailable", message: "Preview unavailable." };
      }
      const [previewSource, previewCore] = await Promise.all([
        host.works.getWorkPreview(work.id, work.libraryGeneration),
        import("@elef/client/preview-core"),
      ]);
      if (![...consumers].some((consumer) => consumer())) return { phase: "idle" };
      const rendered = previewCore.renderPreviewCore({
        source: previewSource.text,
        kind: work.kind,
        title: work.title,
        workId: work.id,
        mediaBaseUrl,
        documentNodes,
        firstSlideOnly: work.kind === "presentation",
      });
      return {
        phase: "ready",
        html: rendered.html,
        theme: rendered.style.theme,
        typography: rendered.style.typography,
      };
    } catch (error) {
      return { phase: "unavailable", message: previewMessage(error) };
    }
  })().then((state) => {
    if (state.phase !== "idle") cachePreview(host, key, state);
    return state;
  });
  const entry: PreviewLoad = { promise: load, consumers };
  loads.set(key, entry);
  const removeLoad = (): void => {
    if (loads?.get(key) === entry) loads.delete(key);
  };
  void load.then(removeLoad, removeLoad);
  return load;
}

// Preview loads wait for the list to paint first: a large work renders on
// the main thread, and starting it mid-commit would freeze the paint that
// carries the cards. Environments without a frame scheduler start at once.
function afterPaint(): Promise<void> {
  const frame = globalThis.requestAnimationFrame;
  if (typeof frame !== "function") return Promise.resolve();
  return new Promise((resolve) => {
    frame(() => {
      frame(() => {
        setTimeout(resolve, 0);
      });
    });
  });
}

// Preview loads additionally wait for an idle turn so the boot storm of
// dozens of fetches and main-thread renders does not overlap boot or the
// first work open; the timeout caps the wait on a busy thread. Falls back
// to the paint gate where no idle scheduler exists.
function afterIdle(): Promise<void> {
  const idle = globalThis.requestIdleCallback;
  if (typeof idle !== "function") return afterPaint();
  return new Promise((resolve) => {
    idle(() => resolve(), { timeout: 1000 });
  });
}

function LibraryCardView({
  host,
  work,
  documentNodes,
  options,
  onChanged,
  isSelected = false,
  onSelect,
  onHover,
}: LibraryCardProps): JSX.Element {
  const navigate = options.navigate;
  const editUrl = localTarget(
    options.resolveWorkUrl?.(work) ?? `#${encodeURIComponent(work.id)}`,
    "Library cards require a local navigation target",
  );

  function open(event: MouseEvent): void {
    onSelect?.(work);
    if (navigate === undefined) return;
    event.preventDefault();
    navigate({ workId: work.id, kind: work.kind });
  }

  return (
    <article
      id={cardDomId(work)}
      className={`library-card rounded-2xl border border-[#ddd5c8] bg-[#fffdf8]${isSelected ? " is-selected" : ""}`}
      role="listitem"
      data-selected={isSelected ? "true" : undefined}
      onMouseEnter={() => onHover?.(work)}
      onMouseLeave={() => onHover?.(null)}
      onFocus={() => onSelect?.(work)}
    >
      <div className="library-card-media">
        <CardPreview host={host} work={work} documentNodes={documentNodes} options={options} />
        <a className="library-card-open" href={editUrl} aria-label={`Edit ${work.title}`} onClick={open} />
        <div className="library-card-controls">
          <PreviewControl work={work} options={options} onOpen={open} />
          <details className="library-card-menu">
            <summary className="library-card-menu-trigger" aria-label={`More actions for ${work.title}`}>
              <span aria-hidden="true">...</span>
            </summary>
            <div className="library-card-menu-options">
              <RenameControl host={host} work={work} options={options} onChanged={onChanged} />
              <ExtraActions work={work} options={options} />
              {work.kind === "presentation" && options.presentWork !== undefined ? (
                <button
                  className="work-action"
                  type="button"
                  onClick={() => options.presentWork?.(work)}
                >
                  Present
                </button>
              ) : null}
              <DeleteControl host={host} work={work} options={options} onChanged={onChanged} />
            </div>
          </details>
        </div>
      </div>
      <div className="library-card-body">
        <p className="library-card-eyebrow eyebrow mb-1 text-xs font-extrabold uppercase tracking-[0.12em] text-[#6d4aff]">
          {work.kind === "document" ? "Document" : "Presentation"}
        </p>
        <h2 className="library-card-title mb-2 text-2xl font-bold">
          <a className="hover:underline" href={editUrl} onClick={open}>
            {work.title}
          </a>
        </h2>
        <p className="library-card-meta text-[#6f675c]">{libraryMetadata(work.kind, work.updatedAt)}</p>
        {options.cardNote?.(work) ? (
          <p className="library-card-note text-sm text-[#6f675c]">{options.cardNote?.(work)}</p>
        ) : null}
      </div>
      {(work.warnings ?? []).length > 0 ? (
        <p className="work-warning" role="note">
          {(work.warnings ?? []).join(" ")}
        </p>
      ) : null}
    </article>
  );
}

// Cards re-render only when their own props turn over: the list passes
// referentially stable callbacks and node arrays, so typing in the search
// box or an identical reload never re-diffs all forty-eight cards.
export const LibraryCard = memo(LibraryCardView);

const PREVIEW_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
    <circle cx="12" cy="12" r="8.5" />
    <path d="M10.2 8.9 15.6 12l-5.4 3.1V8.9Z" />
  </svg>
);

function PreviewControl({
  work,
  options,
  onOpen,
}: {
  readonly work: WorkSummary;
  readonly options: ElefMountOptions;
  readonly onOpen: (event: MouseEvent) => void;
}): JSX.Element {
  const label = `Preview ${work.title}`;
  const target = options.resolvePreviewUrl?.(work) ?? null;
  if (target !== null) {
    return (
      <a
        className="library-card-preview-button"
        aria-label={label}
        title={label}
        href={localTarget(target, "Preview target")}
      >
        {PREVIEW_ICON}
        <span className="sr-only">Preview</span>
      </a>
    );
  }
  return (
    <button
      className="library-card-preview-button"
      type="button"
      aria-label={label}
      title={label}
      onClick={onOpen}
    >
      {PREVIEW_ICON}
      <span className="sr-only">Preview</span>
    </button>
  );
}

function RenameControl({
  host,
  work,
  options,
  onChanged,
}: {
  readonly host: ElefHost;
  readonly work: WorkSummary;
  readonly options: ElefMountOptions;
  readonly onChanged: (notice: string | null, tone?: NoticeTone) => void;
}): JSX.Element {
  const [title, setTitle] = useState(work.title);
  useEffect(() => {
    setTitle(work.title);
  }, [work.title]);

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    const cardMenu = (event.currentTarget as HTMLFormElement).closest("details.library-card-menu");
    const next = title.trim();
    if (next === "" || next === work.title) return;
    try {
      const renamed = await host.library.renameWork(work.id, next);
      cardMenu?.querySelectorAll("details").forEach((submenu) => submenu.removeAttribute("open"));
      cardMenu?.removeAttribute("open");
      options.onLibraryEvent?.({ type: "renamed", work: renamed });
      onChanged(options.operationNotice?.("renamed", renamed) ?? null);
    } catch (error) {
      onChanged(error instanceof Error ? error.message : String(error), "error");
    }
  }

  return (
    <details className="library-card-submenu rename-menu">
      <summary>Rename</summary>
      <form className="library-rename" onSubmit={(event) => void submit(event)}>
        <input
          id={`${cardDomId(work)}_rename_title`}
          type="text"
          value={title}
          aria-label={`Rename ${work.title}`}
          required
          onInput={(event) => setTitle(event.currentTarget.value)}
        />
        <button className="work-action" type="submit">
          Save title
        </button>
      </form>
    </details>
  );
}

function ExtraActions({
  work,
  options,
}: {
  readonly work: WorkSummary;
  readonly options: ElefMountOptions;
}): JSX.Element | null {
  const actions = options.extraCardActions?.(work) ?? [];
  if (actions.length === 0) return null;
  return (
    <>
      {actions.map((action, index) => (
        <CardActionItem key={index} work={work} action={action} />
      ))}
    </>
  );
}

function CardActionItem({
  work,
  action,
}: {
  readonly work: WorkSummary;
  readonly action: CardAction;
}): JSX.Element {
  if (action.children !== undefined && action.children.length > 0) {
    const menuClass = action.menuClass ?? "library-card-submenu";
    return (
      <details className={menuClass}>
        <summary>{action.label}</summary>
        <div className={`${menuClass}-options`}>
          {action.children.map((child, index) => (
            <CardActionItem key={index} work={work} action={child} />
          ))}
        </div>
      </details>
    );
  }
  if (action.href !== undefined) {
    return (
      <a className="work-action" href={localTarget(action.href, "Library action")}>
        {action.label}
      </a>
    );
  }
  return (
    <button className="work-action" type="button" onClick={() => action.run?.(work)}>
      {action.label}
    </button>
  );
}

function isCancelled(error: unknown): boolean {
  const code = (error as { readonly code?: unknown; readonly category?: unknown } | null);
  return code?.code === "cancelled" || code?.category === "cancelled";
}

function DeleteControl({
  host,
  work,
  options,
  onChanged,
}: {
  readonly host: ElefHost;
  readonly work: WorkSummary;
  readonly options: ElefMountOptions;
  readonly onChanged: (notice: string | null, tone?: NoticeTone) => void;
}): JSX.Element {
  async function remove(): Promise<void> {
    try {
      const confirmed = (await options.confirmDelete?.(work)) ?? true;
      if (!confirmed) return;
      // The contract types the answer void, but adapters may answer
      // host-defined refresh info at runtime; forward it opaquely.
      const detail: unknown = (await host.library.deleteWork(work.id)) as unknown;
      if (detail === undefined) options.onLibraryEvent?.({ type: "deleted", work });
      else options.onLibraryEvent?.({ type: "deleted", work, detail });
      onChanged(options.operationNotice?.("deleted", work) ?? null);
    } catch (error) {
      // A cancelled delete (dismissed native confirmation) is a no-op, not
      // a failure: the work is untouched and no notice is shown.
      if (isCancelled(error)) return;
      onChanged(error instanceof Error ? error.message : String(error), "error");
    }
  }

  return (
    <button
      className="work-action danger is-danger"
      type="button"
      onClick={() => void remove()}
    >
      Delete
    </button>
  );
}

export function CardPreview({
  host,
  work,
  documentNodes,
  options,
}: {
  readonly host: ElefHost;
  readonly work: WorkSummary;
  readonly documentNodes: readonly unknown[];
  readonly options: ElefMountOptions;
}): JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [started, setStarted] = useState(false);
  const mediaBaseUrl = options.resolveMediaBaseUrl?.(work) ?? "";
  const key = previewCacheKey(work, documentNodes, mediaBaseUrl);
  const [preview, setPreview] = useState<{ readonly key: string; readonly state: PreviewState }>({
    key,
    state: readPreviewCache(host, key) ?? { phase: "idle" },
  });
  const state = preview.key === key ? preview.state : readPreviewCache(host, key) ?? { phase: "loading" as const };
  useSlideScale(containerRef as RefObject<HTMLElement | null>, work.kind === "document" ? { width: 794, height: 1123 } : {});

  useEffect(() => {
    if (started) return;
    const container = containerRef.current;
    if (container === null || typeof IntersectionObserver === "undefined") {
      setStarted(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.target !== container || !entry.isIntersecting) continue;
          observer.unobserve(container);
          setStarted(true);
        }
      },
      { rootMargin: "180px" },
    );
    observer.observe(container);
    return () => observer.disconnect();
  }, [started]);

  // Keyed ref-guard instead of a dep array: listing `state` in deps would
  // re-run (and cancel) the in-flight load on every phase transition. The
  // key reloads the preview when the work identity or revision changes.
  // Liveness comes from a mount-only ref: this effect's own cleanup runs on
  // every render, so it must not invalidate the load it just started.
  const loadKey = useRef<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!started) return;
    if (loadKey.current === key) return;
    loadKey.current = key;
    const cached = readPreviewCache(host, key);
    if (cached) {
      setPreview({ key, state: cached });
      return;
    }
    setPreview({ key, state: { phase: "loading" } });
    // Standing down while hidden keeps editor opens (and tab hides) from
    // spending fetches or main-thread renders on cards out of view. With an
    // observer the visibility effect resubscribes and restarts the load on
    // return; without one the key stays clear so the next parent render
    // retries, and no state churns while hidden.
    function standDown(): boolean {
      const preview = containerRef.current;
      if (preview === null) return true;
      if (preview.closest("[hidden]") === null) return false;
      loadKey.current = null;
      if (typeof IntersectionObserver !== "undefined") setStarted(false);
      return true;
    }
    async function load(): Promise<void> {
      function commit(next: PreviewState): void {
        if (mounted.current && loadKey.current === key) setPreview({ key, state: next });
      }
      await afterIdle();
      if (!mounted.current || loadKey.current !== key) return;
      if (standDown()) return;
      const readyState = await loadPreview(
        host,
        key,
        work,
        documentNodes,
        mediaBaseUrl,
        () => mounted.current && loadKey.current === key && !standDown(),
      );
      if (readyState.phase === "idle") return;
      if (!mounted.current || loadKey.current !== key || standDown()) return;
      commit(readyState);
    }
    void load();
  }, [started, key, host, work.kind, work.title, documentNodes, options]);

  const kind = work.kind;
  const sanitize = useCallback((container: Element, html: string) => {
    sanitizePreview(container, html, {
      interactive: false,
      documentPagination: kind === "document",
      mediaBaseUrl,
    });
  }, [kind, mediaBaseUrl]);

  if (state.phase !== "ready" || state.html === undefined) {
    return (
      <div
        ref={containerRef}
        className="library-card-preview"
        aria-hidden="true"
        inert
        data-preview-state={state.phase === "unavailable" ? "unavailable" : "loading"}
      >
        {state.phase === "unavailable" ? (state.message ?? "Preview unavailable.") : "Loading preview…"}
      </div>
    );
  }
  const theme = state.theme ?? "match";
  const typography = state.typography ?? "book";
  const stageClass =
    work.kind === "presentation"
      ? `library-preview-stage presentation-surface work-surface slides slides-theme-${theme} slides-typography-${typography} slides-presentation-${presentationTheme(theme, typography)} work-theme-${theme} work-typography-${typography}`
      : `library-preview-page document-reader document-theme-${theme} document-typography-${typography} work-theme-${theme} work-typography-${typography}`;
  const sanitized = (
    <SafeHtml
      {...(kind === "document" ? { className: "document-surface", documentPageSurface: true } : { className: stageClass })}
      html={state.html}
      sanitize={sanitize}
    />
  );
  return (
    <div ref={containerRef} className="library-preview">
      <div className="library-card-preview" aria-hidden="true" inert data-preview-state="ready">
        {kind === "document" ? (
          // Document cards reuse the single document-pages pagination
          // implementation: the host boots these mounts through the neutral
          // data-client-mount contract (a MutationObserver repaginates when
          // lazy content lands) while mount-less hosts render the same
          // content unpaginated.
          <div className={stageClass} data-client-mount="document-pages mermaid">
            {sanitized}
          </div>
        ) : (
          sanitized
        )}
      </div>
    </div>
  );
}

export function StagePreview({
  host,
  work,
  documentNodes,
  options,
}: {
  readonly host: ElefHost;
  readonly work: WorkSummary;
  readonly documentNodes: readonly unknown[];
  readonly options: ElefMountOptions;
}): JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mediaBaseUrl = options.resolveMediaBaseUrl?.(work) ?? "";
  const key = previewCacheKey(work, documentNodes, mediaBaseUrl);
  const [cacheRevision, setVersion] = useState(0);
  const [localPreview, setLocalPreview] = useState<{ readonly key: string; readonly state: PreviewState } | null>(null);

  useSlideScale(containerRef as RefObject<HTMLElement | null>, work.kind === "document" ? { width: 794, height: 1123 } : {});

  useEffect(() => {
    let set = previewListeners.get(host);
    if (set === undefined) {
      set = new Set();
      previewListeners.set(host, set);
    }
    const listener = () => setVersion((v) => v + 1);
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  }, [host]);

  useEffect(() => {
    // A one-off preview can exceed the shared cache budget. Keep displaying
    // that result for this stage instead of refetching it on unrelated cache
    // eviction notifications.
    if (localPreview?.key === key) return;
    const cached = readPreviewCache(host, key);
    if (cached?.phase === "ready" || cached?.phase === "unavailable") return;
    let active = true;
    void afterIdle().then(async () => {
      if (!active) return;
      const state = await loadPreview(host, key, work, documentNodes, mediaBaseUrl, () => active);
      if (active && readPreviewCache(host, key) === undefined) {
        setLocalPreview({ key, state });
      }
    });
    return () => {
      active = false;
    };
  }, [host, key, work, documentNodes, mediaBaseUrl, cacheRevision, localPreview]);

  const sanitize = useCallback((container: Element, html: string) => {
    sanitizePreview(container, html, {
      interactive: false,
      documentPagination: work.kind === "document",
      mediaBaseUrl,
    });
  }, [work.kind, mediaBaseUrl]);
  const cached = readPreviewCache(host, key) ?? (localPreview?.key === key ? localPreview.state : undefined);
  if (cached?.phase !== "ready" || cached.html === undefined) {
    return (
      <div ref={containerRef} className="library-preview">
        <div
          className="library-stage-preview-frame"
          data-preview-state={cached?.phase ?? "loading"}
        >
          {cached?.phase === "unavailable" ? (cached.message ?? "Preview unavailable.") : "Loading preview…"}
        </div>
      </div>
    );
  }

  const theme = cached.theme ?? "match";
  const typography = cached.typography ?? "book";
  const stageClass =
    work.kind === "presentation"
      ? `library-preview-stage presentation-surface work-surface slides slides-theme-${theme} slides-typography-${typography} slides-presentation-${presentationTheme(theme, typography)} work-theme-${theme} work-typography-${typography}`
      : `library-preview-page document-reader document-theme-${theme} document-typography-${typography} work-theme-${theme} work-typography-${typography}`;
  const sanitized = (
    <SafeHtml
      {...(work.kind === "document" ? { className: "document-surface", documentPageSurface: true } : { className: stageClass })}
      html={cached.html}
      sanitize={sanitize}
    />
  );
  return (
    <div ref={containerRef} className="library-preview">
      <div className="library-stage-preview-frame" aria-hidden="true" inert data-preview-state="ready">
        {work.kind === "document" ? (
          <div className={stageClass} data-client-mount="document-pages mermaid">
            {sanitized}
          </div>
        ) : (
          sanitized
        )}
      </div>
    </div>
  );
}
