import { sanitizePreview as installSanitizedPreview } from "@elef/client/sanitize"
import { markProjectionBlocksReadOnly } from "./projection_editability.js"
import { markStage } from "./stage_marks.js"

const SAFE_IMAGE_ACCEPT = ".avif,.bmp,.gif,.heic,.heif,.jpeg,.jpg,.png,.tif,.tiff,.webp,image/avif,image/bmp,image/gif,image/heic,image/jpeg,image/png,image/tiff,image/webp"

const EDITOR_VIEW = `
  <section class="editor-shell" aria-label="Visual editor">
    <header class="editor-shell-header">
      <div class="editor-title-field" data-editor-view-target="titleField" hidden>
        <label class="editor-title-label" data-editor-view-target="titleLabel">Title</label>
        <input class="editor-title-input" autocomplete="off" data-editor-view-target="title" data-dirty-target="field" data-autosave-target="field" data-action="input->dirty#markDirty input->autosave#schedule">
      </div>
      <div class="editor-kind-badge" data-editor-view-target="kindBadge"></div>
    </header>

    <section class="slide-overview" aria-labelledby="slide-overview-heading" data-editor-view-target="slideOverview">
      <div class="slide-overview-heading-row">
        <div><h3 data-editor-view-target="slideHeading">Slide overview</h3><p data-slide-overview-target="count" aria-live="polite">0 slides</p></div>
        <div class="slide-overview-actions" aria-label="Slide actions">
          <button type="button" data-action="slide-overview#add" aria-label="Add slide after selected">Add</button>
          <button type="button" data-action="slide-overview#duplicate" aria-label="Duplicate selected slide">Duplicate</button>
          <button type="button" data-action="slide-overview#delete" aria-label="Delete selected slide">Delete</button>
          <button type="button" data-action="slide-overview#moveUp" aria-label="Move selected slide earlier">↑</button>
          <button type="button" data-action="slide-overview#moveDown" aria-label="Move selected slide later">↓</button>
        </div>
      </div>
      <div class="slide-overview-grid" data-slide-overview-target="grid" role="group" aria-label="Slides"></div>
      <section class="slide-overflow-warnings" data-slide-overview-target="warnings" aria-label="Slide overflow warnings" role="status" hidden><h4>Overflow warnings</h4><ul></ul></section>
    </section>

    <div class="editor-layout">
      <div class="source-pane">
        <div class="field source-field relative mb-4" data-editor-view-target="sourceField">
          <label class="sr-only" data-editor-view-target="sourceLabel">Markdown source</label>
          <div class="editor-toolbar" aria-label="Editor controls">
            <div class="editor-mode-switch" role="group" aria-label="Editing mode">
              <button type="button" class="editor-mode-button" data-editor-target="visualButton" data-action="click->editor#showVisual">Visual</button>
              <button type="button" class="editor-mode-button" data-editor-target="sourceButton" data-action="click->editor#showSource">Source</button>
              <span class="editor-editing-mode" data-editor-target="editingMode" data-editor-view-target="editingMode" aria-live="polite"></span>
            </div>
            <span class="editor-mode" data-editor-target="mode" data-mode="standard" aria-live="polite">Standard</span>
            <span class="editor-command" data-editor-target="command" aria-live="polite"></span>
            <details class="editor-settings appearance-settings" data-controller="appearance" data-appearance-target="panelContainer">
              <summary class="editor-reveal-metadata">Appearance</summary>
              <div class="editor-settings-panel appearance-fields" aria-label="Visual appearance controls">
                <div data-appearance-target="themeField">
                  <label class="appearance-label mb-1 block font-extrabold" data-editor-view-target="themeLabel">Theme</label>
                  <select class="appearance-select w-full rounded-xl p-3" data-appearance-target="theme" data-dirty-target="field" data-autosave-target="field" data-action="change->dirty#markDirty change->autosave#schedule">
                    <option value="">Workspace default</option><option value="light">Light</option><option value="dark">Dark</option><option value="match">Match</option>
                  </select>
                </div>
                <div data-appearance-target="typographyField">
                  <label class="appearance-label mb-1 block font-extrabold" data-editor-view-target="typographyLabel">Typography</label>
                  <select class="appearance-select w-full rounded-xl p-3" data-appearance-target="typography" data-dirty-target="field" data-autosave-target="field" data-action="change->dirty#markDirty change->autosave#schedule">
                    <option value="">Workspace default</option><option value="book">Book</option><option value="modern">Modern</option><option value="technical">Technical</option>
                  </select>
                </div>
                <p class="field-hint appearance-hint" data-appearance-target="hint">Appearance overrides stay in the Markdown front matter.</p>
              </div>
            </details>
            <button type="button" class="editor-reveal-metadata" data-editor-target="metadataToggle" data-action="editor#toggleMetadataVisibility">Reveal source metadata</button>
          </div>

          <div class="media-editor-controls mb-3 flex flex-wrap items-center gap-2" aria-label="Media controls">
            <button type="button" class="button secondary" data-action="media#choose" data-editor-view-target="mediaButton">Add image</button>
            <label class="media-fit-control">Fit
              <select data-media-target="fit"><option value="contain">Contain</option><option value="cover">Cover</option></select>
            </label>
            <input type="file" hidden data-media-target="input" data-action="change->media#selected" data-editor-view-target="mediaInput">
            <span class="media-upload-status" data-media-target="status" role="status" aria-live="polite" aria-busy="false"></span>
          </div>

          <div class="editor-surface" data-editor-target="surface" data-snippet-palette-target="editor" data-math-shorthand-target="editor" data-math-shortcut-palette-target="editor" data-metadata-assist-target="editor" data-document-link-palette-target="editor" data-action="dragover->media#sourceDragOver:capture dragleave->media#sourceDragLeave drop->media#sourceDrop:capture"></div>
          <textarea rows="24" class="editor-input-proxy" spellcheck="false" tabindex="-1" aria-label="Markdown source" data-editor-target="input" data-dirty-target="field" data-autosave-target="field" data-snippet-palette-target="editor" data-math-shorthand-target="editor" data-math-shortcut-palette-target="editor" data-metadata-assist-target="editor" data-document-link-palette-target="editor" data-action="input->dirty#markDirty input->snippet-palette#input keydown->snippet-palette#keydown keydown->math-shorthand#keydown input->math-shortcut-palette#input keydown->math-shortcut-palette#keydown input->mermaid-assist#input input->metadata-assist#input keydown->metadata-assist#keydown input->document-link-palette#input keydown->document-link-palette#keydown"></textarea>
          <div class="snippet-palette" data-snippet-palette-target="palette" hidden role="listbox" aria-label="Snippet suggestions"></div>
          <div class="snippet-palette math-shortcut-palette" data-math-shortcut-palette-target="palette" hidden role="listbox" aria-label="Math shortcut suggestions"></div>
          <div class="snippet-palette" data-mermaid-assist-target="palette" hidden role="listbox" aria-label="Mermaid suggestions"></div>
          <div class="snippet-palette" data-metadata-assist-target="palette" hidden role="listbox" aria-label="Metadata suggestions"></div>
          <div class="snippet-palette" data-document-link-palette-target="palette" hidden role="listbox" aria-label="Document link suggestions"></div>
          <p class="field-hint editor-mode-hint">Edit directly on the page. Type / for blocks or @ inside math.</p>
        </div>

        <div class="presentation-editor-tools" aria-label="Presentation editing tools" data-editor-view-target="presentationTools">
        </div>
      </div>

      <div class="editor-splitter" role="separator" aria-label="Resize source and preview" aria-orientation="vertical" aria-valuemin="20" aria-valuemax="80" aria-valuenow="46" tabindex="0" data-controller="editor-splitter" data-action="pointerdown->editor-splitter#start pointermove->editor-splitter#move pointerup->editor-splitter#end pointercancel->editor-splitter#end lostpointercapture->editor-splitter#end keydown->editor-splitter#keydown"></div>
      <script type="application/json" data-editor-map-json></script>
      <div class="editor-projection preview-pane" data-visual-editor-target="projection" data-preview-target="container" data-presentation-target="stage" aria-label="Visual editing surface" data-action="dragover->media#dragOver dragleave->media#dragLeave drop->media#drop" tabindex="-1"></div>
    </div>

    <section class="preview-warnings rounded-xl border border-[#e7c56d] bg-[#fff8df] p-3 text-[#765700]" data-preview-target="warnings" aria-label="Preview warnings" hidden><h3 class="mb-1 text-sm font-bold">Preview warnings</h3><ul class="list-disc pl-5 text-sm"></ul></section>
    <div class="editor-footer">
      <div class="editor-micro-rail-left">
        <span class="editor-micro-title" data-editor-view-target="microTitle"></span>
      </div>
      <div class="editor-actions">
        <button type="submit" class="button primary" data-dirty-target="saveButton" data-editor-view-target="saveButton">Save</button>
        <a class="button" data-editor-view-target="previewLink" data-dirty-navigation="true" hidden>Preview</a>
        <span class="dirty-state" data-autosave-target="status" aria-live="polite">Saved</span>
        <button type="button" class="autosave-retry" data-autosave-target="retry" data-action="autosave#retry" hidden>Retry save</button>
        <span class="release-state" data-editor-view-target="releaseState" hidden></span>
        <span class="dirty-state" data-preview-target="status" aria-live="polite"></span>
        <button type="button" class="preview-retry" data-preview-target="retry" data-action="preview#retry" hidden>Retry preview</button>
        <button type="button" class="editor-micro-btn" data-editor-view-target="togglePreviewButton" title="Toggle preview (⌘\\)">Split ⌘\\</button>
        <button type="button" class="editor-micro-btn" data-editor-view-target="commandPaletteButton" title="Command palette (⌘K)">⌘K</button>
      </div>
      <span class="presentation-editor-status" data-presentation-editor-target="status" aria-live="polite"></span>
    </div>
    <dialog id="conflict-dialog" class="conflict-dialog" data-autosave-target="conflict" aria-labelledby="conflict-title" aria-describedby="conflict-message">
      <div class="conflict-content">
        <p class="conflict-eyebrow">EXTERNAL CHANGE</p>
        <h2 id="conflict-title">This Work changed elsewhere</h2>
        <p id="conflict-message" class="conflict-explanation" data-autosave-target="conflictMessage">A newer version is active; your draft was preserved.</p>
        <div class="conflict-columns">
          <section><h3>Your edits</h3><pre id="conflict-local" class="conflict-source" data-autosave-target="localSource"></pre></section>
          <section><h3>Current version · <span id="conflict-source-name"></span></h3><pre id="conflict-disk" class="conflict-source" data-autosave-target="serverSource"></pre></section>
        </div>
        <label class="merge-label" for="conflict-merge">Merged Markdown</label>
        <textarea id="conflict-merge" class="conflict-merge" spellcheck="false" aria-label="Merged Markdown version" data-autosave-target="mergeSource"></textarea>
        <div class="dialog-actions conflict-actions">
          <button id="use-disk-version" class="button secondary" type="button" data-conflict-resolution="disk">Use current version</button>
          <button id="save-merged-version" class="button secondary" type="button" data-conflict-resolution="merge">Save merged version</button>
          <button id="keep-local-version" class="button primary" type="button" data-conflict-resolution="local">Keep my edits</button>
        </div>
      </div>
    </dialog>
  </section>
`

