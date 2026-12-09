import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  connect() {
    this.abortController = new AbortController()
    this.toggleButton = document.getElementById("toggle-editor-library-sidebar")
    this.resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => this.placeDrawer()) : null

    const header = document.querySelector("header.app-header")
    const disclosure = document.querySelector(".bug-report-disclosure")
    if (header) this.resizeObserver?.observe(header)
    if (disclosure) this.resizeObserver?.observe(disclosure)

    window.addEventListener("resize", () => this.placeDrawer(), { signal: this.abortController.signal })
    window.addEventListener("scroll", () => this.placeDrawer(), { passive: true, signal: this.abortController.signal })
    window.addEventListener("keydown", (event) => this.keydown(event), { signal: this.abortController.signal })
    this.toggleButton?.addEventListener("click", () => this.toggle(), { signal: this.abortController.signal })
  }

  disconnect() {
    this.resizeObserver?.disconnect()
    this.abortController?.abort()
    this.element.hidden = true
    document.body.classList.remove("has-editor-library-drawer")
    this.toggleButton?.setAttribute("aria-pressed", "false")

    const controllers = (this.element.getAttribute("data-controller") || "").split(/\s+/).filter((name) => name && name !== "client-shell")
    if (controllers.length) this.element.setAttribute("data-controller", controllers.join(" "))
    else this.element.removeAttribute("data-controller")
    this.element.removeAttribute("data-client-shell-initial-url-value")
    this.element.removeAttribute("data-client-shell-base-path-value")
  }

  toggle() {
    this.placeDrawer()
    this.element.hidden = !this.element.hidden
    const isOpen = !this.element.hidden
    this.toggleButton?.setAttribute("aria-pressed", String(isOpen))
    document.body.classList.toggle("has-editor-library-drawer", isOpen)

    if (isOpen && !this.element.hasAttribute("data-client-shell-initial-url-value")) {
      this.element.setAttribute("data-client-shell-initial-url-value", "/")
      this.element.setAttribute("data-client-shell-base-path-value", this.element.dataset.basePath || "")
      const controllers = new Set((this.element.getAttribute("data-controller") || "").split(/\s+/).filter(Boolean))
      controllers.add("client-shell")
      this.element.setAttribute("data-controller", [...controllers].join(" "))
    }
  }

  keydown(event) {
    if (
      !document.querySelector("dialog[open]") &&
      (event.metaKey || event.ctrlKey) &&
      !event.shiftKey &&
      !event.altKey &&
      event.key.toLowerCase() === "b"
    ) {
      event.preventDefault()
      this.toggle()
    }
  }

  placeDrawer() {
    const main = document.querySelector("main.app-shell")
    const header = document.querySelector("header.app-header")
    const top = Math.max(main?.getBoundingClientRect().top || 0, header?.getBoundingClientRect().bottom || 0)
    this.element.style.top = `${top}px`
    this.element.style.height = `calc(100dvh - ${top}px)`
  }
}
