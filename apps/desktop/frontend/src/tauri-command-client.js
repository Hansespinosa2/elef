export function createTauriCommandClient(invoke) {
  if (typeof invoke !== "function") throw new TypeError("A Tauri invoke function is required.")

  return async function tauriCommand(command, args, options) {
    const result = await invoke(command, args, options)
    if (result && typeof result === "object" && "__elefInvokeError" in result) {
      throw result.__elefInvokeError
    }
    return result
  }
}
