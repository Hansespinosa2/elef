export const attachCanvasScaling = () => () => {}
export const syncPrintPageSizeStyle = (kind) => globalThis.__printPageKinds?.push(kind)
export const clearPrintPageSizeStyle = () => globalThis.__printPageKinds?.push("cleared")