interface OpenedEditor {
  setSelectionRange(anchor: number): void;
  focus(): void;
  projectionController(): { restoreCaret(sourceOffset: number): boolean } | null | undefined;
}

export function focusOpenedEditor(editor: OpenedEditor | null | undefined, mode: string): boolean {
  if (!editor) return false
  editor.setSelectionRange(0)
  if (mode === "visual") return editor.projectionController()?.restoreCaret(0) === true
  editor.focus()
  return true
}

const TARGET = "[data-editor-view-target]"

export interface EditorViewIds {
  [key: string]: string | undefined;
}

export interface EditorViewConfig {
  kind: string;
  title?: string;
  titleName?: string;
  source?: string;
  sourceName?: string;
  authoringRegistry?: unknown;
  theme?: string;
  themeName?: string;
  typography?: string;
  typographyName?: string;
  mode?: string;
  visualDisabled?: boolean;
  visualDisabledMessage?: string;
  slideCount?: number | string;
  editorMap?: unknown;
  previewHtml?: string;
  warnings?: unknown[];
  showSubmit?: boolean;
  previewUrl?: string;
  persisted?: boolean;
  showSaveStatus?: boolean;
  releaseState?: string;
  releaseStatus?: string;
  documentTitles?: unknown;
  showTitle?: boolean;
  ids?: EditorViewIds;
  desktopFeatures?: DesktopFeatures | undefined;
}

