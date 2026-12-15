interface LayoutWarnings {
  overflowing: boolean
  messages: string[]
}

// All thresholds are in logical pixels of Elef's 1280 × 720 slide, independent
// of the size of the preview or the display. They describe the resulting layout,
// since the labels inside a raster chart are unavailable to the browser.
const TOLERANCE = 4
const MIN_MEDIA_WIDTH = 160
const MIN_MEDIA_HEIGHT = 96
const MIN_COPY_SIZE = 15
const MIN_TABLE_SIZE = 16
const MAX_IMAGE_UPSCALE = 1.5

function mediaWarnings(media: HTMLImageElement | HTMLVideoElement, scale: number): string[] {
  const image = media.tagName === "IMG" ? media as HTMLImageElement : null
  const video = media.tagName === "VIDEO" ? media as HTMLVideoElement : null
  const label = image?.alt.trim() || video?.getAttribute("aria-label")?.trim() || (image ? "Image" : "Video")
  if ((image?.complete && !image.naturalWidth) || video?.error) return [`“${label}” could not load.`]
  const sourceWidth = image?.naturalWidth ?? video?.videoWidth ?? 0
  const sourceHeight = image?.naturalHeight ?? video?.videoHeight ?? 0
  if (!sourceWidth || !sourceHeight) return []

  const rect = media.getBoundingClientRect()
  const width = rect.width / scale
  const height = rect.height / scale
  const fit = media.classList.contains("presentation-media-cover") ? Math.max : Math.min
  const magnification = fit(width / sourceWidth, height / sourceHeight)
  const displayedWidth = Math.min(width, sourceWidth * magnification)
  const displayedHeight = Math.min(height, sourceHeight * magnification)
  const messages = []
  if (displayedWidth < MIN_MEDIA_WIDTH || displayedHeight < MIN_MEDIA_HEIGHT) {
    messages.push(`“${label}” may be too small to read comfortably.`)
  }
  if (image && magnification > MAX_IMAGE_UPSCALE) {
    messages.push(`“${label}” may look pixelated at its displayed size.`)
  }
  return messages
}

function elementName(element: Element): string {
  if (element.matches("img, video")) return element.getAttribute("alt") || element.getAttribute("aria-label") || "Media"
  if (element.matches("table")) return "Table"
  if (element.matches("pre")) return "Code block"
  if (element.matches("math")) return "Equation"
  return element.textContent?.trim().replace(/\s+/g, " ").slice(0, 60) || "Text"
}

export function measureSlideLayout(slide: HTMLElement): LayoutWarnings {
  const content = slide.querySelector<HTMLElement>(".slide-content")
  const slideWidth = slide.getBoundingClientRect().width
  const scale = slideWidth / slide.offsetWidth
  if (!content || !Number.isFinite(scale) || scale <= 0) return { overflowing: false, messages: [] }

  const usable = content.getBoundingClientRect()
  const tolerance = TOLERANCE * scale
  let firstOverflow: Element | undefined
  let smallCopy = false
  let smallTable = false
  const messages = new Set<string>()
  for (const element of content.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6, p, li, table, pre, math, img, video")) {
    const rect = element.getBoundingClientRect()
    // A media block can be squeezed to zero height by the flex layout.
    if (element.matches("img, video")) {
      for (const warning of mediaWarnings(element as HTMLImageElement | HTMLVideoElement, scale)) messages.add(warning)
    }
    if (!rect.width || !rect.height) continue
    const column = element.closest(".slide-region")?.getBoundingClientRect()
    if (!firstOverflow && (
      rect.top < usable.top - tolerance || rect.bottom > usable.bottom + tolerance ||
      rect.left < (column?.left ?? usable.left) - tolerance ||
      rect.right > (column?.right ?? usable.right) + tolerance ||
      (element.clientWidth > 0 && element.scrollWidth > element.clientWidth + TOLERANCE)
    )) firstOverflow = element

    if (!smallCopy && element.matches("p, li, math") && element.textContent?.trim()) {
      smallCopy = Number.parseFloat(getComputedStyle(element).fontSize) < MIN_COPY_SIZE
    }
    if (!smallTable && element.matches("table")) {
      const cell = element.querySelector("th, td")
      if (cell) smallTable = Number.parseFloat(getComputedStyle(cell).fontSize) < MIN_TABLE_SIZE
    }
  }

  if (firstOverflow) messages.add(`“${elementName(firstOverflow)}” extends beyond its available space.`)
  if (smallCopy) messages.add("Some slide text may be too small to read comfortably.")
  if (smallTable) messages.add("The table text may be too small to read comfortably.")
  return { overflowing: Boolean(firstOverflow), messages: [...messages] }
}
