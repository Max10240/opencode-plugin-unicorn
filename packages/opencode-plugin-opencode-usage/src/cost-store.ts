import type { CapturedUsage } from "./capture.js"
import type { BilledTokens, PriceTier } from "./session-cost.js"

export const COST_STORE_VERSION = 4 as const

export interface ModelRef {
  readonly providerID: string
  readonly id: string
}

export interface StepDetail {
  readonly v: 4
  readonly source: "live" | "history"
  readonly stepID: string
  readonly state: "pending" | "settled"
  readonly model: ModelRef
  readonly tokens: BilledTokens
  readonly at: number
  readonly seq?: number
  readonly target?: ModelRef
  readonly amount?: number
  readonly price?: PriceTier
  readonly pricedAt?: number
  readonly rebuild?: boolean
  /** Unknown/unconfirmed subscription candidate (e.g. OpenAI before final live model zeroing is visible). */
  readonly confirmed?: boolean
}

export interface RebuildState {
  /** Correctly settled history amount for the migration generation. */
  readonly base: number
  /** Migration-pending historical rows still awaiting prices. */
  readonly pending: number
  readonly estSeq: number
  readonly estClosed: boolean
  /** Old derived estimate kept visible until its replacement is complete. */
  readonly legacy: number
}

export interface SessionCostTotals {
  readonly version: typeof COST_STORE_VERSION
  /** Go plan quota consumed, summed only from server-reported allowance. */
  readonly allowance: number
  readonly allowanceCount: number
  /** Server-reported list price only for Go captures that lacked allowance; never mixed into allowance. */
  readonly listCost: number
  readonly listCostCount: number
  /** Raw top-level gateway cost retained for diagnostics, not used as quota. */
  readonly cost: number
  /** Relevant gateway captures observed. */
  readonly count: number
  /** Subscription-covered model cost at live host catalog prices, computed from official final step usage tokens. */
  readonly liveCost: number
  readonly liveCount: number
  /** Observation time of the first live subscription step; historical backfill is strictly before this boundary. */
  readonly liveSince: number
  readonly firstCapturedAt: number
  /** Catalog-price backfill for historical subscription rows without raw details. */
  readonly estimated: number
  /** Highest terminal history seq folded into the historical backfill. */
  readonly estSeq: number
  /** Once a live subscription boundary is persisted no future rows need historical backfill. */
  readonly estClosed: boolean
  /** Persisted steps whose reliable price/mapping is still pending. */
  readonly pendingCount: number
  /** Number of immutable history detail chunks, and fill of the last chunk. */
  readonly historyChunks: number
  readonly historyChunkFill: number
  /** Old schema derived values that still need a lazy rebuild from official rows. */
  readonly migration?: "required"
  readonly rebuild?: RebuildState
  /** v2 inline live IDs are only read during migration and never rewritten. */
  readonly legacyLiveSteps?: readonly string[]
}

export const ZERO_TOTALS: SessionCostTotals = {
  version: COST_STORE_VERSION,
  allowance: 0,
  allowanceCount: 0,
  listCost: 0,
  listCostCount: 0,
  cost: 0,
  count: 0,
  liveCost: 0,
  liveCount: 0,
  liveSince: 0,
  firstCapturedAt: 0,
  estimated: 0,
  estSeq: 0,
  estClosed: false,
  pendingCount: 0,
  historyChunks: 0,
  historyChunkFill: 0,
}

export interface CostStorageLike {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
  scan?(options: { prefix: string; after?: string; limit?: number }): Promise<{ entries: ReadonlyArray<{ key: string; value: unknown }>; next?: string }>
}

export interface PendingRecord {
  readonly key: string
  readonly detail: StepDetail
}

/** Persisted raw Go capture held until its official primary step terminal event arrives. */
export interface RawPendingCapture {
  readonly key: string
  readonly sessionID: string
  readonly stepID?: string
  readonly responseId?: string
  readonly kind: string
  readonly agent?: string
  readonly model: ModelRef
  readonly captured: CapturedUsage
  readonly at: number
}

interface HistoryDetailInput {
  readonly stepID: string
  readonly seq?: number
  readonly model: ModelRef
  readonly tokens: BilledTokens
  readonly at: number
  readonly target?: ModelRef
  readonly amount: number
  readonly price: PriceTier
  readonly pricedAt: number
  readonly rebuild?: boolean
}

interface HistoryPendingInput {
  readonly stepID: string
  readonly seq?: number
  readonly model: ModelRef
  readonly tokens: BilledTokens
  readonly at: number
  readonly rebuild?: boolean
  readonly confirmed?: boolean
}

export interface HistoryFoldInput {
  readonly estimated: number
  readonly estimatedDelta: number
  readonly estSeq: number
  readonly estClosed: boolean
  readonly details: readonly HistoryDetailInput[]
  readonly pending: readonly HistoryPendingInput[]
}

export interface MigrationPlan {
  readonly estimated: number
  readonly estSeq: number
  readonly estClosed: boolean
  readonly details: readonly HistoryDetailInput[]
  readonly pending: readonly HistoryPendingInput[]
  readonly liveAdds: readonly {
    readonly stepID: string
    readonly model: ModelRef
    readonly tokens: BilledTokens
    readonly at: number
    readonly target?: ModelRef
    readonly amount: number
    readonly price: PriceTier
    readonly pricedAt: number
  }[]
  readonly pendingLive: readonly {
    readonly stepID: string
    readonly model: ModelRef
    readonly tokens: BilledTokens
    readonly at: number
    readonly confirmed?: boolean
  }[]
  readonly legacyMarkers?: readonly string[]
}

export interface SettlePendingInput {
  readonly amount: number
  readonly price: PriceTier
  readonly pricedAt: number
  readonly target?: ModelRef
  readonly rebuild?: boolean
  readonly confirmed?: boolean
}

const PREFIX = "session-cost:"
const STEP_PREFIX = "session-step:"
const PENDING_PREFIX = "session-pending:"
const HISTORY_PREFIX = "session-history:"
const PENDING_INDEX_KEY = "session-pending-index"
const RAW_PREFIX = "session-raw:"
const RAW_INDEX_KEY = "session-raw-index"
const HISTORY_CHUNK_SIZE = 200

function key(sessionID: string) {
  return `${PREFIX}${sessionID}`
}

