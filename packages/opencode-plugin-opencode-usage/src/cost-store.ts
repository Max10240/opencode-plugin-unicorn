import type { CapturedUsage } from "./capture.js"

export interface SessionCostTotals {
  readonly allowance: number
  readonly listCost: number
  readonly cost: number
  readonly count: number
  readonly firstCapturedAt: number
}

export const ZERO_TOTALS: SessionCostTotals = { allowance: 0, listCost: 0, cost: 0, count: 0, firstCapturedAt: 0 }

export interface CostStorageLike {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
}

const PREFIX = "session-cost:"

function key(sessionID: string) {
  return `${PREFIX}${sessionID}`
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

function decode(value: unknown): SessionCostTotals | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const totals = {
    allowance: finite(record.allowance),
    listCost: finite(record.listCost),
    cost: finite(record.cost),
    count: Math.floor(finite(record.count)),
    firstCapturedAt: Math.floor(finite(record.firstCapturedAt)),
  }
  return totals.count > 0 ? totals : undefined
}

/**
 * Persisted per-session captured totals, keyed by the exact sessionID from the
 * hook event. Storage is the plugin's own scoped store; the in-memory map is
 * only the working set for this server process. Appends are serialized so
 * concurrent requests in one session cannot lose each other's increments.
 */
export class SessionCostStore {
  private readonly totals = new Map<string, SessionCostTotals>()
  private readonly loaded = new Set<string>()
  private readonly loading = new Map<string, Promise<SessionCostTotals>>()
  private chain: Promise<void> = Promise.resolve()

  constructor(private readonly storage: CostStorageLike | undefined) {}

  async totalsFor(sessionID: string): Promise<SessionCostTotals> {
    const hit = this.totals.get(sessionID)
    if (hit) return { ...hit }
    const pending = this.loading.get(sessionID)
    if (pending) return { ...(await pending) }
    if (!this.storage || this.loaded.has(sessionID)) return { ...ZERO_TOTALS }
    const task = (async (): Promise<SessionCostTotals> => {
      try {
        const decoded = decode(await this.storage!.get(key(sessionID)))
        if (decoded) {
          this.totals.set(sessionID, decoded)
          return decoded
        }
      } catch {
        // Storage is best-effort; a miss behaves as no captures yet.
      }
      return { ...ZERO_TOTALS }
    })()
    this.loading.set(sessionID, task)
    try {
      return { ...(await task) }
    } finally {
      this.loaded.add(sessionID)
      if (this.loading.get(sessionID) === task) this.loading.delete(sessionID)
    }
  }

  add(sessionID: string, captured: CapturedUsage, at: number, kind?: string): Promise<void> {
    const run = async () => {
      const current = await this.totalsFor(sessionID)
      const next: SessionCostTotals = {
        allowance: current.allowance + (captured.allowance ?? 0),
        listCost: current.listCost + (captured.listCost ?? 0),
        cost: current.cost + (captured.cost ?? 0),
        // Title/generate calls consume allowance but produce no session step,
        // so they must not shift the newest-messages estimation cutoff.
        count: current.count + (kind === undefined || kind === "primary" || kind === "compaction" ? 1 : 0),
        firstCapturedAt: current.firstCapturedAt > 0 ? current.firstCapturedAt : at,
      }
      this.totals.set(sessionID, next)
      this.loaded.add(sessionID)
      try {
        await this.storage?.set(key(sessionID), next)
      } catch {
        // Keep serving from memory; persistence retries on the next capture.
      }
    }
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => undefined)
    return next
  }

  removeSession(sessionID: string): Promise<void> {
    const run = async () => {
      this.totals.delete(sessionID)
      this.loaded.delete(sessionID)
      this.loading.delete(sessionID)
      try {
        await this.storage?.remove(key(sessionID))
      } catch {
        // Best-effort cleanup mirrors the totalsFor miss behavior.
      }
    }
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => undefined)
    return next
  }
}
