export function railsMediaUploadHeaders() {
  return { "X-CSRF-Token": document.querySelector('meta[name="csrf-token"]')?.content || "" }
}

export async function ensureRailsMediaPersisted(mediaController) {
  const form = mediaController.element.closest("form") || mediaController.element
  const kind = mediaController.hasWorkKindValue ? mediaController.workKindValue : "presentation"
  const fallbackTitle = kind === "document" ? "Untitled document" : "Untitled presentation"
  const title = form.querySelector(`input[name="${kind}[title]"]`)?.value || fallbackTitle
  const source = mediaController.editor?.value || form.querySelector(`textarea[name="${kind}[source]"]`)?.value || ""
  const theme = form.querySelector(`select[name="${kind}[theme]"]`)?.value || ""
  const typography = form.querySelector(`select[name="${kind}[typography]"]`)?.value || ""

  const body = new FormData()
  body.append(`${kind}[title]`, title)
  body.append(`${kind}[source]`, source)
  body.append(`${kind}[theme]`, theme)
  body.append(`${kind}[typography]`, typography)
  body.append("editor_mode", form.querySelector('[name="editor_mode"]')?.value || "visual")

  const response = await fetch(form.action, {
    method: "POST",
    headers: { Accept: "application/json", ...railsMediaUploadHeaders() },
    body
  })

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}))
    throw new Error(errorData.errors?.join(", ") || `Failed to save new ${kind} before upload.`)
  }

  const data = await response.json()
  mediaController.enabledValue = true
  mediaController.uploadUrlValue = data.upload_url
  const workUrl = data.upload_url.replace(/\/assets\/?$/, "")
  if (form) {
    form.action = workUrl
    let methodInput = form.querySelector('input[name="_method"]')
    if (!methodInput) {
      methodInput = document.createElement("input")
      methodInput.type = "hidden"
      methodInput.name = "_method"
      methodInput.value = "patch"
      form.prepend(methodInput)
    }
    let lockInput = form.querySelector(`input[name="${kind}[lock_version]"]`)
    if (!lockInput) {
      lockInput = document.createElement("input")
      lockInput.type = "hidden"
      lockInput.name = `${kind}[lock_version]`
      form.prepend(lockInput)
    }
    lockInput.value = data.lock_version ?? 0

    let baseRevInput = form.querySelector(`input[name="${kind}[base_revision]"]`)
    if (!baseRevInput) {
      baseRevInput = document.createElement("input")
      baseRevInput.type = "hidden"
      baseRevInput.name = `${kind}[base_revision]`
      form.prepend(baseRevInput)
    }
    baseRevInput.value = data.revision_token || ""

    let sessionInput = form.querySelector(`input[name="${kind}[edit_session_id]"]`)
    if (!sessionInput) {
      sessionInput = document.createElement("input")
      sessionInput.type = "hidden"
      sessionInput.name = `${kind}[edit_session_id]`
      sessionInput.value = typeof globalThis.crypto?.randomUUID === "function" ? crypto.randomUUID() : Math.random().toString(36).slice(2)
      form.prepend(sessionInput)
    }

    const previewController = mediaController.application.getControllerForElementAndIdentifier(mediaController.element, "preview")
    if (previewController) previewController.urlValue = `${workUrl}/preview`
    const autosaveController = mediaController.application.getControllerForElementAndIdentifier(mediaController.element, "autosave")
    if (autosaveController) {
      autosaveController.workIdValue = data.id
      autosaveController.saveEnabledValue = true
      autosaveController.updateRevisionTokens(data)
    }
  }
  window.history.replaceState({}, "", data.edit_url || `${workUrl}/edit`)
  return true
}