/** One small marker/detail entry per live step; retains old marker compatibility. */
function stepKey(sessionID: string, stepID: string) {
  return `${STEP_PREFIX}${sessionID}:${stepID}`
}

function pendingKey(sessionID: string, source: "live" | "history", stepID: string) {
  return `${PENDING_PREFIX}${sessionID}:${source}:${stepID}`
}

function historyKey(sessionID: string, chunk: number) {
  return `${HISTORY_PREFIX}${sessionID}:${chunk}`
}

function rawKey(sessionID: string) {
  return `${RAW_PREFIX}${sessionID}`
}

function parseStored(value: unknown): unknown {
  if (typeof value !== "string") return value
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

function decodeRawCapture(value: unknown): RawPendingCapture | undefined {
  const record = parseStored(value)
  if (!isRecord(record)) return undefined
  if (typeof record.key !== "string" || typeof record.sessionID !== "string" || typeof record.kind !== "string") return undefined
  if (!isRecord(record.model) || typeof record.model.providerID !== "string" || typeof record.model.id !== "string") return undefined
  if (!isRecord(record.captured)) return undefined
  const c = record.captured
  const tokens = isRecord(c.tokens)
    ? {
        input: amount(c.tokens.input),
        output: amount(c.tokens.output),
        cacheRead: amount(c.tokens.cacheRead),
        cacheWrite: amount(c.tokens.cacheWrite),
      }
    : undefined
  const responseId =
    typeof c.responseId === "string" && c.responseId.length > 0 && c.responseId.length <= 512 ? c.responseId : undefined
  const captured: CapturedUsage = {
    ...(typeof c.cost === "number" ? { cost: amount(c.cost) } : {}),
    ...(typeof c.listCost === "number" ? { listCost: amount(c.listCost) } : {}),
    ...(typeof c.allowance === "number" ? { allowance: amount(c.allowance) } : {}),
    ...(typeof c.billingSource === "string" ? { billingSource: c.billingSource } : {}),
    ...(tokens ? { tokens } : {}),
    ...(responseId ? { responseId } : {}),
  }
  if (Object.keys(captured).length === 0) return undefined
  return {
    key: record.key,
    sessionID: record.sessionID,
    ...(typeof record.stepID === "string" ? { stepID: record.stepID } : {}),
    ...(typeof record.responseId === "string" && record.responseId.length > 0 ? { responseId: record.responseId } : {}),
    kind: record.kind,
    ...(typeof record.agent === "string" ? { agent: record.agent } : {}),
    model: { providerID: record.model.providerID, id: record.model.id },
    captured,
    at: amount(record.at),
  }
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

function amount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseDetail(value: unknown): StepDetail | undefined {
  let record: unknown = value
  if (typeof record === "string") {
    try {
      record = JSON.parse(record)
    } catch {
      return undefined
    }
  }
  if (!isRecord(record)) return undefined
  if (record.v !== 4) return undefined
  if (record.source !== "live" && record.source !== "history") return undefined
  if (record.state !== "pending" && record.state !== "settled") return undefined
  if (typeof record.stepID !== "string") return undefined
  if (!isRecord(record.model) || typeof record.model.providerID !== "string" || typeof record.model.id !== "string") return undefined
  if (!isRecord(record.tokens)) return undefined
  const tokens: BilledTokens = {
    input: amount(record.tokens.input),
    output: amount(record.tokens.output),
    cacheRead: amount(record.tokens.cacheRead),
    cacheWrite: amount(record.tokens.cacheWrite),
  }
  const target = isRecord(record.target) && typeof record.target.providerID === "string" && typeof record.target.id === "string"
    ? { providerID: record.target.providerID, id: record.target.id }
    : undefined
  const price = isRecord(record.price)
    ? {
        input: amount(record.price.input),
        output: amount(record.price.output),
        cacheRead: amount(record.price.cacheRead),
        cacheWrite: amount(record.price.cacheWrite),
        ...(typeof record.price.tierSize === "number" && Number.isFinite(record.price.tierSize) ? { tierSize: record.price.tierSize } : {}),
      }
    : undefined
  return {
    v: 4,
    source: record.source,
    stepID: record.stepID,
    state: record.state,
    model: { providerID: record.model.providerID, id: record.model.id },
    tokens,
    at: amount(record.at),
    ...(typeof record.seq === "number" && Number.isFinite(record.seq) ? { seq: record.seq } : {}),
    ...(target ? { target } : {}),
    ...(typeof record.amount === "number" && Number.isFinite(record.amount) ? { amount: amount(record.amount) } : {}),
    ...(price ? { price } : {}),
    ...(typeof record.pricedAt === "number" && Number.isFinite(record.pricedAt) ? { pricedAt: amount(record.pricedAt) } : {}),
    ...(record.rebuild === true ? { rebuild: true } : {}),
    ...(record.confirmed === false ? { confirmed: false } : {}),
  }
}

function decodeRebuild(value: unknown): RebuildState | undefined {
  if (!isRecord(value)) return undefined
  return {
    base: amount(value.base),
    pending: Math.floor(amount(value.pending)),
    estSeq: Math.floor(amount(value.estSeq)),
    estClosed: value.estClosed === true,
    legacy: amount(value.legacy),
  }
}

function decode(value: unknown): SessionCostTotals | undefined {
  if (!isRecord(value)) return undefined
  const allowance = amount(value.allowance)
  const rawList = amount(value.listCost)
  const cost = amount(value.cost)
  const count = Math.floor(amount(value.count))
  const firstCapturedAt = Math.floor(amount(value.firstCapturedAt))
  const version = typeof value.version === "number" ? value.version : 0

  if (version > 0 && version < 4) {
    const v1 = version < 2
    const estimated = amount(value.estimated)
    const estSeq = Math.floor(amount(value.estSeq))
    const estClosed = value.estClosed === true
    const liveCost = v1 ? 0 : amount(value.liveCost)
    const liveCount = v1 ? 0 : Math.floor(amount(value.liveCount))
    const liveSince = v1 ? 0 : Math.floor(amount(value.liveSince))
    const legacyLiveSteps = !v1 && Array.isArray(value.liveSteps)
      ? value.liveSteps.filter((item): item is string => typeof item === "string")
      : undefined
    if (
      count === 0 &&
      allowance === 0 &&
      rawList === 0 &&
      cost === 0 &&
      estimated === 0 &&
      estSeq === 0 &&
      liveCount === 0 &&
      firstCapturedAt === 0
    ) {
      return undefined
    }
    return {
      version: COST_STORE_VERSION,
      allowance,
      allowanceCount: v1 ? (allowance > 0 ? count : 0) : Math.floor(amount(value.allowanceCount)),
      listCost: v1 && allowance > 0 ? 0 : rawList,
      listCostCount: v1
        ? allowance > 0
          ? 0
          : rawList > 0
            ? count
            : 0
        : Math.floor(amount(value.listCostCount)),
      cost,
      count,
      liveCost,
      liveCount,
      liveSince,
      firstCapturedAt,
      estimated,
      estSeq,
      estClosed,
      pendingCount: 0,
      historyChunks: 0,
      historyChunkFill: 0,
      migration: "required",
      ...(legacyLiveSteps && legacyLiveSteps.length > 0 ? { legacyLiveSteps } : {}),
    }
  }

  if (version < 2) {
    // Version 1 predated explicit schema versions and stored a single additive set of fields.
    const estimated = amount(value.estimated)
    const estSeq = Math.floor(amount(value.estSeq))
    if (count === 0 && allowance === 0 && rawList === 0 && cost === 0 && estimated === 0 && estSeq === 0 && firstCapturedAt === 0) {
      return undefined
    }
    return {
      version: COST_STORE_VERSION,
      allowance,
      allowanceCount: allowance > 0 ? count : 0,
      listCost: allowance > 0 ? 0 : rawList,
      listCostCount: allowance > 0 ? 0 : rawList > 0 ? count : 0,
      cost,
      count,
      liveCost: 0,
      liveCount: 0,
      liveSince: 0,
      firstCapturedAt,
      estimated,
      estSeq,
      estClosed: false,
      pendingCount: 0,
      historyChunks: 0,
      historyChunkFill: 0,
      migration: "required",
    }
  }

  const rebuild = decodeRebuild(value.rebuild)
  const totals: SessionCostTotals = {
    version: COST_STORE_VERSION,
    allowance,
    allowanceCount: Math.floor(amount(value.allowanceCount)),
    listCost: rawList,
    listCostCount: Math.floor(amount(value.listCostCount)),
    cost,
    count,
    liveCost: amount(value.liveCost),
    liveCount: Math.floor(amount(value.liveCount)),
    liveSince: Math.floor(amount(value.liveSince)),
    firstCapturedAt,
    estimated: amount(value.estimated),
    estSeq: Math.floor(amount(value.estSeq)),
    estClosed: value.estClosed === true,
    pendingCount: Math.floor(amount(value.pendingCount)),
    historyChunks: Math.floor(amount(value.historyChunks)),
    historyChunkFill: Math.floor(amount(value.historyChunkFill)),
    ...(value.migration === "required" ? { migration: "required" as const } : {}),
    ...(rebuild ? { rebuild } : {}),
    ...(Array.isArray(value.legacyLiveSteps)
      ? { legacyLiveSteps: value.legacyLiveSteps.filter((item): item is string => typeof item === "string") }
      : {}),
  }
  return totals.count > 0 ||
    totals.liveCount > 0 ||
    totals.estimated > 0 ||
    totals.estSeq > 0 ||
    totals.estClosed ||
    totals.pendingCount > 0 ||
    totals.historyChunks > 0 ||
    totals.migration === "required" ||
    totals.rebuild !== undefined
    ? totals
    : undefined
}

/** Whether the raw gateway billing source represents Go plan quota (or legacy untagged Go). */
function isGoCapture(captured: CapturedUsage): boolean {
  if (captured.allowance === undefined && captured.listCost === undefined) return false
  if (captured.billingSource === undefined) return true
  const source = captured.billingSource.toLowerCase()
  return source === "go" || source === "go-plus"
}

/**
 * Persisted per-session totals in the plugin's own scoped KV store. Writes are
 * serialized; reads from memory are the working set for this server process.
 * Unchanged totals are never rewritten.
 */
export class SessionCostStore {
  private readonly totals = new Map<string, SessionCostTotals>()
  private readonly loaded = new Set<string>()
  private readonly loading = new Map<string, Promise<SessionCostTotals>>()
  private readonly epochs = new Map<string, number>()
  private readonly removed = new Set<string>()
  private readonly seenSteps = new Map<string, Set<string>>()
  private pendingIndex: Set<string> | undefined
  private rawSessionIndex: Set<string> | undefined
  private chain: Promise<unknown> = Promise.resolve()

  constructor(private readonly storage: CostStorageLike | undefined) {}

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => undefined)
    return next
  }

  private rememberStep(sessionID: string, stepID: string) {
    const seen = this.seenSteps.get(sessionID) ?? new Set<string>()
    seen.add(stepID)
    this.seenSteps.set(sessionID, seen)
  }

  private async loadPendingIndex(): Promise<Set<string>> {
    if (this.pendingIndex) return this.pendingIndex
    let values: string[] = []
    try {
      const raw = await this.storage?.get(PENDING_INDEX_KEY)
      const parsed = typeof raw === "string" ? JSON.parse(raw) : raw
      if (Array.isArray(parsed)) values = parsed.filter((item): item is string => typeof item === "string")
    } catch {
      values = []
    }
    this.pendingIndex = new Set(values)
    return this.pendingIndex
  }

  private async setPendingPresence(sessionID: string, present: boolean): Promise<void> {
    if (!this.storage) return
    const index = await this.loadPendingIndex()
    const changed = present ? !index.has(sessionID) : index.has(sessionID)
    if (!changed) return
    if (present) index.add(sessionID)
    else index.delete(sessionID)
    try {
      await this.storage.set(PENDING_INDEX_KEY, [...index])
    } catch {
      // Best-effort recovery index; pending step keys remain authoritative.
    }
  }

  private async loadRawSessionIndex(): Promise<Set<string>> {
    if (this.rawSessionIndex) return this.rawSessionIndex
    let values: string[] = []
    try {
      const parsed = parseStored(await this.storage?.get(RAW_INDEX_KEY))
      if (Array.isArray(parsed)) values = parsed.filter((item): item is string => typeof item === "string")
    } catch {
      values = []
    }
    this.rawSessionIndex = new Set(values)
    return this.rawSessionIndex
  }

  private async setRawSessionPresence(sessionID: string, present: boolean): Promise<void> {
    if (!this.storage) return
    const index = await this.loadRawSessionIndex()
    const changed = present ? !index.has(sessionID) : index.has(sessionID)
    if (!changed) return
    if (present) index.add(sessionID)
    else index.delete(sessionID)
    try {
      if (index.size > 0) await this.storage.set(RAW_INDEX_KEY, [...index])
      else await this.storage.remove(RAW_INDEX_KEY)
    } catch {
      // Best-effort recovery index; pending raw entries remain authoritative.
    }
  }

  async rawPendingSessions(): Promise<string[]> {
    return [...(await this.loadRawSessionIndex())]
  }

  async rawPending(sessionID: string): Promise<RawPendingCapture[]> {
    try {
      const stored = parseStored(await this.storage?.get(rawKey(sessionID)))
      if (stored === undefined) return []
      const entries = isRecord(stored) && isRecord(stored.entries) ? Object.values(stored.entries) : Array.isArray(stored) ? stored : []
      return entries.flatMap((entry) => {
        const decoded = decodeRawCapture(entry)
        return decoded && decoded.sessionID === sessionID ? [decoded] : []
      })
    } catch {
      return []
    }
  }

  writeRawPending(sessionID: string, entries: readonly RawPendingCapture[]): Promise<void> {
    return this.enqueue(async () => {
      if (!this.storage) return
      try {
        if (entries.length === 0) {
          await this.storage.remove(rawKey(sessionID))
          await this.setRawSessionPresence(sessionID, false)
          return
        }
        const map = Object.fromEntries(entries.map((entry) => [entry.key, entry]))
        await this.storage.set(rawKey(sessionID), { v: 1, entries: map })
        await this.setRawSessionPresence(sessionID, true)
      } catch {
        // Keep serving from memory; a later capture retries persistence.
      }
    })
  }

  private async clearPendingPresenceIfLoaded(sessionID: string): Promise<void> {
    if (!this.storage || !this.pendingIndex?.has(sessionID)) return
    this.pendingIndex.delete(sessionID)
    try {
      await this.storage.set(PENDING_INDEX_KEY, [...this.pendingIndex])
    } catch {
      // Best-effort recovery index.
    }
  }

  async totalsFor(sessionID: string): Promise<SessionCostTotals> {
    const hit = this.totals.get(sessionID)
    if (hit) return { ...hit }
    const pending = this.loading.get(sessionID)
    if (pending) return { ...(await pending) }
    if (!this.storage || this.loaded.has(sessionID)) return { ...ZERO_TOTALS }
    const epoch = this.epochs.get(sessionID) ?? 0
    let succeeded = false
    const task = (async (): Promise<SessionCostTotals> => {
      let decoded: SessionCostTotals | undefined
      try {
        decoded = decode(await this.storage!.get(key(sessionID)))
        succeeded = true
      } catch {
        // Storage is best-effort; a failed load is retried on the next read.
        return { ...ZERO_TOTALS }
      }
      if ((this.epochs.get(sessionID) ?? 0) !== epoch) return { ...ZERO_TOTALS }
      if (decoded) this.totals.set(sessionID, decoded)
      return decoded ?? { ...ZERO_TOTALS }
    })()
    this.loading.set(sessionID, task)
    try {
      const result = await task
      if (succeeded && (this.epochs.get(sessionID) ?? 0) === epoch) this.loaded.add(sessionID)
      return { ...result }
    } finally {
      if (this.loading.get(sessionID) === task) this.loading.delete(sessionID)
    }
  }

  private async commit(sessionID: string, next: SessionCostTotals): Promise<void> {
    this.totals.set(sessionID, next)
    this.loaded.add(sessionID)
    try {
      await this.storage?.set(key(sessionID), next)
    } catch {
      // Keep serving from memory; a later capture retries persistence.
    }
  }

  /** Adds a Go gateway capture. Allowance is quota; list price is fallback only when allowance is absent. */
  add(sessionID: string, captured: CapturedUsage, at: number): Promise<boolean> {
    if (this.removed.has(sessionID) || !isGoCapture(captured)) return Promise.resolve(false)
    return this.enqueue(async () => {
      if (this.removed.has(sessionID)) return false
      const current = await this.totalsFor(sessionID)
      const hasAllowance = captured.allowance !== undefined
      const next: SessionCostTotals = {
        ...current,
        allowance: current.allowance + (hasAllowance ? amount(captured.allowance) : 0),
        allowanceCount: current.allowanceCount + (hasAllowance ? 1 : 0),
        listCost: current.listCost + (hasAllowance ? 0 : amount(captured.listCost)),
        listCostCount: current.listCostCount + (hasAllowance ? 0 : 1),
        cost: current.cost + amount(captured.cost),
        count: current.count + 1,
        firstCapturedAt: current.firstCapturedAt > 0 ? current.firstCapturedAt : at,
      }
      await this.commit(sessionID, next)
      return true
    })
  }

  /**
   * Persists the event time of the first live subscription step.started, before
   * its terminal usage arrives, so later rows are covered by live accounting
   * across restarts and even when no TUI ever opens.
   */
  markLiveBoundary(sessionID: string, observedAt: number): Promise<boolean> {
    if (this.removed.has(sessionID)) return Promise.resolve(false)
    const since = Math.max(0, Math.floor(observedAt))
    if (since === 0) return Promise.resolve(false)
    return this.enqueue(async () => {
      if (this.removed.has(sessionID)) return false
      const current = await this.totalsFor(sessionID)
      if (current.liveSince > 0 && current.liveSince <= since) return false
      const boundary = current.liveSince > 0 ? Math.min(current.liveSince, since) : since
      if (boundary === current.liveSince) return false
      await this.commit(sessionID, {
        ...current,
        liveSince: boundary,
        firstCapturedAt: current.firstCapturedAt > 0 ? current.firstCapturedAt : boundary,
      })
      return true
    })
  }

  async hasStep(sessionID: string, stepID: string): Promise<boolean> {
    if (this.seenSteps.get(sessionID)?.has(stepID)) return true
    try {
      if ((await this.storage?.get(stepKey(sessionID, stepID))) !== undefined) {
        this.rememberStep(sessionID, stepID)
        return true
      }
    } catch {
      // Treat an unreadable marker as absent; the final write still deduplicates in memory.
    }
    return false
  }

  private async scanAll(prefix: string): Promise<Array<{ key: string; value: unknown }>> {
    if (!this.storage?.scan) return []
    const entries: Array<{ key: string; value: unknown }> = []
    let after: string | undefined
    try {
      for (;;) {
        const page = await this.storage.scan({ prefix, after, limit: 1000 })
        entries.push(...page.entries)
        if (page.next === undefined) break
        after = page.next
      }
    } catch {
      return entries
    }
    return entries
  }

  async stepMarkers(sessionID: string): Promise<Map<string, unknown>> {
    const prefix = `${STEP_PREFIX}${sessionID}:`
    const entries = await this.scanAll(prefix)
    const markers = new Map<string, unknown>()
    for (const entry of entries) {
      const stepID = entry.key.slice(prefix.length)
      if (stepID) markers.set(stepID, entry.value)
      if (stepID) this.rememberStep(sessionID, stepID)
    }
    return markers
  }

  async pendingRecords(sessionID: string): Promise<PendingRecord[]> {
    const prefix = `${PENDING_PREFIX}${sessionID}:`
    const entries = await this.scanAll(prefix)
    const records: PendingRecord[] = []
    for (const entry of entries) {
      const detail = parseDetail(entry.value)
      if (detail && detail.state === "pending") records.push({ key: entry.key, detail })
    }
    return records
  }

  async pendingSessions(): Promise<string[]> {
    const prefix = PENDING_PREFIX
    const entries = await this.scanAll(prefix)
    const sessions = new Set<string>()
    for (const entry of entries) {
      const rest = entry.key.slice(prefix.length)
      const split = rest.indexOf(":")
      if (split > 0) sessions.add(rest.slice(0, split))
    }
    return [...sessions]
  }

  /**
   * Restart-recovery list of sessions with pending steps. The small index is
   * authoritative across processes; the pending-key prefix scan only fixes a
   * stale/missing index and never enumerates settled history or other KV keys.
   */
  pendingSessionIDs(): Promise<string[]> {
    return this.enqueue(async () => {
      if (!this.storage) return []
      let indexed: string[] = []
      try {
        const raw = await this.storage.get(PENDING_INDEX_KEY)
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw
        if (Array.isArray(parsed)) indexed = parsed.filter((item): item is string => typeof item === "string")
      } catch {
        indexed = []
      }
      const scanned = this.storage.scan ? await this.pendingSessions() : []
      const combined = [...new Set([...indexed, ...scanned])]
      const changed =
        combined.length !== indexed.length || combined.some((item, index) => item !== indexed[index])
      this.pendingIndex = new Set(combined)
      if (changed) {
        try {
          await this.storage.set(PENDING_INDEX_KEY, combined)
        } catch {
          // Best-effort index repair.
        }
      }
      return combined
    })
  }

  forgetPendingSession(sessionID: string): Promise<void> {
    return this.enqueue(() => this.clearPendingPresenceIfLoaded(sessionID))
  }

  /**
   * Adds one live subscription step priced from official final usage and the
   * host catalog. Deduplication markers are individual tiny KV keys, so the
   * per-session totals value stays O(1) and each step never rewrites all prior IDs.
   */
  addLive(sessionID: string, cost: number, at: number, stepID?: string, detail?: StepDetail): Promise<boolean> {
    if (this.removed.has(sessionID)) return Promise.resolve(false)
    return this.enqueue(async () => {
      if (this.removed.has(sessionID)) return false
      const seen = this.seenSteps.get(sessionID) ?? new Set<string>()
      if (stepID !== undefined) {
        if (seen.has(stepID)) return false
        try {
          if ((await this.storage?.get(stepKey(sessionID, stepID))) !== undefined) {
            this.rememberStep(sessionID, stepID)
            return false
          }
        } catch {
          // Storage is best-effort; prove absence in memory below.
        }
        const pending = await this.storage?.get(pendingKey(sessionID, "live", stepID)).catch(() => undefined)
        if (pending !== undefined) {
          this.rememberStep(sessionID, stepID)
          return false
        }
      }
      const current = await this.totalsFor(sessionID)
      await this.commit(sessionID, {
        ...current,
        liveCost: current.liveCost + amount(cost),
        liveCount: current.liveCount + 1,
        firstCapturedAt: current.firstCapturedAt > 0 ? current.firstCapturedAt : at,
      })
      if (stepID !== undefined) {
        const stored = detail
          ? { ...detail, v: 4 as const, source: "live" as const, state: "settled" as const, amount: amount(detail.amount ?? cost), pricedAt: detail.pricedAt ?? at }
          : at
        try {
          await this.storage?.set(stepKey(sessionID, stepID), stored)
        } catch {
          // Keep the in-process marker; the next step can still proceed.
        }
        this.rememberStep(sessionID, stepID)
      }
      return true
    })
  }

  /** Persists an unpriced live step and its pending index; display keeps existing amounts plus calculating. */
  addLivePending(sessionID: string, detail: StepDetail): Promise<boolean> {
    if (this.removed.has(sessionID)) return Promise.resolve(false)
    return this.enqueue(async () => {
      if (this.removed.has(sessionID)) return false
      const pending = { ...detail, v: 4 as const, source: "live" as const, state: "pending" as const }
      if (this.seenSteps.get(sessionID)?.has(detail.stepID)) return false
      try {
        if ((await this.storage?.get(stepKey(sessionID, detail.stepID))) !== undefined) {
          this.rememberStep(sessionID, detail.stepID)
          return false
        }
        if ((await this.storage?.get(pendingKey(sessionID, "live", detail.stepID))) !== undefined) return false
      } catch {
        // Proceed; writes below still carry the full detail.
      }
      const current = await this.totalsFor(sessionID)
      try {
        await this.storage?.set(stepKey(sessionID, detail.stepID), pending)
        await this.storage?.set(pendingKey(sessionID, "live", detail.stepID), pending)
      } catch {
        // Totals remain bounded; a failed marker leaves the event retriable by the next report.
        return false
      }
      const counted = detail.confirmed === false ? 0 : 1
      await this.commit(sessionID, {
        ...current,
        pendingCount: current.pendingCount + counted,
        firstCapturedAt: current.firstCapturedAt > 0 ? current.firstCapturedAt : detail.at,
      })
      await this.setPendingPresence(sessionID, true)
      this.rememberStep(sessionID, detail.stepID)
      return true
    })
  }

  private async appendHistoryChunks(
    sessionID: string,
    startChunks: number,
    startFill: number,
    details: readonly HistoryDetailInput[],
  ): Promise<{ chunks: number; fill: number }> {
    let chunks = startChunks
    let fill = startFill
    if (details.length === 0) return { chunks, fill }
    let entries: StepDetail[] = []
    let chunkIndex = chunks
    if (fill > 0 && chunks > 0) {
      chunkIndex = chunks - 1
      try {
        const raw = await this.storage?.get(historyKey(sessionID, chunkIndex))
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw
        if (isRecord(parsed) && Array.isArray(parsed.entries)) {
          entries = parsed.entries.flatMap((entry) => {
            const detail = parseDetail(entry)
            return detail ? [detail] : []
          })
          fill = entries.length
        } else {
          fill = 0
        }
      } catch {
        entries = []
        fill = 0
      }
    }
    for (const input of details) {
      const detail: StepDetail = {
        v: 4,
        source: "history",
        stepID: input.stepID,
        state: "settled",
        model: input.model,
        tokens: input.tokens,
        at: input.at,
        ...(input.seq !== undefined ? { seq: input.seq } : {}),
        ...(input.target ? { target: input.target } : {}),
        amount: input.amount,
        price: input.price,
        pricedAt: input.pricedAt,
        ...(input.rebuild ? { rebuild: true } : {}),
      }
      entries.push(detail)
      fill++
      if (fill >= HISTORY_CHUNK_SIZE) {
        try {
          await this.storage?.set(historyKey(sessionID, chunkIndex), { v: 4, entries })
        } catch {
          // Detail persistence is best-effort; totals still carry the aggregate value.
        }
        chunks = Math.max(chunks, chunkIndex + 1)
        entries = []
        fill = 0
        chunkIndex = chunks
      }
    }
    if (fill > 0) {
      try {
        await this.storage?.set(historyKey(sessionID, chunkIndex), { v: 4, entries })
      } catch {
        // Detail persistence is best-effort.
      }
      chunks = Math.max(chunks, chunkIndex + 1)
    }
    return { chunks, fill }
  }

  /**
   * Applies an incremental historical fold: settled rows append immutable
   * minimal details, missing-price rows become pending records, and the
   * estimate watermark advances even while prices remain pending.
   */
  applyHistoryFold(sessionID: string, input: HistoryFoldInput): Promise<SessionCostTotals> {
    if (this.removed.has(sessionID)) return this.totalsFor(sessionID)
    const epoch = this.epochs.get(sessionID) ?? 0
    return this.enqueue(async (): Promise<SessionCostTotals> => {
      if (this.removed.has(sessionID) || (this.epochs.get(sessionID) ?? 0) !== epoch) return this.totalsFor(sessionID)
      const current = await this.totalsFor(sessionID)
      if (current.migration === "required") return current
      let pendingStored = 0
      let confirmedAdded = 0
      for (const pending of input.pending) {
        const pendingStorageKey = pendingKey(sessionID, "history", pending.stepID)
        try {
          if ((await this.storage?.get(pendingStorageKey)) !== undefined) continue
        } catch {
          // Proceeding may overwrite the same minimal pending record below.
        }
        const detail: StepDetail = {
          v: 4,
          source: "history",
          stepID: pending.stepID,
          state: "pending",
          model: pending.model,
          tokens: pending.tokens,
          at: pending.at,
          ...(pending.seq !== undefined ? { seq: pending.seq } : {}),
          ...(current.rebuild ? { rebuild: true } : pending.rebuild ? { rebuild: true } : {}),
          ...(pending.confirmed === false ? { confirmed: false } : {}),
        }
        try {
          await this.storage?.set(pendingStorageKey, detail)
        } catch {
          continue
        }
        pendingStored++
        if (pending.confirmed !== false) confirmedAdded++
      }
      const { chunks, fill } = await this.appendHistoryChunks(
        sessionID,
        current.historyChunks,
        current.historyChunkFill,
        input.details.map((detail) => ({ ...detail, rebuild: current.rebuild ? true : detail.rebuild })),
      )
      let next: SessionCostTotals
      if (current.rebuild) {
        next = {
          ...current,
          historyChunks: chunks,
          historyChunkFill: fill,
          pendingCount: current.pendingCount + confirmedAdded,
          rebuild: {
            ...current.rebuild,
            base: current.rebuild.base + input.estimatedDelta,
            pending: current.rebuild.pending + pendingStored,
            estSeq: input.estSeq,
            estClosed: input.estClosed,
          },
        }
      } else {
        next = {
          ...current,
          estimated: input.estimated,
          estSeq: input.estSeq,
          estClosed: input.estClosed,
          historyChunks: chunks,
          historyChunkFill: fill,
          pendingCount: current.pendingCount + confirmedAdded,
        }
      }
      const unchanged =
        next.estimated === current.estimated &&
        next.estSeq === current.estSeq &&
        next.estClosed === current.estClosed &&
        next.pendingCount === current.pendingCount &&
        next.historyChunks === current.historyChunks &&
        next.historyChunkFill === current.historyChunkFill &&
        JSON.stringify(next.rebuild) === JSON.stringify(current.rebuild)
      if (!unchanged) await this.commit(sessionID, next)
      if (pendingStored > 0) await this.setPendingPresence(sessionID, true)
      return unchanged ? current : next
    })
  }

  /** Settles one persisted pending step exactly once, freezing its applied tier and amount. */
  settlePending(sessionID: string, pendingStorageKey: string, input: SettlePendingInput): Promise<{ settled: boolean; totals: SessionCostTotals }> {
    if (this.removed.has(sessionID)) return Promise.resolve({ settled: false, totals: { ...ZERO_TOTALS } })
    return this.enqueue(async () => {
      if (this.removed.has(sessionID)) return { settled: false, totals: await this.totalsFor(sessionID) }
      const current = await this.totalsFor(sessionID)
      let raw: unknown
      try {
        raw = await this.storage?.get(pendingStorageKey)
      } catch {
        return { settled: false, totals: current }
      }
      const record = parseDetail(raw)
      if (!record || record.state !== "pending") return { settled: false, totals: current }
      const wasConfirmed = record.confirmed !== false
      if (!wasConfirmed && input.confirmed !== true) return { settled: false, totals: current }
      const { confirmed: _confirmed, ...restRecord } = record
      const settled: StepDetail = {
        ...restRecord,
        state: "settled",
        amount: amount(input.amount),
        price: input.price,
        pricedAt: input.pricedAt,
        ...(input.target ? { target: input.target } : {}),
        ...(input.rebuild || record.rebuild ? { rebuild: true } : {}),
      }
      let next: SessionCostTotals
      if (record.source === "live") {
        try {
          await this.storage?.set(stepKey(sessionID, record.stepID), settled)
        } catch {
          // The aggregate below still represents this exactly-once settlement after pending removal.
        }
        const pendingCount = wasConfirmed ? Math.max(0, current.pendingCount - 1) : current.pendingCount
        next = {
          ...current,
          liveCost: current.liveCost + amount(input.amount),
          liveCount: current.liveCount + 1,
          pendingCount,
          firstCapturedAt: current.firstCapturedAt > 0 ? current.firstCapturedAt : record.at,
        }
      } else {
        const { chunks, fill } = await this.appendHistoryChunks(sessionID, current.historyChunks, current.historyChunkFill, [
          {
            stepID: record.stepID,
            ...(record.seq !== undefined ? { seq: record.seq } : {}),
            model: record.model,
            tokens: record.tokens,
            at: record.at,
            ...(settled.target ? { target: settled.target } : {}),
            amount: amount(input.amount),
            price: input.price,
            pricedAt: input.pricedAt,
            rebuild: current.rebuild !== undefined || record.rebuild === true,
          },
        ])
        const pendingCount = wasConfirmed ? Math.max(0, current.pendingCount - 1) : current.pendingCount
        if (current.rebuild) {
          const base = current.rebuild.base + amount(input.amount)
          const pending = Math.max(0, current.rebuild.pending - 1)
          if (pending === 0) {
            const { rebuild: _drop, ...rest } = current
            next = {
              ...rest,
              estimated: base,
              estSeq: current.rebuild.estSeq,
              estClosed: current.rebuild.estClosed,
              historyChunks: chunks,
              historyChunkFill: fill,
              pendingCount,
            }
          } else {
            next = {
              ...current,
              pendingCount,
              historyChunks: chunks,
              historyChunkFill: fill,
              rebuild: { ...current.rebuild, base, pending },
            }
          }
        } else {
          next = {
            ...current,
            estimated: current.estimated + amount(input.amount),
            pendingCount,
            historyChunks: chunks,
            historyChunkFill: fill,
          }
        }
      }
      try {
        await this.storage?.remove(pendingStorageKey)
      } catch {
        // Best-effort cleanup; the settled step marker prevents duplicate pricing in memory.
        this.rememberStep(sessionID, record.stepID)
      }
      await this.commit(sessionID, next)
      // Index cleanup happens after the caller verifies no pending keys remain
      // (an unconfirmed pending record may still exist with pendingCount 0).
      return { settled: true, totals: next }
    })
  }

  /**
   * Atomically (within the serialized store queue) installs a rebuilt legacy
   * session: derived estimate values are replaced rather than added, Go and
   * confirmed live data are preserved, and unresolved historical prices retain
   * the old estimate via rebuild state until their pending details settle.
   */
  applyMigration(sessionID: string, plan: MigrationPlan): Promise<SessionCostTotals> {
    if (this.removed.has(sessionID)) return this.totalsFor(sessionID)
    const epoch = this.epochs.get(sessionID) ?? 0
    return this.enqueue(async (): Promise<SessionCostTotals> => {
      if (this.removed.has(sessionID) || (this.epochs.get(sessionID) ?? 0) !== epoch) return this.totalsFor(sessionID)
      const current = await this.totalsFor(sessionID)
      if (!current.migration) return current
      const { chunks, fill } = await this.appendHistoryChunks(sessionID, 0, 0, plan.details)
      const historyPending = plan.pending.map((pending): StepDetail => ({
        v: 4,
        source: "history",
        stepID: pending.stepID,
        state: "pending",
        model: pending.model,
        tokens: pending.tokens,
        at: pending.at,
        ...(pending.seq !== undefined ? { seq: pending.seq } : {}),
        rebuild: true,
        ...(pending.confirmed === false ? { confirmed: false } : {}),
      }))
      const pendingLive = plan.pendingLive.map((pending): StepDetail => ({
        v: 4,
        source: "live",
        stepID: pending.stepID,
        state: "pending",
        model: pending.model,
        tokens: pending.tokens,
        at: pending.at,
        ...(pending.confirmed === false ? { confirmed: false } : {}),
      }))
      for (const detail of historyPending) {
        try {
          await this.storage?.set(pendingKey(sessionID, "history", detail.stepID), detail)
        } catch {
          // Best-effort persistence; the pending total and error response preserve evidence.
        }
      }
      for (const detail of pendingLive) {
        try {
          await this.storage?.set(pendingKey(sessionID, "live", detail.stepID), detail)
          await this.storage?.set(stepKey(sessionID, detail.stepID), detail)
        } catch {
          // Best-effort persistence.
        }
        this.rememberStep(sessionID, detail.stepID)
      }
      let liveCost = current.liveCost
      let liveCount = current.liveCount
      let firstCapturedAt = current.firstCapturedAt
      for (const add of plan.liveAdds) {
        liveCost += amount(add.amount)
        liveCount++
        if (firstCapturedAt === 0) firstCapturedAt = add.at
        const detail: StepDetail = {
          v: 4,
          source: "live",
          stepID: add.stepID,
          state: "settled",
          model: add.model,
          tokens: add.tokens,
          at: add.at,
          ...(add.target ? { target: add.target } : {}),
          amount: amount(add.amount),
          price: add.price,
          pricedAt: add.pricedAt,
        }
        try {
          await this.storage?.set(stepKey(sessionID, add.stepID), detail)
        } catch {
          // Best-effort detail persistence.
        }
        this.rememberStep(sessionID, add.stepID)
      }
      for (const marker of plan.legacyMarkers ?? []) {
        try {
          if ((await this.storage?.get(stepKey(sessionID, marker))) === undefined) {
            await this.storage?.set(stepKey(sessionID, marker), Date.now())
          }
        } catch {
          // Best-effort legacy marker.
        }
        this.rememberStep(sessionID, marker)
      }
      for (const add of plan.liveAdds) {
        if (firstCapturedAt === 0) firstCapturedAt = add.at
      }
      const pendingCount = [...historyPending, ...pendingLive].filter((detail) => detail.confirmed !== false).length
      const anyPending = historyPending.length > 0 || pendingLive.length > 0
      const {
        migration: _migration,
        rebuild: _rebuild,
        legacyLiveSteps: _legacyLiveSteps,
        ...base
      } = current
      let next: SessionCostTotals
      if (historyPending.length > 0) {
        next = {
          ...base,
          liveCost,
          liveCount,
          firstCapturedAt,
          pendingCount,
          historyChunks: chunks,
          historyChunkFill: fill,
          rebuild: {
            base: plan.estimated,
            pending: historyPending.length,
            estSeq: plan.estSeq,
            estClosed: plan.estClosed,
            legacy: current.estimated,
          },
        }
      } else {
        next = {
          ...base,
          liveCost,
          liveCount,
          firstCapturedAt,
          pendingCount,
          historyChunks: chunks,
          historyChunkFill: fill,
          estimated: plan.estimated,
          estSeq: plan.estSeq,
          estClosed: plan.estClosed,
        }
      }
      await this.commit(sessionID, next)
      await this.setPendingPresence(sessionID, anyPending)
      return next
    })
  }

  /** Promotes an unconfirmed pending step to visible counting once the host confirms subscription zeroing. */
  confirmPending(sessionID: string, pendingStorageKey: string): Promise<boolean> {
    if (this.removed.has(sessionID)) return Promise.resolve(false)
    return this.enqueue(async () => {
      if (this.removed.has(sessionID)) return false
      const current = await this.totalsFor(sessionID)
      let raw: unknown
      try {
        raw = await this.storage?.get(pendingStorageKey)
      } catch {
        return false
      }
      const record = parseDetail(raw)
      if (!record || record.state !== "pending" || record.confirmed !== false) return false
      const { confirmed: _confirmed, ...rest } = record
      const detail: StepDetail = { ...rest, state: "pending" }
      try {
        await this.storage?.set(pendingStorageKey, detail)
        if (detail.source === "live") await this.storage?.set(stepKey(sessionID, detail.stepID), detail)
      } catch {
        return false
      }
      await this.commit(sessionID, { ...current, pendingCount: current.pendingCount + 1 })
      await this.setPendingPresence(sessionID, true)
      return true
    })
  }

  /** Drops an unconfirmed pending record once the host proves the model is paid/non-subscription. */
  discardPending(sessionID: string, pendingStorageKey: string): Promise<{ discarded: boolean; totals: SessionCostTotals; changed: boolean }> {
    if (this.removed.has(sessionID)) return Promise.resolve({ discarded: false, totals: { ...ZERO_TOTALS }, changed: false })
    return this.enqueue(async () => {
      if (this.removed.has(sessionID)) return { discarded: false, totals: await this.totalsFor(sessionID), changed: false }
      const current = await this.totalsFor(sessionID)
      let raw: unknown
      try {
        raw = await this.storage?.get(pendingStorageKey)
      } catch {
        return { discarded: false, totals: current, changed: false }
      }
      const record = parseDetail(raw)
      if (!record || record.state !== "pending" || record.confirmed !== false) {
        return { discarded: false, totals: current, changed: false }
      }
      try {
        await this.storage?.remove(pendingStorageKey)
        if (record.source === "live") {
          await this.storage?.remove(stepKey(sessionID, record.stepID))
          this.seenSteps.get(sessionID)?.delete(record.stepID)
        }
      } catch {
        return { discarded: false, totals: current, changed: false }
      }
      let next = current
      let changed = false
      if (current.rebuild) {
        const pending = Math.max(0, current.rebuild.pending - 1)
        if (pending === 0) {
          const { rebuild: _rebuild, ...rest } = current
          next = {
            ...rest,
            estimated: current.rebuild.base,
            estSeq: current.rebuild.estSeq,
            estClosed: current.rebuild.estClosed,
          }
        } else {
          next = { ...current, rebuild: { ...current.rebuild, pending } }
        }
        changed = true
      }
      if (changed) await this.commit(sessionID, next)
      return { discarded: true, totals: next, changed }
    })
  }

  /** Advances historical backfill without rewriting unchanged totals. */
  applyEstimated(sessionID: string, estimated: number, estSeq: number, estClosed: boolean): Promise<SessionCostTotals> {
    if (this.removed.has(sessionID)) return this.totalsFor(sessionID)
    const epoch = this.epochs.get(sessionID) ?? 0
    return this.enqueue(async (): Promise<SessionCostTotals> => {
      if (this.removed.has(sessionID) || (this.epochs.get(sessionID) ?? 0) !== epoch) return this.totalsFor(sessionID)
      const current = await this.totalsFor(sessionID)
      const next: SessionCostTotals = { ...current, estimated: amount(estimated), estSeq, estClosed }
      if (
        current.estimated === next.estimated &&
        current.estSeq === next.estSeq &&
        current.estClosed === next.estClosed
      ) {
        return current
      }
      await this.commit(sessionID, next)
      return next
    })
  }

  removeSession(sessionID: string): Promise<void> {
    return this.enqueue(async () => {
      this.removed.add(sessionID)
      this.epochs.set(sessionID, (this.epochs.get(sessionID) ?? 0) + 1)
      this.totals.delete(sessionID)
      this.loaded.delete(sessionID)
      this.loading.delete(sessionID)
      this.seenSteps.delete(sessionID)
      await this.clearPendingPresenceIfLoaded(sessionID)
      try {
        await this.storage?.remove(key(sessionID))
        await this.storage?.remove(rawKey(sessionID))
      } catch {
        // Best-effort cleanup mirrors the totalsFor miss behavior.
      }
      if (this.rawSessionIndex !== undefined) {
        try {
          await this.setRawSessionPresence(sessionID, false)
        } catch {
          // Best-effort index cleanup.
        }
      }
      for (const prefix of [`${STEP_PREFIX}${sessionID}:`, `${PENDING_PREFIX}${sessionID}:`, `${HISTORY_PREFIX}${sessionID}:`]) {
        for (const entry of await this.scanAll(prefix)) {
          try {
            await this.storage?.remove(entry.key)
          } catch {
            // Best-effort marker cleanup; totals are already gone so no value is served.
          }
        }
      }
    })
  }
}
