import { Controller } from "@hotwired/stimulus"
import { downloadBlob, exportPptxModel } from "@elef/client"
import { downloadRailsPptx } from "../host/rails-pptx-export.js"

// Rails host mount for the shared client PPTX export feature. The engine
// (model to PptxGenJS blob) lives in @elef/client features/export; this
// adapter only owns the Rails edges — fetching the JSON model (draft form
// post with CSRF, or published release GET), the download button/status,
// and error reporting. (The retired pptx_export_controller.js is gone;
// see phase 7 plan DO-3.)
export default class extends Controller {
  static targets = ["status"]
  static values = { url: String, libraryUrl: String, currentDraft: Boolean }

  async download(event) {
    event.preventDefault()
    const button = this.element.querySelector("button")
    button.disabled = true

    try {
      this.setStatus("Preparing PowerPoint…")
      await downloadRailsPptx({
        url: this.urlValue,
        currentDraft: this.currentDraftValue,
        libraryUrl: this.libraryUrlValue,
        exportPptxModel,
        downloadBlob,
      })
      this.setStatus("PowerPoint downloaded.")
    } catch (error) {
      console.error("PPTX export failed", error)
      this.setStatus(error.message || "The PowerPoint export failed.")
    } finally {
      button.disabled = false
    }
  }

  setStatus(message) {
    if (this.hasStatusTarget) this.statusTarget.textContent = message
  }
}
