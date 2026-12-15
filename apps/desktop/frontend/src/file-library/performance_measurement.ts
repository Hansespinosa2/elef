export interface PaintedActionClocks {
  now?: () => number;
  paint?: () => unknown;
}

export async function measurePaintedAction<T>(action: () => T | Promise<T>, {
  now = () => performance.now(),
  paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
}: PaintedActionClocks = {}): Promise<{ milliseconds: number; result: T }> {
  const started = now()
  const result = await action()
  await paint()
  return { milliseconds: now() - started, result }
}
