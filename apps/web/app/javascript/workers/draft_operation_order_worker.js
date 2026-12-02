const generation = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
const sequenceByKey = new Map()

self.addEventListener("connect", event => {
  const port = event.ports[0]
  if (!port) return

  port.addEventListener("message", messageEvent => {
    const request = messageEvent.data
    if (typeof request?.id !== "number" || typeof request.key !== "string" || request.key.length === 0) return
    const sequence = (sequenceByKey.get(request.key) || 0) + 1
    sequenceByKey.set(request.key, sequence)
    port.postMessage({
      id: request.id,
      order: { generation, sequence }
    })
  })
  port.start()
})
