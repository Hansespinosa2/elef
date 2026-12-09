export const Vim = {
  handleKey(...args: unknown[]): void {
    globalThis.__vimHandleKeyCalls?.push(args)
  },
}