// Profile-driven editor capabilities. Every flag defaults to enabled when
// absent, so hosts that never set desktopFeatures (Rails, repository Dev)
// render exactly what they render today; the Stable desktop profile passes
// all false and the view omits the excluded entry points from the DOM.
export interface DesktopFeatures {
  visualEditing?: boolean | undefined;
  presentationEditing?: boolean | undefined;
  slideOverview?: boolean | undefined;
  documentLinks?: boolean | undefined;
}

// Share in-flight fetches across installs without retaining completed media
// or failed URLs for the lifetime of a desktop session.
const pendingImagePreloads = new WeakMap<Document, Map<string, HTMLLinkElement>>()
const boundPreviewShortcutDocs = new WeakSet<Document>()

export function installPreviewHtml(container: Element, html: string): void {
  const mediaBaseUrl = container.closest("form")?.dataset.mediaAssetBaseUrlValue || ""
  installSanitizedPreview(container, html, { mediaBaseUrl })
  // This invariant also applies to detached/headless preview installs.
  if (!container.hasAttribute("data-visual-editor-target")) markProjectionBlocksReadOnly(container)
  // Start image fetches without rendering: the pre-pagination gate
  // defers skipped-subtree image loads until paginate-start, which is too
  // late to measure. Preloads use the installed (media-rebased, absolute)
  // srcs so they hit the same cache entries the img elements will read;
  // the fonts+images first-pass wait observes their completion. Lifting
  // the gate here instead would render the whole unpaginated tree during
  // the async install-to-paginate gap (pure waste: pagination rebuilds it
  // immediately), so the gate stays until is-paginated flips at pass start.
  // Links always go to the live document head: install containers may be
  // detached template content whose owner document has no head.
  const liveHead = typeof document === "undefined" ? null : document.head
  if (!liveHead) return
  const liveDoc = liveHead.ownerDocument
  const pending = pendingImagePreloads.get(liveDoc) ?? new Map<string, HTMLLinkElement>()
  pendingImagePreloads.set(liveDoc, pending)
  for (const image of container.querySelectorAll("img[src]")) {
    const src = image.getAttribute("src") || ""
    if (src === "" || src.startsWith("data:") || src.startsWith("blob:") || pending.has(src)) continue
    const link = liveDoc.createElement("link")
    link.rel = "preload"
    link.setAttribute("as", "image")
    link.href = src
    const settled = () => {
      link.removeEventListener("load", settled)
      link.removeEventListener("error", settled)
      pending.delete(src)
      link.remove()
    }
    link.addEventListener("load", settled)
    link.addEventListener("error", settled)
    pending.set(src, link)
    liveHead.appendChild(link)
  }
}

