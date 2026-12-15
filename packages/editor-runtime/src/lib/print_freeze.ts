export interface PrintFreezeOptions {
  armInteractionRecovery?: boolean
}

type PrintEventTarget = Pick<Window, "addEventListener" | "removeEventListener">

const INTERACTION_EVENTS = ["pointerdown", "keydown", "input", "focusin"] as const

/** Owns the browser listeners that release a host controller's print freeze. */
export class PrintFreezeListeners {
  private afterPrintCleanup: (() => void) | null = null
  private interactionCleanup: (() => void) | null = null

  constructor(
    private readonly unfreeze: () => void,
    private readonly isActive: () => boolean,
    private readonly isFrozen: () => boolean,
    private readonly eventTarget: () => PrintEventTarget | null = () =>
      typeof window === "undefined" ? null : window
  ) {}

  arm(options: PrintFreezeOptions = {}): void {
    this.dispose()
    if (!this.isActive()) return
    const target = this.eventTarget()
    if (!target) return

    const unfreeze = () => this.unfreeze()
    target.addEventListener("afterprint", unfreeze, { once: true })
    this.afterPrintCleanup = () => target.removeEventListener("afterprint", unfreeze)
    if (options.armInteractionRecovery !== false) this.installInteractionRecovery(target)
  }

  armInteractionRecovery(): void {
    const target = this.eventTarget()
    if (!target) return
    this.installInteractionRecovery(target)
  }

  dispose(): void {
    this.interactionCleanup?.()
    this.interactionCleanup = null
    this.afterPrintCleanup?.()
    this.afterPrintCleanup = null
  }

  private installInteractionRecovery(target: PrintEventTarget): void {
    if (!this.isActive() || !this.isFrozen()) return
    this.interactionCleanup?.()
    const unfreeze = () => this.unfreeze()
    INTERACTION_EVENTS.forEach((eventName) => {
      target.addEventListener(eventName, unfreeze, { capture: true, once: true, passive: true })
    })
    this.interactionCleanup = () => {
      INTERACTION_EVENTS.forEach((eventName) => {
        target.removeEventListener(eventName, unfreeze, { capture: true })
      })
    }
  }
}
