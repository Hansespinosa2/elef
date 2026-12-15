export function mountPresentationEditor(form: Element, options: unknown) {
  const editor = { form, options, destroyed: 0, destroy() { editor.destroyed += 1 } }
  const mounted = { editor, destroyed: 0, destroy() { mounted.destroyed += 1; editor.destroy() } }
  ;(globalThis as any).__presentationMounts.push({ form, options, mounted })
  return mounted
}