export function mountEditorHosts(root: Document | null | undefined = globalThis.document): void {
  if (!root) return
  const hosts = root.querySelectorAll<HTMLElement>("[data-editor-view-config]")
  for (const host of hosts) {
    if (host.dataset.editorViewMounted === "true") continue
    const config = JSON.parse(host.dataset.editorViewConfig as string) as EditorViewConfig
    renderEditorView(host, config)
    const form = host.closest("form")
    if (form && host.dataset.editorFormControllers) form.dataset.controller = host.dataset.editorFormControllers
    host.dataset.editorViewMounted = "true"
  }
}

export function renderEditorView(container: Element | null, config: EditorViewConfig): Element | null {
  if (!container?.ownerDocument) throw new TypeError("Editor view needs a DOM container")
  if (!config || !["document", "presentation"].includes(config.kind)) throw new TypeError("Editor view needs a supported work kind")

  const doc = container.ownerDocument
  const template = doc.createElement("template")
  template.innerHTML = EDITOR_VIEW
  const root = template.content.querySelector(".editor-shell") as Element
  const get = (name: string): HTMLElement => root.querySelector(`${TARGET}[data-editor-view-target~="${name}"]`) as HTMLElement
  const label = config.kind === "document" ? "Document" : "Presentation"
  const ids: EditorViewIds = config.ids || {}

  get("title").setAttribute("value", config.title || "")
  get("microTitle").textContent = config.title || "Untitled"
  ;(get("title") as HTMLInputElement).addEventListener("input", () => {
    get("microTitle").textContent = (get("title") as HTMLInputElement).value.trim() || "Untitled"
  })
  if (ids.title) get("title").id = ids.title
  if (config.titleName) (get("title") as HTMLInputElement).name = config.titleName
  get("titleLabel").setAttribute("for", ids.title || "elef-editor-title")
  if (ids.title) get("title").id = ids.title

  const sourceField = root.querySelector(".source-field") as HTMLElement
  sourceField.id = ids.field || "elef-editor-field"
  root.querySelector(".editor-splitter")?.setAttribute("aria-controls", sourceField.id)
  sourceField.dataset.editorInitialSourceValue = JSON.stringify(config.source || "")
  sourceField.dataset.authoringRegistry = JSON.stringify(config.authoringRegistry || [])

  const sourceLabel = get("sourceLabel")
  sourceLabel.textContent = "Markdown source"
  sourceLabel.id = ids.label || `${ids.surface || ids.source || "elef-source"}_label`
  sourceLabel.setAttribute("for", ids.source || "elef-source")

  const sourceSurface = root.querySelector("[data-editor-target='surface']") as HTMLElement
  sourceSurface.id = ids.surface || `${ids.source || "elef-source"}_editor`
  sourceSurface.setAttribute("aria-labelledby", sourceLabel.id)
  for (const target of ["snippet-palette", "math-shorthand", "math-shortcut-palette"]) {
    sourceSurface.dataset[`${target.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())}Target`] = "editor"
  }
  const sourceInput = root.querySelector("[data-editor-target='input']") as HTMLTextAreaElement
  sourceInput.id = ids.source || "elef-source"
  sourceInput.textContent = config.source || ""
  if (config.sourceName) sourceInput.name = config.sourceName
  for (const [name, suffix, options] of [
    ["snippet-palette", "snippet_palette", "snippet-palette"],
    ["math-shortcut-palette", "math_shortcut_palette", "math-shortcut-palette"],
    ["mermaid-assist", "mermaid_assist_palette", "mermaid-assist"],
    ["metadata-assist", "metadata_assist_palette", "metadata-assist"],
    ["document-link-palette", "document_link_palette", "document-link-palette"]
  ]) {
    const palette = root.querySelector(`[data-${options}-target="palette"]`) as Element
    palette.id = `${ids.surface || ids.source || "elef-source"}_${suffix}`
  }

  get("themeLabel").setAttribute("for", ids.theme || "elef-theme")
  const theme = root.querySelector("[data-appearance-target='theme']") as HTMLSelectElement
  theme.id = ids.theme || "elef-theme"
  if (config.themeName) theme.name = config.themeName
  selectValue(theme, config.theme || "")
  get("typographyLabel").setAttribute("for", ids.typography || "elef-typography")
  const typography = root.querySelector("[data-appearance-target='typography']") as HTMLSelectElement
  typography.id = ids.typography || "elef-typography"
  if (config.typographyName) typography.name = config.typographyName
  selectValue(typography, config.typography || "")

  const visualButton = root.querySelector("[data-editor-target='visualButton']") as HTMLButtonElement
  const sourceButton = root.querySelector("[data-editor-target='sourceButton']") as Element
  if (ids.visualMode) visualButton.id = ids.visualMode
  if (ids.sourceMode) sourceButton.id = ids.sourceMode
  const mode = config.mode === "source" ? "source" : "visual"
  setPressed(visualButton, mode === "visual")
  setPressed(sourceButton, mode === "source")
  visualButton.disabled = Boolean(config.visualDisabled)
  if (config.visualDisabled) visualButton.title = config.visualDisabledMessage || "Visual preview is not ready"
  get("editingMode").textContent = mode === "visual" ? "Visual" : "Source"
  const form = container.closest("form")
  if (form) form.dataset.editorMode = mode
  ;(root.querySelector(".appearance-settings") as HTMLElement).hidden = mode !== "visual"
  ;(root.querySelector("[data-editor-target='metadataToggle']") as HTMLElement).hidden = mode === "visual"
  get("slideHeading").id = ids.slideHeading || "slide-overview-heading"
  ;(root.querySelector(".slide-overview") as Element).setAttribute("aria-labelledby", get("slideHeading").id)
  const slideCount = root.querySelector("[data-slide-overview-target='count']") as Element
  const count = Number(config.slideCount) || 0
  slideCount.textContent = `${count} ${count === 1 ? "slide" : "slides"}`

  const map = root.querySelector("[data-editor-map-json]") as Element
  map.textContent = JSON.stringify(config.editorMap || {})
  const projection = root.querySelector("[data-preview-target='container']") as Element
  projection.id = ids.preview || "elef-editor-preview"
  projection.setAttribute("aria-label", mode === "visual" ? "Visual editing surface" : "Rendered preview")
  markStage("projection-install-start")
  installPreviewHtml(projection, config.previewHtml || "")
  markStage("projection-install-end")
  renderWarnings(root.querySelector("[data-preview-target='warnings'] ul") as Element, config.warnings || [])
  ;(root.querySelector("[data-preview-target='warnings']") as HTMLElement).hidden = !config.warnings?.length

  const saveButton = get("saveButton")
  saveButton.textContent = `Save ${label.toLowerCase()}`
  saveButton.hidden = config.showSubmit === false
  const saveStatus = root.querySelector('[data-autosave-target="status"]') as Element
  if (ids.saveState) saveStatus.id = ids.saveState
  const retryButton = root.querySelector('[data-autosave-target="retry"]') as Element
  if (ids.retrySave) {
    retryButton.id = ids.retrySave
    retryButton.removeAttribute("data-action")
  }
  get("previewLink").hidden = !config.previewUrl
  if (config.previewUrl) (get("previewLink") as HTMLAnchorElement).href = config.previewUrl
  const persisted = Boolean(config.persisted)
  ;(root.querySelector("[data-autosave-target='retry']") as HTMLElement).hidden = !persisted
  if (config.showSaveStatus === false) {
    // Quiet-save hosts show no save status, unsaved marker, or manual retry:
    // saves run silently and retry automatically.
    saveStatus.remove()
    retryButton.remove()
  }
  get("releaseState").hidden = !config.releaseState
  if (config.releaseState) {
    get("releaseState").dataset.releaseStatus = config.releaseStatus || ""
    get("releaseState").textContent = config.releaseState
  }
  const togglePreviewBtn = get("togglePreviewButton") as HTMLButtonElement
  const togglePreview = () => {
    const activeForm = root.closest("form")
    if (activeForm && activeForm.dataset.editorMode !== "source") return
    const layout = root.querySelector(".editor-layout")
    if (!layout) return
    const hidden = layout.classList.toggle("is-preview-hidden")
    togglePreviewBtn.textContent = hidden ? "Source ⌘\\" : "Split ⌘\\"
  }
  togglePreviewBtn.addEventListener("click", togglePreview)
  if (!boundPreviewShortcutDocs.has(doc)) {
    boundPreviewShortcutDocs.add(doc)
    doc.addEventListener("keydown", (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key === "\\") {
        const activeForm = doc.querySelector<HTMLFormElement>("form[data-editor-mode='source']")
        const btn = activeForm?.querySelector<HTMLButtonElement>("[data-editor-view-target='togglePreviewButton']")
        if (!btn) return
        event.preventDefault()
        btn.click()
      }
    })
  }
  const commandPaletteBtn = get("commandPaletteButton") as HTMLButtonElement
  const paletteTrigger = doc.querySelector<HTMLButtonElement>(".command-palette-trigger")
  commandPaletteBtn.hidden = !paletteTrigger
  commandPaletteBtn.addEventListener("click", () => {
    doc.querySelector<HTMLButtonElement>(".command-palette-trigger")?.click()
  })
  container.replaceChildren(template.content)
  const mountedRoot = container.querySelector(".editor-shell")
  const desktopFeatures: DesktopFeatures = config.desktopFeatures || {}
  configureEditorKind(mountedRoot, config.kind, {
    documentTitles: config.documentTitles,
    sourceName: config.sourceName,
    showTitle: config.showTitle,
    documentLinksEnabled: desktopFeatures.documentLinks !== false,
    visualEditingEnabled: desktopFeatures.visualEditing !== false,
    presentationEditingEnabled: desktopFeatures.presentationEditing !== false,
    slideOverviewEnabled: desktopFeatures.slideOverview !== false
  })
  return mountedRoot
}

