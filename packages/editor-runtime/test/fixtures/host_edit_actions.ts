export function mountHostEditActions(form: Element, getEditor: () => unknown, host: unknown) {
  const mount = { form, getEditor, host, disposed: 0, dispose() { mount.disposed += 1 } }
  ;(globalThis as any).__editActionsMounts.push(mount)
  return mount
}
