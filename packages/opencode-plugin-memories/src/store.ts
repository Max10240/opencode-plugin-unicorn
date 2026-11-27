import type { Context } from "@opencode/plugin/promise/plugin"

export type MemoryEntry = {
  id: string
  seqs: number[]
  note?: string
  tags?: string[]
  expiresAt?: number
  createdAt: number
  updatedAt: number
}

export type MemoryState = { entries: MemoryEntry[] }

export function storageKey(directory: string, sessionID: string): string {
  return `memories:${directory}\u0000${sessionID}`
}

function clean(value: unknown): MemoryState {
  if (typeof value !== "object" || value === null || !Array.isArray((value as MemoryState).entries)) return { entries: [] }
  const now = Date.now()
  const entries = (value as MemoryState).entries.filter((entry) =>
    typeof entry === "object" && entry !== null && Array.isArray(entry.seqs) && entry.seqs.length > 0 &&
    (typeof entry.expiresAt !== "number" || entry.expiresAt > now),
  )
  return { entries }
}

export async function readState(context: Context, directory: string, sessionID: string): Promise<MemoryState> {
  return clean(await context.storage.get(storageKey(directory, sessionID)))
}

export async function writeState(context: Context, directory: string, sessionID: string, state: MemoryState): Promise<void> {
  await context.storage.set(storageKey(directory, sessionID), state as never)
}

export async function removeState(context: Context, directory: string, sessionID: string): Promise<void> {
  await context.storage.remove(storageKey(directory, sessionID))
}
