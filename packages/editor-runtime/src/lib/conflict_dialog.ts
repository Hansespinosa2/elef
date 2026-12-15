export interface ConflictDialogOptions {
  message?: string;
  localSource?: string;
  diskSource?: string;
  diskSourceAvailable?: boolean;
  diskSourceFile?: string;
  mergeSource?: string | null;
}

export function presentConflictDialog(dialog: HTMLDialogElement | null, {
  message = "",
  localSource = "",
  diskSource = "",
  diskSourceAvailable = true,
  diskSourceFile = "",
  mergeSource = localSource
}: ConflictDialogOptions = {}) {
  if (!dialog) return false

  const text = (selector: string, value: unknown) => {
    const element = dialog.querySelector(selector)
    if (element) element.textContent = value == null ? "" : String(value)
  }

  text("#conflict-message", message)
  text("#conflict-local", localSource)
  text(
    "#conflict-disk",
    diskSourceAvailable
      ? diskSource
      : "Current source exceeds Elef’s 256 MiB read limit. Its contents are unavailable; keeping your edits will replace it."
  )
  text("#conflict-source-name", diskSourceFile)

  for (const selector of [
    '[data-conflict-resolution="disk"]',
    '[data-conflict-resolution="merge"]',
    ".merge-label",
    "#conflict-merge"
  ]) {
    const element = dialog.querySelector(selector) as HTMLElement | null
    if (element) element.hidden = !diskSourceAvailable
  }

  const merge = dialog.querySelector("#conflict-merge") as HTMLInputElement | null
  if (merge) merge.value = mergeSource == null ? "" : String(mergeSource)
  if (!dialog.open) dialog.showModal()
  return true
}
