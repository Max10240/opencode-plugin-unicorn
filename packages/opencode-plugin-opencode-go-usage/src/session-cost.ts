export interface PriceTier {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly tierSize?: number
}

export interface CostMessage {
  readonly id?: string
  readonly type?: string
  readonly status?: string
  readonly model?: { readonly providerID?: string; readonly id?: string }
  readonly cost?: number
  readonly tokens?: {
    readonly input?: number
    readonly output?: number
    readonly reasoning?: number
    readonly cache?: { readonly read?: number; readonly write?: number }
  }
  readonly time?: { readonly created?: number }
}

export type PriceResolver = (providerID: string, modelID: string) => readonly PriceTier[] | undefined

export interface ForkBoundaryLike {
  readonly type: "before" | "through"
  readonly messageID: string
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function tiersFromLiveCost(cost: unknown): PriceTier[] | undefined {
  if (!Array.isArray(cost) || cost.length === 0) return undefined
  const tiers: PriceTier[] = []
  for (const entry of cost) {
    if (!isRecord(entry)) continue
    const cache = isRecord(entry.cache) ? entry.cache : {}
    const tier = isRecord(entry.tier) ? entry.tier : undefined
    tiers.push({
      input: finite(entry.input),
      output: finite(entry.output),
      cacheRead: finite(cache.read),
      cacheWrite: finite(cache.write),
      ...(tier && finite(tier.size) > 0 ? { tierSize: finite(tier.size) } : {}),
    })
  }
  return tiers.length > 0 ? tiers : undefined
}

/** Builds a provider/model price map from the live model list (core-owned data, no extra fetch). */
export function livePriceMap(models: readonly unknown[]): Map<string, readonly PriceTier[]> {
  const map = new Map<string, readonly PriceTier[]>()
  for (const model of models) {
    if (!isRecord(model) || typeof model.id !== "string" || typeof model.providerID !== "string") continue
    const tiers = tiersFromLiveCost(model.cost)
    if (tiers) map.set(`${model.providerID}/${model.id}`, tiers)
  }
  return map
}

export function mapPriceResolver(map: ReadonlyMap<string, readonly PriceTier[]>): PriceResolver {
  return (providerID, modelID) => map.get(`${providerID}/${modelID}`)
}

function tiersFromCatalogCost(cost: unknown): PriceTier[] | undefined {
  if (!isRecord(cost)) return undefined
  const base: PriceTier = {
    input: finite(cost.input),
    output: finite(cost.output),
    cacheRead: finite(cost.cache_read),
    cacheWrite: finite(cost.cache_write),
  }
  if (base.input === 0 && base.output === 0) return undefined
  const tiers: PriceTier[] = [base]
  if (Array.isArray(cost.tiers)) {
    for (const entry of cost.tiers) {
      if (!isRecord(entry)) continue
      const tier = isRecord(entry.tier) ? entry.tier : undefined
      const size = tier ? finite(tier.size) : 0
      if (size <= 0) continue
      tiers.push({
        input: finite(entry.input) > 0 ? finite(entry.input) : base.input,
        output: finite(entry.output) > 0 ? finite(entry.output) : base.output,
        cacheRead: finite(entry.cache_read) > 0 ? finite(entry.cache_read) : base.cacheRead,
        cacheWrite: finite(entry.cache_write) > 0 ? finite(entry.cache_write) : base.cacheWrite,
        tierSize: size,
      })
    }
  }
  return tiers
}

/** Parses the public models.dev catalog into direct and canonical price keys (fallback for models whose live price was zeroed by a subscription login). */
export function fallbackPriceMap(catalog: unknown): Map<string, readonly PriceTier[]> {
  const map = new Map<string, readonly PriceTier[]>()
  if (!isRecord(catalog)) return map
  for (const [providerID, provider] of Object.entries(catalog)) {
    if (!isRecord(provider) || !isRecord(provider.models)) continue
    for (const [modelID, model] of Object.entries(provider.models)) {
      if (!isRecord(model)) continue
      const tiers = tiersFromCatalogCost(model.cost)
      if (!tiers) continue
      const direct = `${providerID}/${modelID}`
      if (!map.has(direct)) map.set(direct, tiers)
      const canonical = model.canonical_model_id
      if (typeof canonical === "string" && canonical.includes("/") && !map.has(canonical)) map.set(canonical, tiers)
    }
  }
  return map
}

let fallbackPromise: Promise<Map<string, readonly PriceTier[]> | undefined> | undefined

/** Loads the public catalog once, deduplicating concurrent callers; a failed load is retried on the next request. */
export function loadFallbackPrices(fetchImpl: typeof fetch = fetch): Promise<Map<string, readonly PriceTier[]> | undefined> {
  if (!fallbackPromise) {
    fallbackPromise = (async () => {
      const response = await fetchImpl("https://models.dev/api.json")
      if (!response.ok) throw new Error(`models.dev returned ${response.status}`)
      return fallbackPriceMap(await response.json())
    })().catch(() => {
      fallbackPromise = undefined
      return undefined
    })
  }
  return fallbackPromise
}

function messageCost(tokens: NonNullable<CostMessage["tokens"]>, tiers: readonly PriceTier[]): number {
  const input = finite(tokens.input)
  const output = finite(tokens.output)
  const reasoning = finite(tokens.reasoning)
  const cacheRead = finite(tokens.cache?.read)
  const cacheWrite = finite(tokens.cache?.write)
  const context = input + cacheRead + cacheWrite
  const tier =
    tiers
      .filter((item) => item.tierSize !== undefined && context > item.tierSize)
      .toSorted((a, b) => (b.tierSize ?? 0) - (a.tierSize ?? 0))[0] ??
    tiers.find((item) => item.tierSize === undefined) ??
    tiers[0]
  if (!tier) return 0
  return (input * tier.input + (output + reasoning) * tier.output + cacheRead * tier.cacheRead + cacheWrite * tier.cacheWrite) / 1_000_000
}

/**
 * Estimated (uncaptured) session cost from stored messages, mirroring the
 * core catalog-price formula without peak multipliers. Messages with a
 * recorded cost are skipped (the recorded value is authoritative). The most
 * recent `capturedCount` eligible messages are skipped because their steps
 * are already covered by captured server-reported values (steps run
 * sequentially per session, so captures map to the newest eligible
 * messages); staged-revert tails and fork-copied segments are excluded.
 */
export function estimateSessionCost(
  messages: readonly CostMessage[],
  options: {
    readonly revertMessageID?: string
    readonly forkBoundary?: ForkBoundaryLike
    readonly capturedCount?: number
    readonly resolvePrice: PriceResolver
  },
): number {
  let start = 0
  let end = messages.length
  if (options.forkBoundary) {
    const index = messages.findIndex((message) => message.id === options.forkBoundary?.messageID)
    if (index >= 0) start = options.forkBoundary.type === "before" ? index : index + 1
  }
  if (options.revertMessageID) {
    const index = messages.findIndex((message) => message.id === options.revertMessageID)
    if (index >= 0) end = Math.min(end, index)
  }
  if (start > end) start = end
  const visible = messages.slice(start, end)
  const eligible = visible.filter((message) =>
    (message.type === "assistant" || (message.type === "compaction" && message.status === "completed")) &&
    !(message.cost && message.cost > 0) &&
    !!message.model?.providerID &&
    !!message.model?.id &&
    !!message.tokens,
  )
  const capturedCount = Math.max(0, Math.floor(options.capturedCount ?? 0))
  const uncaptured = capturedCount > 0 ? eligible.slice(0, Math.max(0, eligible.length - capturedCount)) : eligible
  let total = 0
  for (const message of uncaptured) {
    const tiers = options.resolvePrice(message.model!.providerID!, message.model!.id!)
    if (!tiers || tiers.length === 0) continue
    total += messageCost(message.tokens!, tiers)
  }
  return total
}
