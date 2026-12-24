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
  readonly time?: { readonly created?: number; readonly completed?: number }
}

/** Non-overlapping billed token counts: input excludes cache, output includes reasoning. */
export interface BilledTokens {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
}

export type PriceResolver = (providerID: string, modelID: string) => readonly PriceTier[] | undefined

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function tiersFromLiveCost(cost: unknown): PriceTier[] | undefined {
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

/** Builds a provider/model price map from a model list (core-owned data, no extra fetch). */
export function livePriceMap(models: readonly unknown[]): Map<string, readonly PriceTier[]> {
  const map = new Map<string, readonly PriceTier[]>()
  for (const model of models) {
    if (!isRecord(model) || typeof model.id !== "string" || typeof model.providerID !== "string") continue
    const tiers = tiersFromLiveCost(model.cost)
    if (tiers) map.set(`${model.providerID}/${model.id}`, tiers)
  }
  return map
}

/**
 * Prices for subscription-covered models. The host strips their live catalog cost
 * (an explicit empty cost array), while the immutable raw provider inputs still
 * carry the list price. API-billed and naturally free models are not included.
 */
export function subscriptionPriceMap(
  liveModels: readonly unknown[],
  rawPrices: ReadonlyMap<string, readonly PriceTier[]>,
): Map<string, readonly PriceTier[]> {
  const map = new Map<string, readonly PriceTier[]>()
  for (const model of liveModels) {
    if (!isRecord(model) || typeof model.id !== "string" || typeof model.providerID !== "string") continue
    if (model.providerID === "opencode" || model.providerID === "opencode-go") continue
    if (!Array.isArray(model.cost) || model.cost.length !== 0) continue
    const key = `${model.providerID}/${model.id}`
    const tiers = rawPrices.get(key)
    if (tiers) map.set(key, tiers)
  }
  return map
}

export function mapPriceResolver(map: ReadonlyMap<string, readonly PriceTier[]>): PriceResolver {
  return (providerID, modelID) => map.get(`${providerID}/${modelID}`)
}

/** Whether a catalog tier list carries any positive per-million-token price. */
export function hasPositivePrice(tiers: readonly PriceTier[] | undefined): boolean {
  return Boolean(
    tiers?.some((tier) => tier.input > 0 || tier.output > 0 || tier.cacheRead > 0 || tier.cacheWrite > 0),
  )
}

/**
 * Selects the host catalog context tier for a billed usage breakdown, using the
 * same rule as core SessionUsage.calculateCost. The context includes all prompt
 * tokens: fresh input, cache reads, and cache writes.
 */
export function selectedPriceTier(tokens: BilledTokens, tiers: readonly PriceTier[]): PriceTier | undefined {
  const input = finite(tokens.input)
  const output = finite(tokens.output)
  const cacheRead = finite(tokens.cacheRead)
  const cacheWrite = finite(tokens.cacheWrite)
  const context = input + cacheRead + cacheWrite
  return (
    tiers
      .filter((item) => item.tierSize !== undefined && context > item.tierSize)
      .toSorted((a, b) => (b.tierSize ?? 0) - (a.tierSize ?? 0))[0] ??
    tiers.find((item) => item.tierSize === undefined) ??
    tiers[0]
  )
}

/**
 * Same catalog-price formula as core SessionUsage.calculateCost, using the
 * inclusive billed breakdown normalized by the provider protocol. The context
 * tier is chosen from all prompt tokens, including cache reads and writes.
 */
export function catalogCost(tokens: BilledTokens, tiers: readonly PriceTier[]): number {
  const tier = selectedPriceTier(tokens, tiers)
  return tier ? catalogCostWithPrice(tokens, tier) : 0
}

/** Prices a billed breakdown with an already selected (and possibly frozen) unit-price tier. */
export function catalogCostWithPrice(tokens: BilledTokens, tier: PriceTier): number {
  const input = finite(tokens.input)
  const output = finite(tokens.output)
  const cacheRead = finite(tokens.cacheRead)
  const cacheWrite = finite(tokens.cacheWrite)
  return (input * tier.input + output * tier.output + cacheRead * tier.cacheRead + cacheWrite * tier.cacheWrite) / 1_000_000
}

export function billedTokens(tokens: NonNullable<CostMessage["tokens"]>): BilledTokens | undefined {
  const input = finite(tokens.input)
  const output = finite(tokens.output) + finite(tokens.reasoning)
  const cacheRead = finite(tokens.cache?.read)
  const cacheWrite = finite(tokens.cache?.write)
  if (input + output + cacheRead + cacheWrite <= 0) return undefined
  return { input, output, cacheRead, cacheWrite }
}

export interface EstimateDetail {
  readonly amount: number
  /** Number of catalog-priced historical rows folded into amount. */
  readonly priced: number
  /** Rows without an available catalog price; skipped individually, never blocking other rows. */
  readonly unpriced: number
}

/**
 * Estimates only historical subscription rows: terminal rows created after the
 * fork point (if any) and completed before the first live subscription capture.
 * Rows already covered by live host-price accounting are excluded by that
 * durable boundary. Positive recorded costs are authoritative and skipped.
 * Reverts do not change the result because official session cost is cumulative.
 */
export function estimateSessionCostDetailed(
  messages: readonly CostMessage[],
  options: {
    readonly since?: number
    readonly before?: number
    readonly resolvePrice: PriceResolver
  },
): EstimateDetail {
  let amount = 0
  let priced = 0
  let unpriced = 0
  for (const message of messages) {
    if (message.type === "compaction") {
      if (message.status !== "completed") continue
    } else if (message.type === "assistant") {
      if (message.time?.completed === undefined) continue
    } else {
      continue
    }
    const completed = message.time?.completed ?? message.time?.created
    if (options.since !== undefined && (completed === undefined || completed < options.since)) continue
    if (options.before !== undefined && (completed === undefined || completed >= options.before)) continue
    if (message.cost && message.cost > 0) continue
    const providerID = message.model?.providerID
    const modelID = message.model?.id
    if (!providerID || !modelID || !message.tokens) continue
    const tokens = billedTokens(message.tokens)
    if (!tokens) continue
    const tiers = options.resolvePrice(providerID, modelID)
    if (!tiers || tiers.length === 0) {
      unpriced++
      continue
    }
    amount += catalogCost(tokens, tiers)
    priced++
  }
  return { amount, priced, unpriced }
}

export function estimateSessionCost(
  messages: readonly CostMessage[],
  options: {
    readonly since?: number
    readonly before?: number
    readonly resolvePrice: PriceResolver
  },
): number {
  return estimateSessionCostDetailed(messages, options).amount
}
