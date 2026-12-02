export { presentConflictDialog } from "../../../../../../packages/editor-runtime/src/lib/conflict_dialog.ts"
export const editorFor = () => null
export const applyEditorSource = async (source, {
  id,
  expectedSource,
  getWorkId,
  getSource,
  waitForEditor,
  setFallback,
  materializeEdits = () => {}
}) => {
  const controller = await waitForEditor()
  materializeEdits()
  if (getWorkId() !== id || getSource() !== expectedSource) return false
  if (controller) controller.setExternalValue(source)
  else setFallback(source)
  return true
}
export const waitForEditorController = async editorHost => {
  if (typeof editorHost?.waitForEditorController === "function") return editorHost.waitForEditorController()
  return editorHost?.editorController ?? null
}
