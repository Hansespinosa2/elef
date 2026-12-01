const TRANSPARENT_BACKGROUNDS = new Set(["transparent", "rgba(0, 0, 0, 0)"])
const DARK_LUMINANCE_THRESHOLD = 0.5

export interface SurfaceThemeOptions {
  fallbackBackground?: string
  explicitThemeClasses?: boolean
  backgroundImageUsesForeground?: boolean
  unknownBackgroundIsDark?: boolean
}

export function isElementNode(node: unknown): node is HTMLElement {
  return Boolean(node && typeof node === "object" && (node as { nodeType?: number }).nodeType === 1)
}

export function rgbLuminance(rgbString: string): number | null {
  const channels = (rgbString.match(/[\d.]+/g) || []).slice(0, 3).map(Number)
  if (channels.length !== 3 || channels.some((channel) => Number.isNaN(channel))) return null
  const [red = 0, green = 0, blue = 0] = channels.map((channel) => channel / 255)
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

export function opaqueBackground(
  element: Element | Document | null | undefined,
  fallbackBackground = "rgb(252, 250, 245)"
): string {
  if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") return fallbackBackground
  let node: Element | null = isElementNode(element) && element.isConnected ? element : null
  while (node && node.nodeType === 1) {
    const { backgroundColor } = window.getComputedStyle(node)
    if (backgroundColor && !isTransparentBackground(backgroundColor)) return backgroundColor
    node = node.parentElement
  }
  if (typeof document !== "undefined" && document.body) {
    return window.getComputedStyle(document.body).backgroundColor || fallbackBackground
  }
  return fallbackBackground
}

export function surfaceIsDark(
  element: Element | Document | null | undefined,
  {
    fallbackBackground = "rgb(252, 250, 245)",
    explicitThemeClasses = false,
    backgroundImageUsesForeground = false,
    unknownBackgroundIsDark = false
  }: SurfaceThemeOptions = {}
): boolean {
  if (explicitThemeClasses && isElementNode(element) && typeof element.closest === "function") {
    const explicitTheme = element.closest(
      ".work-theme-dark, .document-theme-dark, .slides-theme-dark, .work-theme-light, .document-theme-light, .slides-theme-light"
    )
    if (explicitTheme) {
      return (
        explicitTheme.classList.contains("work-theme-dark") ||
        explicitTheme.classList.contains("document-theme-dark") ||
        explicitTheme.classList.contains("slides-theme-dark")
      )
    }
  }

  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    let node: Element | null = isElementNode(element) && element.isConnected ? element : null
    const body = typeof document === "undefined" ? null : document.body
    while (node && node !== body) {
      const style = window.getComputedStyle(node)
      if (style.backgroundColor && !isTransparentBackground(style.backgroundColor)) {
        const luminance = rgbLuminance(style.backgroundColor)
        if (luminance !== null) return luminance < DARK_LUMINANCE_THRESHOLD
        if (!backgroundImageUsesForeground) return unknownBackgroundIsDark
      }
      if (backgroundImageUsesForeground && style.backgroundImage && style.backgroundImage !== "none") {
        const textLuminance = rgbLuminance(style.color || "")
        if (textLuminance !== null) return textLuminance > DARK_LUMINANCE_THRESHOLD
      }
      node = node.parentElement
    }
  }

  const luminance = rgbLuminance(opaqueBackground(element, fallbackBackground))
  return luminance === null ? unknownBackgroundIsDark : luminance < DARK_LUMINANCE_THRESHOLD
}

function isTransparentBackground(backgroundColor: string): boolean {
  return TRANSPARENT_BACKGROUNDS.has(backgroundColor) || backgroundColor.endsWith(", 0)")
}
