import { createHash } from "node:crypto"
import fsp from "node:fs/promises"
import path from "node:path"
import { openReadonly, resolveHistoryDBPath } from "./history.js"
import { tiersFromLiveCost, type PriceTier } from "./session-cost.js"

export interface CatalogModelMeta {
  readonly providerID: string
  readonly id: string
  readonly name?: string
  readonly family?: string
  readonly modelID?: string
  readonly resolvedModel?: string
  readonly type?: string
  readonly context?: number
  readonly output?: number
}

export interface LocalCatalog {
  readonly source: "file" | "cache"
  readonly revision: string
  readonly prices: Map<string, readonly PriceTier[]>
  readonly models: Map<string, CatalogModelMeta>
}

export interface LoadCatalogOptions {
  readonly dbPath?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly appVersion?: string
}

const DEFAULT_SOURCE = "https://models.opencode.ai"
const CACHE_KEY = "models-dev:v10:catalog"
const MAX_FILE_BYTES = 32 * 1024 * 1024
const MAX_CACHE_BASE_CHARS = 24 * 1024 * 1024
const MAX_COMPRESSED_BYTES = 18 * 1024 * 1024
const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024

export function modelKey(providerID: string, id: string): string {
  return providerID + "/" + id
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function digest(text: string): string {
  return createHash("sha1").update(text).digest("hex")
}

function yieldTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function matchesDate(value: unknown, today: string): boolean {
  if (!isRecord(value)) return false
  const bound = (key: string, test: (left: string, right: string) => boolean) => {
    const limit = value[key]
    return typeof limit !== "string" || test(today, limit)
  }
  return (
    bound("lt", (today, limit) => today < limit) &&
    bound("lte", (today, limit) => today <= limit) &&
    bound("gt", (today, limit) => today > limit) &&
    bound("gte", (today, limit) => today >= limit)
  )
}

function utcDay(): string {
  return new Date().toISOString().slice(0, 10)
}

function snapshotCosts(record: Record<string, unknown>): { readonly snapshots: unknown[]; readonly dateCosts: unknown[] } | undefined {
  const snapshots = record.snapshots ?? record
  if (!Array.isArray(snapshots)) return undefined
  if (
    !snapshots.every(
      (snapshot) =>
        isRecord(snapshot) &&
        isRecord(snapshot.info) &&
        typeof snapshot.info.id === "string" &&
        Array.isArray(snapshot.models) &&
        (snapshot.speeds === undefined || Array.isArray(snapshot.speeds)),
    )
  ) {
    return undefined
  }
  const dateCosts = Array.isArray(record.dateCosts) ? record.dateCosts : []
  return { snapshots, dateCosts }
}

function dateOverrides(dateCosts: readonly unknown[], today: string): Map<string, unknown> {
  const overrides = new Map<string, unknown>()
  for (const entry of dateCosts) {
    if (!isRecord(entry) || typeof entry.providerID !== "string" || typeof entry.modelID !== "string") continue
    if (!Array.isArray(entry.cases)) continue
    const matched = entry.cases.find((item) => isRecord(item) && (item.date === undefined || matchesDate(item.date, today)))
    if (isRecord(matched) && Array.isArray(matched.cost)) {
      overrides.set(modelKey(entry.providerID, entry.modelID), matched.cost)
    }
  }
  return overrides
}

function addCatalogModel(
  catalog: { prices: Map<string, readonly PriceTier[]>; models: Map<string, CatalogModelMeta> },
  providerID: string,
  id: string,
  meta: Omit<CatalogModelMeta, "providerID" | "id">,
  cost: unknown,
  overrides: ReadonlyMap<string, unknown>,
) {
  const key = modelKey(providerID, id)
  if (!catalog.models.has(key)) catalog.models.set(key, { providerID, id, ...meta })
  if (meta.type !== undefined && meta.type !== "chat") return
  const tiers = tiersFromLiveCost(overrides.get(key) ?? cost)
  if (tiers) catalog.prices.set(key, tiers)
}

function fromSnapshots(snapshots: readonly unknown[], dateCosts: readonly unknown[], source: "file" | "cache", revision: string): LocalCatalog {
  const overrides = dateOverrides(dateCosts, utcDay())
  const catalog = { prices: new Map<string, readonly PriceTier[]>(), models: new Map<string, CatalogModelMeta>() }
  for (const rawSnapshot of snapshots) {
    if (!isRecord(rawSnapshot) || !isRecord(rawSnapshot.info)) continue
    const providerID = rawSnapshot.info.id
    if (typeof providerID !== "string") continue
    for (const field of ["models", "speeds"] as const) {
      const list = rawSnapshot[field]
      if (!Array.isArray(list)) continue
      for (const rawModel of list) {
        if (!isRecord(rawModel) || typeof rawModel.id !== "string") continue
        const limit = isRecord(rawModel.limit) ? rawModel.limit : undefined
        addCatalogModel(
          catalog,
          providerID,
          rawModel.id,
          {
            ...(typeof rawModel.name === "string" ? { name: rawModel.name } : {}),
            ...(typeof rawModel.family === "string" ? { family: rawModel.family } : {}),
            ...(typeof rawModel.modelID === "string" ? { modelID: rawModel.modelID } : {}),
            ...(typeof rawModel.resolvedModel === "string" ? { resolvedModel: rawModel.resolvedModel } : {}),
            ...(typeof rawModel.type === "string" ? { type: rawModel.type } : {}),
            ...(typeof limit?.context === "number" ? { context: limit.context } : {}),
            ...(typeof limit?.output === "number" ? { output: limit.output } : {}),
          },
          rawModel.cost,
          overrides,
        )
      }
    }
  }
  return { source, revision, ...catalog }
}

function firstFiniteRecord(value: unknown): number | undefined {
  if (typeof value === "number") return finite(value)
  if (!isRecord(value)) return undefined
  for (const candidate of Object.values(value)) {
    const parsed = finite(candidate)
    if (parsed !== undefined) return parsed
  }
  return undefined
}

function cacheWritePrice(cache: Record<string, unknown> | undefined): number | undefined {
  if (!cache) return undefined
  const direct = firstFiniteRecord(cache.write)
  if (direct !== undefined) return direct
  const explicit = isRecord(cache.explicit) ? cache.explicit : undefined
  return firstFiniteRecord(explicit?.write)
}

function contextSize(when: unknown): number | undefined {
  if (!isRecord(when)) return undefined
  if (Object.keys(when).length !== 1) return undefined
  const context = when.context
  if (!isRecord(context)) return undefined
  return finite(context.gt) ?? finite(context.gte)
}

function parseV2Cost(raw: unknown): PriceTier[] | undefined {
  if (!isRecord(raw) || !isRecord(raw.text)) return undefined
  const input = raw.text.input
  const output = raw.text.output
  if (!isRecord(input) || !isRecord(output)) return undefined
  const perToken = (unit: unknown) => unit === undefined || unit === "token"
  if (!perToken(input.unit) || !perToken(output.unit)) return undefined
  const inputPrice = finite(input.price)
  const outputPrice = finite(output.price)
  if (inputPrice === undefined || outputPrice === undefined) return undefined
  const inputCache = isRecord(input.cache) ? input.cache : undefined
  const base: PriceTier = {
    input: inputPrice,
    output: outputPrice,
    cacheRead: finite(inputCache?.read) ?? 0,
    cacheWrite: cacheWritePrice(inputCache) ?? 0,
  }
  const tiers = new Map<number, PriceTier>()
  for (const override of Array.isArray(input.overrides) ? input.overrides : []) {
    if (!isRecord(override)) continue
    const size = contextSize(override.when)
    if (size === undefined) continue
    const current = tiers.get(size) ?? base
    const cache = isRecord(override.cache) ? override.cache : undefined
    tiers.set(size, {
      ...current,
      tierSize: size,
      input: finite(override.price) ?? current.input,
      cacheRead: finite(cache?.read) ?? current.cacheRead,
      cacheWrite: cacheWritePrice(cache) ?? current.cacheWrite,
    })
  }
  for (const override of Array.isArray(output.overrides) ? output.overrides : []) {
    if (!isRecord(override)) continue
    const size = contextSize(override.when)
    if (size === undefined) continue
    const current = tiers.get(size) ?? base
    tiers.set(size, { ...current, tierSize: size, output: finite(override.price) ?? current.output })
  }
  return [base, ...tiers.values()]
}

function parseV1Cost(raw: unknown): PriceTier[] | undefined {
  if (!isRecord(raw)) return undefined
  const defined = [raw.input, raw.output, raw.cache_read, raw.cache_write].some((value) => finite(value) !== undefined)
  if (!defined) return undefined
  const base: PriceTier = {
    input: finite(raw.input) ?? 0,
    output: finite(raw.output) ?? 0,
    cacheRead: finite(raw.cache_read) ?? 0,
    cacheWrite: finite(raw.cache_write) ?? 0,
  }
  const tiers = new Map<number, PriceTier>()
  for (const rawTier of Array.isArray(raw.tiers) ? raw.tiers : []) {
    if (!isRecord(rawTier) || !isRecord(rawTier.tier)) continue
    const size = finite(rawTier.tier.size)
    if (size === undefined) continue
    const current = tiers.get(size) ?? base
    tiers.set(size, {
      ...current,
      tierSize: size,
      input: finite(rawTier.input) ?? current.input,
      output: finite(rawTier.output) ?? current.output,
      cacheRead: finite(rawTier.cache_read) ?? current.cacheRead,
      cacheWrite: finite(rawTier.cache_write) ?? current.cacheWrite,
    })
  }
  return [base, ...tiers.values()]
}

function factorAt(factor: unknown, path: readonly string[]): number {
  if (typeof factor === "number" && Number.isFinite(factor) && factor >= 0) return factor
  let node: unknown = factor
  for (const key of path) {
    if (isRecord(node)) node = node[key]
    else return 1
  }
  if (typeof node === "number" && Number.isFinite(node) && node >= 0) return node
  if (isRecord(node)) {
    const first = Object.values(node)[0]
    if (typeof first === "number" && Number.isFinite(first) && first >= 0) return first
  }
  return 1
}

function scaleTiers(tiers: readonly PriceTier[], factor: unknown): readonly PriceTier[] {
  return tiers.map((tier) => ({
    ...tier,
    input: tier.input * factorAt(factor, ["text", "input", "price"]),
    output: tier.output * factorAt(factor, ["text", "output", "price"]),
    cacheRead: tier.cacheRead * factorAt(factor, ["text", "input", "cache", "read"]),
    cacheWrite: tier.cacheWrite * factorAt(factor, ["text", "input", "cache", "write"]),
  }))
}

function modeFactor(multipliers: unknown, tier: string): unknown {
  if (!Array.isArray(multipliers)) return undefined
  for (const entry of multipliers) {
    if (!isRecord(entry) || !isRecord(entry.when)) continue
    if (entry.when.date !== undefined) continue
    const keys = Object.keys(entry.when)
    if (keys.length !== 1 || keys[0] !== "service_tier") continue
    const serviceTier = entry.when.service_tier
    if (isRecord(serviceTier) && serviceTier.equals === tier) return entry.factor
  }
  return undefined
}

function addMetaOnly(
  catalog: { prices: Map<string, readonly PriceTier[]>; models: Map<string, CatalogModelMeta> },
  providerID: string,
  id: string,
  meta: Omit<CatalogModelMeta, "providerID" | "id">,
) {
  const key = modelKey(providerID, id)
  if (!catalog.models.has(key)) catalog.models.set(key, { providerID, id, ...meta })
}

function fromRawCatalog(raw: Record<string, unknown>, source: "file" | "cache", revision: string): LocalCatalog | undefined {
  const overrides = new Map<string, unknown>()
  const today = utcDay()
  const catalog = { prices: new Map<string, readonly PriceTier[]>(), models: new Map<string, CatalogModelMeta>() }
  let parsed = 0
  for (const [providerKey, rawProvider] of Object.entries(raw)) {
    if (!isRecord(rawProvider) || !isRecord(rawProvider.models)) continue
    const providerID = typeof rawProvider.id === "string" ? rawProvider.id : providerKey
    const legacy = typeof rawProvider.npm === "string"
    for (const [rawID, rawModel] of Object.entries(rawProvider.models)) {
      if (!isRecord(rawModel)) continue
      if (legacy) {
        const id = typeof rawModel.id === "string" ? rawModel.id : rawID
        const type = typeof rawModel.type === "string" ? rawModel.type : "chat"
        const limit = isRecord(rawModel.limit) ? rawModel.limit : undefined
        const meta = {
          ...(typeof rawModel.name === "string" ? { name: rawModel.name } : {}),
          ...(typeof rawModel.family === "string" ? { family: rawModel.family } : {}),
          type,
          ...(finite(limit?.context) !== undefined ? { context: finite(limit?.context)! } : {}),
          ...(finite(limit?.output) !== undefined ? { output: finite(limit?.output)! } : {}),
        }
        addMetaOnly(catalog, providerID, id, meta)
        if (type !== "chat") continue
        const tiers = parseV1Cost(rawModel.cost)
        if (tiers) catalog.prices.set(modelKey(providerID, id), tiers)
        parsed++
        continue
      }
      const id = typeof rawModel.id === "string" ? rawModel.id : rawID
      const type = typeof rawModel.type === "string" ? rawModel.type : "chat"
      const limit = isRecord(rawModel.limit) ? rawModel.limit : undefined
      const meta = {
        ...(typeof rawModel.name === "string" ? { name: rawModel.name } : {}),
        ...(typeof rawModel.family === "string" ? { family: rawModel.family } : {}),
        type,
        ...(finite(limit?.context) !== undefined ? { context: finite(limit?.context)! } : {}),
        ...(finite(limit?.output) !== undefined ? { output: finite(limit?.output)! } : {}),
      }
      addMetaOnly(catalog, providerID, id, meta)
      if (type !== "chat") continue
      const tiers = parseV2Cost(rawModel.cost)
      const sourceCost = isRecord(rawModel.cost) ? rawModel.cost : undefined
      const multipliers = sourceCost?.multipliers
      // models.dev v2 date-only multipliers price a promotion window for the current UTC day.
      const dated = Array.isArray(multipliers)
        ? multipliers.find(
            (multiplier) =>
              isRecord(multiplier) &&
              isRecord(multiplier.when) &&
              Object.keys(multiplier.when).length === 1 &&
              multiplier.when.date !== undefined &&
              matchesDate(multiplier.when.date, today),
          )
        : undefined
      const effectiveTiers = tiers && isRecord(dated) ? scaleTiers(tiers, dated.factor) : tiers
      if (effectiveTiers) catalog.prices.set(modelKey(providerID, id), effectiveTiers)
      parsed++
      const modes = isRecord(rawModel.experimental) && isRecord(rawModel.experimental.modes) ? rawModel.experimental.modes : undefined
      if (modes) {
        for (const [modeName, rawMode] of Object.entries(modes)) {
          if (!isRecord(rawMode)) continue
          const aliasID = id + "-" + modeName
          addMetaOnly(catalog, providerID, aliasID, { ...meta, modelID: id })
          if (type !== "chat") continue
          let modeTiers: readonly PriceTier[] | undefined = parseV2Cost(rawMode.cost)
          const modeBase = effectiveTiers ?? undefined
          if (!modeTiers && modeBase) {
            const tierName = typeof rawMode.service_tier === "string" ? rawMode.service_tier : modeName
            const factor = modeFactor(multipliers, tierName)
            if (factor !== undefined) modeTiers = scaleTiers(modeBase, factor)
          }
          if (modeTiers) catalog.prices.set(modelKey(providerID, aliasID), modeTiers)
        }
      }
      const serviceTiers = isRecord(rawModel.capabilities) && Array.isArray(rawModel.capabilities.service_tier)
        ? rawModel.capabilities.service_tier
        : []
      if (effectiveTiers) {
        for (const rawTier of serviceTiers) {
          if (typeof rawTier !== "string") continue
          const alias = rawTier === "priority" ? "fast" : rawTier
          const aliasID = id + "-" + alias
          if (catalog.prices.has(modelKey(providerID, aliasID))) continue
          addMetaOnly(catalog, providerID, aliasID, { ...meta, modelID: id })
          if (type !== "chat") continue
          const factor = modeFactor(multipliers, rawTier) ?? modeFactor(multipliers, alias)
          catalog.prices.set(modelKey(providerID, aliasID), factor === undefined ? effectiveTiers : scaleTiers(effectiveTiers, factor))
        }
      }
    }
  }
  if (parsed === 0 && catalog.models.size === 0) return undefined
  return { source, revision, ...catalog }
}

async function decodeCacheBase(base: string): Promise<unknown | undefined> {
  if (base.length > MAX_CACHE_BASE_CHARS) return undefined
  let compressed: Buffer
  try {
    compressed = Buffer.from(base, "base64")
  } catch {
    return undefined
  }
  if (compressed.byteLength === 0 || compressed.byteLength > MAX_COMPRESSED_BYTES) return undefined
  try {
    const compressedBytes = new Uint8Array(compressed.byteLength)
    compressedBytes.set(compressed)
    const reader = new Blob([compressedBytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > MAX_DECOMPRESSED_BYTES) {
        await reader.cancel().catch(() => undefined)
        return undefined
      }
      chunks.push(value)
    }
    if (total === 0) return undefined
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    await yieldTask()
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return undefined
  }
}

function parseJSONValue(value: unknown): unknown {
  if (typeof value !== "string") return value
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

async function loadFileCatalog(file: string): Promise<LocalCatalog | undefined> {
  const resolved = path.resolve(file)
  try {
    const stat = await fsp.stat(resolved)
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_FILE_BYTES) return undefined
    const text = await fsp.readFile(resolved, "utf8")
    await yieldTask()
    const parsed = parseJSONValue(text)
    const revision = `file:${resolved}:${digest(text)}`
    if (Array.isArray(parsed)) {
      const costs = snapshotCosts({ snapshots: parsed })
      return costs ? fromSnapshots(costs.snapshots, [], "file", revision) : undefined
    }
    if (!isRecord(parsed)) return undefined
    if (Array.isArray(parsed.snapshots)) {
      const costs = snapshotCosts(parsed)
      return costs ? fromSnapshots(costs.snapshots, costs.dateCosts, "file", revision) : undefined
    }
    return fromRawCatalog(parsed, "file", revision)
  } catch {
    return undefined
  }
}

async function loadCacheCatalog(options: LoadCatalogOptions): Promise<LocalCatalog | undefined> {
  const env = options.env ?? process.env
  const dbPath = resolveHistoryDBPath(options.dbPath)
  const keys = [CACHE_KEY]
  const source = env.OPENCODE_MODELS_URL
  if (typeof source === "string" && source.length > 0 && source !== DEFAULT_SOURCE) {
    keys.push(`${CACHE_KEY}:${createHash("sha1").update(source).digest("hex")}`)
  }
  const db = await openReadonly(dbPath)
  if (!db) return undefined
  try {
    // Only exact official public cache keys are queried; no other KV rows are enumerated.
    const rows = db.query(
      `SELECT key, value FROM kv WHERE key IN (${keys.map(() => "?").join(",")})`,
      ...keys,
    )
    const candidates = rows.flatMap((row) => {
      if (typeof row.key !== "string") return []
      const value = parseJSONValue(row.value)
      if (!isRecord(value)) return []
      return [{ key: row.key, value, updatedAt: finite(value.updatedAt) ?? 0 }]
    })
    candidates.sort((left, right) => right.updatedAt - left.updatedAt)
    for (const candidate of candidates) {
      const entry = candidate.value
      if (typeof entry.version !== "string") continue
      if (options.appVersion && entry.version !== options.appVersion) continue
      if (typeof entry.base !== "string") continue
      const baseDigest = typeof entry.digest === "string" ? entry.digest : digest(entry.base.slice(0, 4096))
      const decoded = await decodeCacheBase(entry.base)
      await yieldTask()
      if (!isRecord(decoded) && !Array.isArray(decoded)) continue
      const snapshots = Array.isArray(decoded) ? decoded : decoded.snapshots
      if (!Array.isArray(snapshots)) continue
      const shape = snapshotCosts({ snapshots })
      if (!shape) continue
      const dateCosts = Array.isArray(entry.dateCosts) ? entry.dateCosts : []
      const revision = `cache:${candidate.key}:${candidate.updatedAt}:${baseDigest}:${entry.version}:${digest(JSON.stringify(dateCosts))}`
      return fromSnapshots(snapshots, dateCosts, "cache", revision)
    }
    return undefined
  } catch {
    return undefined
  } finally {
    db.close()
  }
}

/**
 * Non-blocking local catalog lookup: the official OPENCODE_MODELS_PATH file
 * (v2 or v1 raw catalog) first when configured, then the official models.dev
 * public KV cache. Corrupt/unavailable entries return undefined so host prices
 * remain authoritative and pending steps retain their evidence.
 */
export async function loadLocalCatalog(options: LoadCatalogOptions = {}): Promise<LocalCatalog | undefined> {
  const env = options.env ?? process.env
  const file = env.OPENCODE_MODELS_PATH
  if (typeof file === "string" && file.length > 0) {
    const fromFile = await loadFileCatalog(file)
    if (fromFile) return fromFile
  }
  return loadCacheCatalog(options)
}
