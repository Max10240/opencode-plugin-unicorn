import type { Context } from "@opencode/plugin/promise/plugin"

/** One memory is exactly one user turn. `seqs` is kept as a one-element array for stored-state compatibility. */
export type MemoryEntry = {
  id: string
  seqs: number[]
  createdAt: number
  updatedAt: number
}

export type MemoryState = { entries: MemoryEntry[] }

export function storageKey(directory: string, sessionID: string): string {
  return `memories:${directory}\u0000${sessionID}`
}

/** Splits old multi-turn entries into one memory per turn, so a memory always means one user turn. */
function clean(value: unknown): { state: MemoryState; changed: boolean } {
  if (typeof value !== "object" || value === null || !Array.isArray((value as MemoryState).entries)) {
    return { state: { entries: [] }, changed: false }
  }
  const now = Date.now()
  const entries: MemoryEntry[] = []
  let changed = false
  for (const entry of (value as MemoryState).entries) {
    if (typeof entry !== "object" || entry === null || typeof entry.id !== "string" || !entry.id || !Array.isArray(entry.seqs)) {
      changed = true
      continue
    }
    const seqs = [...new Set(entry.seqs.filter((seq) => Number.isSafeInteger(seq) && seq > 0))]
    if (seqs.length !== entry.seqs.length) changed = true
    if (Object.keys(entry).some((key) => !["id", "seqs", "createdAt", "updatedAt"].includes(key))) changed = true
    for (const [index, seq] of seqs.entries()) {
      if (seqs.length > 1) changed = true
      entries.push({
        id: index === 0 ? entry.id : crypto.randomUUID(),
        seqs: [seq],
        createdAt: typeof entry.createdAt === "number" ? entry.createdAt : now,
        updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : now,
      })
    }
  }
  return { state: { entries }, changed }
}

export async function readState(context: Context, directory: string, sessionID: string): Promise<MemoryState> {
  const key = storageKey(directory, sessionID)
  const { state, changed } = clean(await context.storage.get(key))
  if (changed) await context.storage.set(key, state as never)
  return state
}

export async function writeState(context: Context, directory: string, sessionID: string, state: MemoryState): Promise<void> {
  await context.storage.set(storageKey(directory, sessionID), state as never)
}

export async function removeState(context: Context, directory: string, sessionID: string): Promise<void> {
  await context.storage.remove(storageKey(directory, sessionID))
}