export interface EditorKindOptions {
  documentTitles?: unknown;
  sourceName?: string | undefined;
  showTitle?: boolean | undefined;
  formControllers?: string | undefined;
  documentLinksEnabled?: boolean | undefined;
  visualEditingEnabled?: boolean | undefined;
  presentationEditingEnabled?: boolean | undefined;
  slideOverviewEnabled?: boolean | undefined;
}

export function configureEditorKind(root: Element | null, kind: string, {
  documentTitles = [], sourceName, showTitle = false, formControllers,
  documentLinksEnabled = true, visualEditingEnabled = true,
  presentationEditingEnabled = true, slideOverviewEnabled = true
}: EditorKindOptions = {}) {
  if (!root?.querySelector) throw new TypeError("Editor kind needs a rendered editor view")
  if (!["document", "presentation"].includes(kind)) throw new TypeError("Editor view needs a supported work kind")

  const isDocument = kind === "document"
  const sourceField = root.querySelector(".source-field") as HTMLElement
  const sourceSurface = root.querySelector("[data-editor-target='surface']") as HTMLElement
  const sourceInput = root.querySelector("[data-editor-target='input']") as HTMLTextAreaElement
  const controllerNames = ["editor", "snippet-palette", "math-shorthand", "math-shortcut-palette", "mermaid-assist", "metadata-assist"]
  const documentLinkActions = ["input->document-link-palette#input", "keydown->document-link-palette#keydown"]

  root.setAttribute("aria-label", `${visualEditingEnabled ? "Visual" : "Source"} ${kind} editor`)
  ;(root.querySelector('[data-editor-view-target="kindBadge"]') as Element).textContent = isDocument ? "Document" : "Presentation"
  ;(root.querySelector('[data-editor-view-target="titleField"]') as HTMLElement).hidden = isDocument || !showTitle
  const useDocumentLinks = isDocument && documentLinksEnabled
  sourceField.dataset.controller = [...controllerNames, ...(useDocumentLinks ? ["document-link-palette"] : [])].join(" ")
  if (useDocumentLinks) sourceField.dataset.documentLinkPaletteTitlesValue = JSON.stringify(documentTitles)
  else delete sourceField.dataset.documentLinkPaletteTitlesValue
  sourceInput.name = sourceName || `${kind}[source]`

  const actions = new Set((sourceInput.dataset.action || "").split(/\s+/).filter(Boolean))
  for (const action of documentLinkActions) actions.delete(action)
  if (useDocumentLinks) {
    sourceSurface.dataset.documentLinkPaletteTarget = "editor"
    sourceInput.dataset.documentLinkPaletteTarget = "editor"
    documentLinkActions.forEach(action => actions.add(action))
    delete sourceField.dataset.presentationEditorTarget
  } else {
    delete sourceSurface.dataset.documentLinkPaletteTarget
    delete sourceInput.dataset.documentLinkPaletteTarget
    if (isDocument || !presentationEditingEnabled) delete sourceField.dataset.presentationEditorTarget
    else sourceField.dataset.presentationEditorTarget = "source"
    if (!documentLinksEnabled) {
      root.querySelectorAll("[data-document-link-palette-target]").forEach(element => element.removeAttribute("data-document-link-palette-target"))
      root.querySelector("[aria-label='Document link suggestions']")?.remove()
    }
  }
  sourceInput.dataset.action = [...actions].join(" ")

  const hint = root.querySelector(".editor-mode-hint") as Element
  hint.textContent = visualEditingEnabled
    ? `Edit directly on the page. Type / for blocks${documentLinksEnabled ? ", [[ for links" : ""}, or @ inside math.`
    : "Write in Markdown. Type / for blocks or @ inside math."
  ;(root.querySelector('[data-editor-view-target="mediaButton"]') as Element).textContent = isDocument ? "Add image" : "Add image or MP4"
  ;(root.querySelector('[data-editor-view-target="mediaInput"]') as Element).setAttribute(
    "accept",
    isDocument ? SAFE_IMAGE_ACCEPT : `${SAFE_IMAGE_ACCEPT},.mp4,video/mp4`
  )
  const presentationTools = root.querySelector('[data-editor-view-target="presentationTools"]') as HTMLElement | null
  if (presentationTools) presentationTools.hidden = isDocument || !presentationEditingEnabled
  const slideOverview = root.querySelector('[data-editor-view-target="slideOverview"]') as HTMLElement | null
  if (slideOverview) slideOverview.hidden = isDocument || !slideOverviewEnabled
  const presentationStatus = root.querySelector("[data-presentation-editor-target='status']") as HTMLElement | null
  if (presentationStatus) presentationStatus.hidden = isDocument || !presentationEditingEnabled
  if (!visualEditingEnabled) {
    root.querySelector("[data-editor-target='visualButton']")?.remove()
    root.querySelector("[data-editor-target='sourceButton']")?.remove()
    root.querySelector(".editor-mode-switch")?.removeAttribute("role")
    root.querySelector(".editor-mode-switch")?.removeAttribute("aria-label")
    ;(root.querySelector("[data-editor-view-target='editingMode']") as Element).textContent = "Source"
    root.querySelector("[data-visual-editor-target='projection']")?.removeAttribute("data-visual-editor-target")
    markProjectionBlocksReadOnly(root.querySelector("[data-preview-target='container']"))
  }
  if (!presentationEditingEnabled) presentationTools?.remove()
  if (!slideOverviewEnabled) slideOverview?.remove()

  const form = root.closest("form")
  if (form) {
    form.dataset.visualEditorKindValue = kind
    const formActions = new Set((form.dataset.action || "").split(/\s+/).filter(Boolean))
    const projectionKeydown = "keydown->visual-editor#projectionKeydown"
    formActions.delete(projectionKeydown)
    if (isDocument && visualEditingEnabled) formActions.add(projectionKeydown)
    if (!slideOverviewEnabled) {
      for (const action of ["input->slide-overview#sourceChanged", "change->slide-overview#sourceChanged", "preview:updated->slide-overview#previewUpdated"]) {
        formActions.delete(action)
      }
    }
    form.dataset.action = [...formActions].join(" ")
    if (formControllers !== undefined) form.dataset.controller = formControllers
  }
  return root
}

