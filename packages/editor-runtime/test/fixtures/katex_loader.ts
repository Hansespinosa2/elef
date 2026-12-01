export type KatexApi = {
  renderToString: (tex: string, options?: Record<string, unknown>) => string
}

const katex: KatexApi = {
  renderToString: (tex) => `<span class=katex>${tex}</span>`,
}

export function cachedKatex(): KatexApi {
  return katex
}

export async function loadKatex(): Promise<KatexApi> {
  return katex
}
