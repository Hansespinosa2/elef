export async function downloadRailsPptx({
  url,
  currentDraft,
  libraryUrl,
  exportPptxModel,
  downloadBlob,
  fetchImpl = globalThis.fetch,
  findDraftForm = () => globalThis.document.querySelector('form[data-controller~="autosave"]'),
  readCsrfToken = () => globalThis.document.querySelector('meta[name="csrf-token"]')?.content || "",
  createFormData = (form) => new globalThis.FormData(form),
}) {
  const request = { headers: { Accept: "application/json" }, credentials: "same-origin" }
  if (currentDraft) {
    const form = findDraftForm()
    if (!form) throw new Error("The current draft form is unavailable for export.")

    request.method = "POST"
    request.headers["X-CSRF-Token"] = readCsrfToken()
    request.body = createFormData(form)
    request.body.delete("_method")
  }

  const response = await fetchImpl(url, request)
  const model = await response.json()
  if (!response.ok) throw new Error(model.error || "The PowerPoint export could not be prepared.")

  const blob = await exportPptxModel(model, { libraryUrl })
  downloadBlob(blob, model.filename)
  return model
}