export function enableVisualModeAfterPreview(root: any, detail: any): boolean {
  if (!detail?.response?.ok || typeof detail.payload?.html !== "string") return false
  return enableVisualMode(root)
}

export function enableVisualModeFromInstalledPreview(root: any): boolean {
  const preview = root?.previewController
  const projection = root?.querySelector?.("[data-preview-target='container']")
  if (preview?.projectionFresh !== true || !projection?.childElementCount) return false
  return enableVisualMode(root)
}

function enableVisualMode(root: any): boolean {
  const button = root?.querySelector?.("[data-editor-target='visualButton']")
  if (!button) return false
  button.disabled = false
  button.title = "Edit the rendered Work visually"
  return true
}

function setPressed(button: Element, pressed: boolean): void {
  button.classList.toggle("is-active", pressed)
  button.setAttribute("aria-pressed", String(pressed))
}

function selectValue(select: Element, value: string): void {
  for (const option of select.querySelectorAll<HTMLOptionElement>("option")) {
    if (option.value === value) option.setAttribute("selected", "")
    else option.removeAttribute("selected")
  }
}

function renderWarnings(list: Element, warnings: unknown[]): void {
  list.replaceChildren(...warnings.map(warning => {
    const item = list.ownerDocument.createElement("li")
    item.textContent = String(warning)
    return item
  }))
}
