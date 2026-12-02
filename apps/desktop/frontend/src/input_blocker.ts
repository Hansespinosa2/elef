export interface InertTarget {
  inert: boolean
}

export function createInertBlocker(target: InertTarget): () => () => void {
  let blockDepth = 0
  let wasInitiallyInert = false

  return () => {
    if (blockDepth === 0) wasInitiallyInert = target.inert
    blockDepth += 1
    target.inert = true
    let released = false
    return () => {
      if (released) return
      released = true
      blockDepth -= 1
      target.inert = blockDepth > 0 || wasInitiallyInert
    }
  }
}
