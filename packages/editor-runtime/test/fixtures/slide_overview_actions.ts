export function bindEditorAction(...args: unknown[]) {
  ;((globalThis as any).__overviewBinds ??= []).push(args)
  return () => {}
}
