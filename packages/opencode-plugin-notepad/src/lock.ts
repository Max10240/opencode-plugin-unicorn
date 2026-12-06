const KEY = Symbol.for("max10240.notepad.storage-locks")

function locks(): Map<string, Promise<void>> {
  const registry = globalThis as typeof globalThis & { [KEY]?: Map<string, Promise<void>> }
  return registry[KEY] ??= new Map()
}

/**
 * Plugin storage is shared by every location in one OpenCode process, so each store instance's
 * local queue is not enough: two folders writing the same notes/goals key must serialize here.
 */
export async function withStorageLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const map = locks()
  const previous = map.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const chain = previous.then(() => gate)
  map.set(key, chain)
  await previous
  try {
    return await run()
  } finally {
    release()
    if (map.get(key) === chain) map.delete(key)
  }
}
