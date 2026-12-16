// A native textarea rebuilds its entire text node when assigned a value.
// During a burst, expose the current snapshot synchronously to form observers
// and materialize it once when native editing resumes or typing stops.
export function deferPaperInput(field: HTMLTextAreaElement, read: () => string, selection: () => [number, number]) {
  const keys = ["value", "selectionStart", "selectionEnd", "textLength", "setSelectionRange", "setRangeText", "select"] as const
  if (keys.some(key => Object.hasOwn(field, key))) return null
  let pending = true
  const flush = () => {
    if (!pending) return
    pending = false
    clearTimeout(timer)
    field.removeEventListener("focus", flush)
    for (const key of keys) Reflect.deleteProperty(field, key)
    field.value = read()
    field.setSelectionRange(...selection())
  }
  for (const key of ["value", "selectionStart", "selectionEnd", "textLength"] as const) {
    Object.defineProperty(field, key, {
      configurable: true,
      get() {
        if (key === "value") return read()
        if (key === "textLength") return read().length
        return selection()[key === "selectionStart" ? 0 : 1]
      },
      set(value) {
        flush()
        Reflect.set(field, key, value)
      }
    })
  }
  for (const key of ["setSelectionRange", "setRangeText", "select"] as const) {
    Object.defineProperty(field, key, { configurable: true, value(...args: unknown[]) {
      flush()
      return Reflect.apply(field[key], field, args)
    } })
  }
  field.addEventListener("focus", flush)
  let timer = setTimeout(flush, 250)
  return { flush, postpone() {
    if (!pending) return false
    clearTimeout(timer)
    timer = setTimeout(flush, 250)
    return true
  } }
}
