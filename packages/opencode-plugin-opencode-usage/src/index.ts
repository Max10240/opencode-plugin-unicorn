import fs from "node:fs"
import path from "node:path"
import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { captureFrameEvent, captureFromResponse, responseIdFromNative, type CapturedUsage } from "./capture.js"
import { loadLocalCatalog, modelKey, type CatalogModelMeta, type LocalCatalog } from "./catalog.js"
import {
  SessionCostStore,
  type CostStorageLike,
  type MigrationPlan,
  type ModelRef,
  type RawPendingCapture,
  type SessionCostTotals,
  type StepDetail,
} from "./cost-store.js"
import { openHistoryReader, resolveHistoryDBPath, rowToCostMessage, type HistoryRow, type HistoryReader } from "./history.js"
import { sessionCostEnabled } from "./options.js"
import { OpencodeUsageRpc } from "./rpc.js"
import {
  billedTokens,
  catalogCostWithPrice,
  hasPositivePrice,
  selectedPriceTier,
  subscriptionPriceMap,
  tiersFromLiveCost,
  type BilledTokens,
  type PriceTier,
} from "./session-cost.js"

type ServerContext = Pick<Context, "options" | "rpc" | "session" | "event" | "storage" | "model"> & {
  readonly app?: { readonly version?: string }
}

// The Console gateway (Zen balance and Go subscription) reports per-request
// allowance only in its raw provider response body or WebSocket frames; both
// transports are captured. Official session events price subscription-covered
// model steps transport-independently.
function isGatewayRequest(request: Request): boolean {
  try {
    const url = new URL(request.url)
    const officialHost = url.hostname === "opencode.ai" || url.hostname.endsWith(".opencode.ai")
    return officialHost && (url.pathname.startsWith("/inference/") || url.pathname.startsWith("/zen/"))
  } catch {
    return false
  }
}

const CAPTURE_PROVIDERS = new Set(["opencode-go", "opencode"])
const CATALOG_EVENTS = new Set(["models-dev.refreshed", "model.updated", "provider.updated"])

export default Plugin.define({
  id: "max10240.opencode-usage",
  setup: setupOpencodeUsage,
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function modelRef(value: unknown): ModelRef | undefined {
  if (!isRecord(value) || typeof value.providerID !== "string" || typeof value.id !== "string") return undefined
  return { providerID: value.providerID, id: value.id }
}

function modelMeta(providerID: string, model: Record<string, unknown>, id: string): CatalogModelMeta {
  const limit = isRecord(model.limit) ? model.limit : undefined
  return {
    providerID,
    id,
    ...(typeof model.name === "string" ? { name: model.name } : {}),
    ...(typeof model.family === "string" ? { family: model.family } : {}),
    ...(typeof model.modelID === "string" ? { modelID: model.modelID } : {}),
    ...(typeof model.resolvedModel === "string" ? { resolvedModel: model.resolvedModel } : {}),
    ...(typeof model.type === "string" ? { type: model.type } : {}),
    ...(typeof limit?.context === "number" ? { context: limit.context } : {}),
    ...(typeof limit?.output === "number" ? { output: limit.output } : {}),
  }
}

function modelMap(value: unknown): Array<Record<string, unknown>> {
  if (value instanceof Map) return [...value.values()].filter(isRecord)
  if (Array.isArray(value)) return value.filter(isRecord)
  return []
}

function normalizeName(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined
  const normalized = value.trim().toLowerCase().replace(/\s+/g, " ")
  return normalized.length > 0 ? normalized : undefined
}

function stemName(value: string | undefined): string | undefined {
  const normalized = normalizeName(value)
  if (!normalized) return undefined
  return normalized.replace(/\s*\(1m context\)\s*$/, "").replace(/\s*\(latest\)\s*$/, "")
}

function isWrapperProvider(providerID: string): boolean {
  return providerID === "claude-agent" || providerID === "google-ai-plan"
}

function excludedProvider(providerID: string): boolean {
  return providerID === "opencode" || providerID === "opencode-go"
}

export async function setupOpencodeUsage(context: ServerContext) {
  if (!sessionCostEnabled(context.options) || !context.rpc) return async () => {}

  const cleanups: Array<() => Promise<void>> = []
  const store = new SessionCostStore(context.storage as unknown as CostStorageLike | undefined)
  const dbPathOption =
    typeof context.options.dbPath === "string" && context.options.dbPath.length > 0 ? context.options.dbPath : undefined

  let disposed = false
  let readerPromise: Promise<HistoryReader | undefined> | undefined
  const getReader = () => {
    if (!readerPromise) {
      readerPromise = openHistoryReader(resolveHistoryDBPath(dbPathOption))
        .then((reader) => {
          if (!reader) readerPromise = undefined
          return reader
        })
        .catch(() => {
          readerPromise = undefined
          return undefined
        })
    }
    return readerPromise
  }
  cleanups.push(async () => {
    const reader = await readerPromise?.catch(() => undefined)
    reader?.close()
  })

  // Host catalog mirrors: official raw provider prices/metadata stay first priority.
  let rawPrices = new Map<string, readonly PriceTier[]>()
  let rawMeta = new Map<string, CatalogModelMeta>()
  let liveCatalogPrices = new Map<string, readonly PriceTier[]>()
  let liveMeta = new Map<string, CatalogModelMeta>()
  let liveZeroCost = new Set<string>()
  // Final model.list view (after every transform, including host zeroing transforms
  // registered after this plugin). Transform editor.list() snapshots alone can be early.
  let finalLiveMeta = new Map<string, CatalogModelMeta>()
  let finalLiveZeroCost = new Set<string>()
  let finalLiveKeys = new Set<string>()
  let finalLiveLoaded = false

  // Local fallback catalogs are loaded lazily and refreshed on official events/file appearance.
  let localCatalog: LocalCatalog | undefined
  let localRevision: string | undefined
  let localChecked = false
  let localLoadGeneration = 0
  let localLoad: Promise<void> | undefined
  let pricingEpoch = 0
  const bumpPricingEpoch = () => {
    pricingEpoch++
  }
  const invalidateLocal = () => {
    localChecked = false
    localLoadGeneration++
    localLoad = undefined
    bumpPricingEpoch()
  }
  const loadLocal = (force = false): Promise<void> => {
    if (force) {
      localLoadGeneration++
      localChecked = false
    }
    if (localChecked) return Promise.resolve()
    if (localLoad && !force) return localLoad
    const generation = localLoadGeneration
    const task = loadLocalCatalog({
      dbPath: dbPathOption,
      env: process.env,
      ...(typeof context.app?.version === "string" ? { appVersion: context.app.version } : {}),
    })
      .then((next) => {
        // An invalidated/stale load must never overwrite a newer generation.
        if (generation !== localLoadGeneration) return
        if (next && next.revision !== localRevision) {
          localRevision = next.revision
          localCatalog = next
          bumpPricingEpoch()
        }
        localChecked = true
      })
      .catch(() => {
        if (generation === localLoadGeneration) localChecked = true
      })
      .finally(() => {
        if (localLoad === task) localLoad = undefined
      })
    localLoad = task
    return task
  }

  let requestCatalogCheck: (() => void) | undefined
  let catalogGeneration = 0
  let finalCatalog: { generation: number; promise: Promise<Map<string, readonly PriceTier[]>> } | undefined
  const invalidateCatalog = () => {
    catalogGeneration++
    finalCatalog = undefined
    finalLiveLoaded = false
    finalLiveMeta = new Map()
    finalLiveZeroCost = new Set()
    finalLiveKeys = new Set()
    bumpPricingEpoch()
  }
  const loadFinalCatalog = async (generation: number): Promise<Map<string, readonly PriceTier[]>> => {
    if (typeof context.model?.list !== "function") return liveCatalogPrices
    try {
      const result: unknown = await context.model.list()
      const models = isRecord(result) && Array.isArray(result.data) ? result.data : result
      if (!Array.isArray(models)) return liveCatalogPrices
      const prices = subscriptionPriceMap(models, rawPrices)
      if (generation === catalogGeneration) {
        liveCatalogPrices = prices
        const nextMeta = new Map<string, CatalogModelMeta>()
        const nextZero = new Set<string>()
        const nextKeys = new Set<string>()
        for (const model of models) {
          if (!isRecord(model) || typeof model.providerID !== "string" || typeof model.id !== "string") continue
          const key = modelKey(model.providerID, model.id)
          nextKeys.add(key)
          nextMeta.set(key, modelMeta(model.providerID, model, model.id))
          if (Array.isArray(model.cost) && model.cost.length === 0) nextZero.add(key)
        }
        finalLiveMeta = nextMeta
        finalLiveZeroCost = nextZero
        finalLiveKeys = nextKeys
        finalLiveLoaded = true
      }
      return prices
    } catch {
      return liveCatalogPrices
    }
  }
  const finalCatalogPrices = async (): Promise<Map<string, readonly PriceTier[]>> => {
    const generation = catalogGeneration
    let entry = finalCatalog
    if (!entry || entry.generation !== generation) {
      entry = { generation, promise: loadFinalCatalog(generation) }
      finalCatalog = entry
    }
    const prices = await entry.promise
    if (generation !== catalogGeneration) return finalCatalogPrices()
    return prices
  }

  if (typeof context.model?.transform === "function") {
    try {
      const registration = await context.model.transform((editor) => {
        invalidateCatalog()
        invalidateLocal()
        const nextPrices = new Map<string, readonly PriceTier[]>()
        const nextMeta = new Map<string, CatalogModelMeta>()
        const nextLiveMeta = new Map<string, CatalogModelMeta>()
        const nextLiveZero = new Set<string>()
        try {
          for (const record of editor.provider.list()) {
            const fallbackProvider = isRecord(record.provider) && typeof record.provider.id === "string" ? record.provider.id : undefined
            for (const model of modelMap(record.models)) {
              const id = typeof model.id === "string" ? model.id : undefined
              const providerID = typeof model.providerID === "string" ? model.providerID : fallbackProvider
              if (!id || !providerID) continue
              const key = modelKey(providerID, id)
              const tiers = tiersFromLiveCost(model.cost)
              if (tiers) nextPrices.set(key, tiers)
              if (!nextMeta.has(key)) nextMeta.set(key, modelMeta(providerID, model, id))
            }
          }
          const live = Array.isArray(editor.list()) ? editor.list() : []
          for (const model of live) {
            if (!isRecord(model) || typeof model.providerID !== "string" || typeof model.id !== "string") continue
            const key = modelKey(model.providerID, model.id)
            nextLiveMeta.set(key, modelMeta(model.providerID, model, model.id))
            if (Array.isArray(model.cost) && model.cost.length === 0) nextLiveZero.add(key)
          }
          rawPrices = nextPrices
          rawMeta = nextMeta
          liveMeta = nextLiveMeta
          liveZeroCost = nextLiveZero
          liveCatalogPrices = subscriptionPriceMap(live, nextPrices)
        } catch {
          return
        }
        requestCatalogCheck?.()
      })
      cleanups.push(async () => {
        await registration.dispose()
      })
      try {
        await context.model.reload?.()
      } catch {
        // The maps fill in on the next host catalog reload.
      }
    } catch {
      // Without a transform host no subscription catalog price is assumed.
    }
  }

  const hasTargetRef = (model: ModelRef): boolean => {
    const key = modelKey(model.providerID, model.id)
    return (
      rawPrices.has(key) ||
      rawMeta.has(key) ||
      finalLiveMeta.has(key) ||
      finalLiveKeys.has(key) ||
      liveMeta.has(key) ||
      localCatalog?.prices.has(key) === true ||
      localCatalog?.models.has(key) === true
    )
  }

  const metaAt = (key: string): CatalogModelMeta | undefined =>
    finalLiveMeta.get(key) ?? rawMeta.get(key) ?? liveMeta.get(key) ?? localCatalog?.models.get(key)

  const allMetaEntries = (): Array<[string, CatalogModelMeta]> => {
    const seen = new Map<string, CatalogModelMeta>()
    for (const source of [finalLiveMeta, rawMeta, liveMeta, localCatalog?.models]) {
      if (!source) continue
      for (const [key, meta] of source) {
        if (!seen.has(key)) seen.set(key, meta)
      }
    }
    return [...seen]
  }

  const uniqueTarget = (keys: string[], originalContext?: number): ModelRef | undefined => {
    const unique = [...new Set(keys)]
    if (unique.length === 1) {
      const [providerID, ...rest] = unique[0]!.split("/")
      if (providerID && rest.length > 0) return { providerID, id: rest.join("/") }
      return undefined
    }
    if (unique.length <= 1 || originalContext === undefined) return undefined
    const matched = unique.filter((key) => {
      const meta = metaAt(key)
      return meta?.context === originalContext
    })
    if (matched.length !== 1) return undefined
    const [providerID, ...rest] = matched[0]!.split("/")
    return providerID && rest.length > 0 ? { providerID, id: rest.join("/") } : undefined
  }

  const resolveTarget = async (model: ModelRef): Promise<{ mapped: boolean; target?: ModelRef }> => {
    if (model.providerID === "google-ai-plan") {
      return { mapped: true, target: { providerID: "google", id: model.id } }
    }
    if (model.providerID !== "claude-agent") {
      return { mapped: true, target: model }
    }

    const originalKey = modelKey(model.providerID, model.id)
    const originalMeta = metaAt(originalKey)
    const explicitIDs = [
      model.id,
      originalMeta?.resolvedModel,
      originalMeta?.modelID && originalMeta.modelID !== model.id ? originalMeta.modelID : undefined,
    ].filter((value): value is string => typeof value === "string" && value.length > 0)
    const variants = [
      ...new Set(
        explicitIDs.flatMap((raw) => {
          const base = raw.replace(/\[1m\]$/i, "")
          return [base, base.replace(/^anthropic\./, ""), base + "@default"]
        }),
      ),
    ]

    const explicit = (): { mapped: boolean; target?: ModelRef } => {
      // Claude Agent's zero-cost subscription source is Anthropic. Never borrow a
      // same-ID model from another vendor whose pricing may differ.
      const keys = variants
        .map((variant) => ({ providerID: "anthropic", id: variant }))
        .filter((candidate) => hasTargetRef(candidate))
        .map((candidate) => modelKey(candidate.providerID, candidate.id))
      const target = uniqueTarget(keys, originalMeta?.context)
      return target ? { mapped: true, target } : { mapped: false }
    }
    const direct = explicit()
    if (direct.mapped) return direct
    if (!localChecked) await loadLocal()
    const afterLocal = explicit()
    if (afterLocal.mapped) return afterLocal

    const family = originalMeta?.family
    const names = [normalizeName(originalMeta?.name), stemName(originalMeta?.name)].filter((item): item is string => item !== undefined)
    if (family && names.length > 0) {
      const match = (restrictProvider?: string) =>
        allMetaEntries()
          .filter(([key, meta]) => {
            if (meta.providerID === "claude-agent" || meta.providerID === "google-ai-plan") return false
            if (restrictProvider && meta.providerID !== restrictProvider) return false
            if (meta.family !== family) return false
            const targetName = normalizeName(meta.name)
            const targetStem = stemName(meta.name)
            return names.some((name) => targetName === name || targetStem === name)
          })
          .map(([key]) => key)
      const anthropic = uniqueTarget(match("anthropic"), originalMeta?.context)
      if (anthropic) return { mapped: true, target: anthropic }
    }
    return { mapped: false }
  }

  type CandidateState = "not" | "unconfirmed" | "confirmed"

  const subscriptionCandidateState = async (model: ModelRef): Promise<CandidateState> => {
    if (excludedProvider(model.providerID)) return "not"
    const key = modelKey(model.providerID, model.id)
    // Always resolve the final transformed model list first. The transform callback's
    // editor.list() can run before a later host zeroing transform (or before a catalog
    // appears), so the final list is authoritative when it contains this model.
    await finalCatalogPrices()
    const finalPresent = finalLiveLoaded && finalLiveKeys.has(key)
    const transformPresent = liveMeta.has(key) || liveZeroCost.has(key)
    const present = finalPresent || transformPresent
    const zero = finalPresent ? finalLiveZeroCost.has(key) : liveZeroCost.has(key)

    if (isWrapperProvider(model.providerID)) {
      // Known plan wrappers are subscription candidates even when the host live list
      // has not exposed the model yet; a present host cost means it is paid/API.
      if (present && !zero) return "not"
      return "confirmed"
    }
    if (model.providerID === "openai") {
      // The official OpenAI/ChatGPT zeroing path confirms a subscription only when
      // the host actually exposes the zeroed live model. Missing host state is kept
      // as an unconfirmed candidate and is never priced as paid API usage.
      if (present) return zero ? "confirmed" : "not"
      return "unconfirmed"
    }
    if (!zero) return "not"
    if (rawPrices.has(key) || liveCatalogPrices.has(key)) return "confirmed"
    if (!localChecked) await loadLocal()
    const local = localCatalog?.prices.get(key)
    return local && local.length > 0 ? "confirmed" : "not"
  }

  interface PriceResolution {
    readonly mapped: boolean
    readonly target?: ModelRef
    readonly tiers?: readonly PriceTier[]
  }

  const resolveMappedPrice = async (model: ModelRef): Promise<PriceResolution> => {
    await finalCatalogPrices()
    const mapping = await resolveTarget(model)
    if (!mapping.mapped || !mapping.target) return { mapped: false }
    const target = mapping.target
    const key = modelKey(target.providerID, target.id)
    let tiers: readonly PriceTier[] | undefined = rawPrices.get(key)
    if (!tiers || tiers.length === 0) {
      tiers = liveCatalogPrices.get(key)
    }
    if (!tiers || tiers.length === 0) {
      if (!localChecked) await loadLocal()
      const local = localCatalog?.prices.get(key)
      if (local && local.length > 0) tiers = local
    }
    return {
      mapped: true,
      target,
      ...(tiers && tiers.length > 0 ? { tiers } : {}),
    }
  }

  // Historical backfill is incremental by completed seq. The first live subscription
  // step.started persists a boundary; official step events price later steps even when
  // HTTP hooks are bypassed or the price arrives later from the local catalog.
  const ensureEstimated = async (sessionID: string, totals: SessionCostTotals): Promise<SessionCostTotals> => {
    if (totals.migration === "required") return totals
    const effectiveSeq = totals.rebuild ? totals.rebuild.estSeq : totals.estSeq
    const effectiveClosed = totals.rebuild ? totals.rebuild.estClosed : totals.estClosed
    if (effectiveClosed) return totals
    const revision = estimateRevision.get(sessionID) ?? 0
    if (checkedRevision.get(sessionID) === revision) return totals
    const reader = await getReader().catch(() => undefined)
    if (!reader) return totals
    let rows: HistoryRow[]
    try {
      rows = await reader.rows(sessionID, effectiveSeq > 0 ? effectiveSeq : undefined)
    } catch {
      return totals
    }
    if (rows.length === 0) {
      checkedRevision.set(sessionID, revision)
      if (totals.liveSince > 0) {
        return store.applyHistoryFold(sessionID, {
          estimated: totals.estimated,
          estimatedDelta: 0,
          estSeq: effectiveSeq,
          estClosed: true,
          details: [],
          pending: [],
        })
      }
      return totals
    }
    let since: number | undefined
    if (effectiveSeq === 0) {
      since = await forkCreationTime(sessionID)
    }
    const details: Array<{
      stepID: string
      seq?: number
      model: ModelRef
      tokens: BilledTokens
      at: number
      target?: ModelRef
      amount: number
      price: PriceTier
      pricedAt: number
    }> = []
    const pending: Array<{
      stepID: string
      seq?: number
      model: ModelRef
      tokens: BilledTokens
      at: number
      confirmed?: boolean
    }> = []
    let delta = 0
    const now = Date.now()
    for (const row of rows) {
      const message = rowToCostMessage(row)
      const completed = message.time?.completed ?? message.time?.created ?? row.timeCreated
      if (since !== undefined && completed < since) continue
      if (totals.liveSince > 0 && completed >= totals.liveSince) continue
      if ((message.cost ?? 0) > 0) continue
      const model = modelRef(message.model)
      if (!model) continue
      const tokens = message.tokens ? billedTokens(message.tokens) : undefined
      if (!tokens) continue
      const state = await subscriptionCandidateState(model)
      if (state === "not") continue
      const resolution = await resolveMappedPrice(model)
      if (state !== "confirmed" || !resolution.mapped || !resolution.tiers) {
        pending.push({
          stepID: row.id,
          seq: row.seq,
          model,
          tokens,
          at: completed,
          ...(state === "unconfirmed" ? { confirmed: false } : {}),
        })
        continue
      }
      const tier = selectedPriceTier(tokens, resolution.tiers)
      if (!tier) continue
      const amount = catalogCostWithPrice(tokens, tier)
      details.push({
        stepID: row.id,
        seq: row.seq,
        model,
        tokens,
        at: completed,
        ...(resolution.target ? { target: resolution.target } : {}),
        amount,
        price: tier,
        pricedAt: now,
      })
      delta += amount
    }
    const maxSeq = rows.reduce((max, row) => Math.max(max, row.seq), effectiveSeq)
    const applied = await store.applyHistoryFold(sessionID, {
      estimated: totals.estimated + delta,
      estimatedDelta: delta,
      estSeq: maxSeq,
      estClosed: totals.liveSince > 0,
      details,
      pending,
    })
    checkedRevision.set(sessionID, revision)
    if (pending.length > 0) {
      pendingSessions.add(sessionID)
      ensureFileWatcher()
      lastSettlementEpoch.set(sessionID, pricingEpoch)
    }
    return applied
  }

  const forkCreationTime = async (sessionID: string): Promise<number | undefined> => {
    if (typeof context.session?.get !== "function") return undefined
    try {
      const raw: unknown = await context.session.get({ sessionID })
      const info = isRecord(raw) && isRecord(raw.data) ? raw.data : raw
      if (isRecord(info) && isRecord(info.fork) && isRecord(info.time) && typeof info.time.created === "number") {
        return info.time.created
      }
    } catch {
      // Fork scoping is best-effort; a missing boundary never affects normal roots.
    }
    return undefined
  }

  const migrateLegacy = async (sessionID: string, totals: SessionCostTotals): Promise<SessionCostTotals> => {
    if (totals.migration !== "required") return totals
    const reader = await getReader().catch(() => undefined)
    if (!reader) return totals
    let rows: HistoryRow[]
    try {
      rows = await reader.rows(sessionID)
    } catch {
      return totals
    }
    if (rows.length === 0 && (totals.estimated > 0 || totals.estSeq > 0 || totals.liveCount > 0 || totals.rebuild !== undefined)) {
      // No usable evidence: keep old derived totals and retry lazily later, never replace with zero.
      return totals
    }
    const markers = await store.stepMarkers(sessionID)
    const legacyIDs = new Set(totals.legacyLiveSteps ?? [])
    const markerIDs = new Set(markers.keys())
    const since = await forkCreationTime(sessionID)
    const plan: {
      estimated: number
      estSeq: number
      estClosed: boolean
      details: Array<{
        stepID: string
        seq?: number
        model: ModelRef
        tokens: BilledTokens
        at: number
        target?: ModelRef
        amount: number
        price: PriceTier
        pricedAt: number
      }>
      pending: Array<{ stepID: string; seq?: number; model: ModelRef; tokens: BilledTokens; at: number; confirmed?: boolean }>
      liveAdds: Array<{
        stepID: string
        model: ModelRef
        tokens: BilledTokens
        at: number
        target?: ModelRef
        amount: number
        price: PriceTier
        pricedAt: number
      }>
      pendingLive: Array<{ stepID: string; model: ModelRef; tokens: BilledTokens; at: number; confirmed?: boolean }>
      legacyMarkers: string[]
    } = {
      estimated: 0,
      estSeq: 0,
      estClosed: totals.liveSince > 0,
      details: [],
      pending: [],
      liveAdds: [],
      pendingLive: [],
      legacyMarkers: [...legacyIDs].filter((id) => !markerIDs.has(id)),
    }
    let maxSeq = 0
    const now = Date.now()
    for (const row of rows) {
      maxSeq = Math.max(maxSeq, row.seq)
      const message = rowToCostMessage(row)
      const completed = message.time?.completed ?? message.time?.created ?? row.timeCreated
      if (since !== undefined && completed < since) continue
      if ((message.cost ?? 0) > 0) continue
      if (markerIDs.has(row.id) || legacyIDs.has(row.id)) continue
      const model = modelRef(message.model)
      if (!model) continue
      const tokens = message.tokens ? billedTokens(message.tokens) : undefined
      if (!tokens) continue
      const livePeriod = totals.liveSince > 0 && completed >= totals.liveSince
      const state = await subscriptionCandidateState(model)
      if (state === "not") continue
      const resolution = await resolveMappedPrice(model)
      if (state === "confirmed" && resolution.mapped && resolution.tiers) {
        const tier = selectedPriceTier(tokens, resolution.tiers)
        if (!tier) continue
        const amount = catalogCostWithPrice(tokens, tier)
        if (livePeriod) {
          plan.liveAdds.push({
            stepID: row.id,
            model,
            tokens,
            at: completed,
            ...(resolution.target ? { target: resolution.target } : {}),
            amount,
            price: tier,
            pricedAt: now,
          })
        } else {
          plan.details.push({
            stepID: row.id,
            seq: row.seq,
            model,
            tokens,
            at: completed,
            ...(resolution.target ? { target: resolution.target } : {}),
            amount,
            price: tier,
            pricedAt: now,
          })
          plan.estimated += amount
        }
      } else if (livePeriod) {
        plan.pendingLive.push({
          stepID: row.id,
          model,
          tokens,
          at: completed,
          ...(state === "unconfirmed" ? { confirmed: false } : {}),
        })
      } else {
        plan.pending.push({
          stepID: row.id,
          seq: row.seq,
          model,
          tokens,
          at: completed,
          ...(state === "unconfirmed" ? { confirmed: false } : {}),
        })
      }
    }
    if (
      plan.details.length === 0 &&
      plan.pending.length === 0 &&
      plan.pendingLive.length === 0 &&
      plan.liveAdds.length === 0 &&
      plan.estimated === 0 &&
      (totals.estimated > 0 || totals.estSeq > 0)
    ) {
      // Rows exist but none provide usable subscription evidence; preserve old derived values.
      return totals
    }
    plan.estSeq = Math.max(maxSeq, 0)
    const next = await store.applyMigration(sessionID, plan as MigrationPlan)
    if (plan.pending.length > 0 || plan.pendingLive.length > 0) {
      pendingSessions.add(sessionID)
      ensureFileWatcher()
      lastSettlementEpoch.set(sessionID, pricingEpoch)
    }
    return next
  }

  const migrationInFlight = new Map<string, Promise<SessionCostTotals>>()
  const ensureMigrated = async (sessionID: string, totals: SessionCostTotals): Promise<SessionCostTotals> => {
    if (totals.migration !== "required") return totals
    const active = migrationInFlight.get(sessionID)
    if (active) return active
    const task = migrateLegacy(sessionID, totals).finally(() => migrationInFlight.delete(sessionID))
    migrationInFlight.set(sessionID, task)
    return task
  }

  // Session revision advances only on official lifecycle events that can add terminal history.
  const estimateRevision = new Map<string, number>()
  const checkedRevision = new Map<string, number>()
  const touchEstimate = (sessionID: string) => {
    estimateRevision.set(sessionID, (estimateRevision.get(sessionID) ?? 0) + 1)
  }

  // Pending settlement is event/file driven, never interval-polled or history-rescanned.
  const pendingSessions = new Set<string>()
  const lastSettlementEpoch = new Map<string, number>()
  const settleLocks = new Map<string, Promise<boolean>>()
  let recoverySettled: Promise<void> = Promise.resolve()
  let settleTimer: ReturnType<typeof setTimeout> | undefined
  let settleRun: Promise<void> | undefined
  let settleAgain = false
  let fileWatcher: fs.FSWatcher | undefined
  let fileWatchDir: string | undefined
  let settleSessionNow: ((sessionID: string) => Promise<boolean>) | undefined
  const closeFileWatcher = () => {
    if (fileWatcher) {
      try {
        fileWatcher.close()
      } catch {
        // Already closed.
      }
      fileWatcher = undefined
    }
    fileWatchDir = undefined
  }

  const settleSessionInner = async (sessionID: string): Promise<boolean> => {
    const attemptEpoch = pricingEpoch
    const records = await store.pendingRecords(sessionID)
    let changed = false
    let remaining = records.length
    for (const record of records) {
      const detail = record.detail
      if (detail.confirmed === false) {
        const state = await subscriptionCandidateState(detail.model)
        if (state === "not") {
          // The host proved this model is paid/non-subscription: drop the unconfirmed evidence
          // without charging it.
          const discarded = await store.discardPending(sessionID, record.key)
          if (discarded.discarded) {
            remaining--
            if (discarded.changed) changed = true
          }
          continue
        }
        if (state !== "confirmed") continue
        const resolution = await resolveMappedPrice(detail.model)
        if (!resolution.mapped || !resolution.tiers) {
          if (await store.confirmPending(sessionID, record.key)) changed = true
          continue
        }
        const tier = selectedPriceTier(detail.tokens, resolution.tiers)
        if (!tier) continue
        const amount = catalogCostWithPrice(detail.tokens, tier)
        const result = await store.settlePending(sessionID, record.key, {
          amount,
          price: tier,
          pricedAt: Date.now(),
          ...(resolution.target ? { target: resolution.target } : {}),
          ...(detail.rebuild ? { rebuild: true } : {}),
          confirmed: true,
        })
        if (result.settled) {
          remaining--
          changed = true
        }
        continue
      }
      // Once host zeroing confirmed a subscription pending step, keep its confirmed usage
      // even if a price source later changes; only a real price settles it.
      const resolution = await resolveMappedPrice(detail.model)
      if (!resolution.mapped || !resolution.tiers) continue
      const tier = selectedPriceTier(detail.tokens, resolution.tiers)
      if (!tier) continue
      const amount = catalogCostWithPrice(detail.tokens, tier)
      const result = await store.settlePending(sessionID, record.key, {
        amount,
        price: tier,
        pricedAt: Date.now(),
        ...(resolution.target ? { target: resolution.target } : {}),
        ...(detail.rebuild ? { rebuild: true } : {}),
      })
      if (result.settled) {
        remaining--
        changed = true
      }
    }
    if (remaining === 0) {
      pendingSessions.delete(sessionID)
      await store.forgetPendingSession(sessionID)
      if (pendingSessions.size === 0) closeFileWatcher()
    }
    lastSettlementEpoch.set(sessionID, attemptEpoch)
    if (changed) await notifyChanged(sessionID)
    return changed
  }
  const settleSession = (sessionID: string): Promise<boolean> => {
    const active = settleLocks.get(sessionID)
    if (active) return active
    const task = settleSessionInner(sessionID).finally(() => {
      if (settleLocks.get(sessionID) === task) settleLocks.delete(sessionID)
    })
    settleLocks.set(sessionID, task)
    return task
  }
  settleSessionNow = settleSession

  const runPendingSettlement = (): Promise<void> => {
    if (disposed) return Promise.resolve()
    if (settleRun) {
      settleAgain = true
      return settleRun
    }
    settleRun = (async () => {
      do {
        settleAgain = false
        if (pendingSessions.size === 0) break
        if (!localChecked) await loadLocal()
        for (const sessionID of [...pendingSessions]) {
          if (disposed) break
          if (lastSettlementEpoch.get(sessionID) === pricingEpoch) continue
          try {
            await settleSession(sessionID)
          } catch {
            // One session's transient store error must not block other pending sessions.
          }
        }
      } while (settleAgain && !disposed)
      if (pendingSessions.size === 0) closeFileWatcher()
    })().finally(() => {
      settleRun = undefined
    })
    return settleRun
  }

  const schedulePendingSettlement = () => {
    if (disposed || settleTimer) return
    settleTimer = setTimeout(() => {
      settleTimer = undefined
      void runPendingSettlement()
    }, 0)
  }

  const ensureFileWatcher = () => {
    if (disposed || fileWatcher) return
    const configured = process.env.OPENCODE_MODELS_PATH
    if (typeof configured !== "string" || configured.length === 0) return
    const targetPath = path.resolve(configured)
    const targetDir = path.dirname(targetPath)
    let watchDir = targetDir
    while (!fs.existsSync(watchDir)) {
      const parent = path.dirname(watchDir)
      if (parent === watchDir) break
      watchDir = parent
    }
    try {
      fileWatcher = fs.watch(watchDir, { persistent: false }, (_event, filename) => {
        if (disposed) return
        const name = filename === null ? undefined : filename.toString()
        if (watchDir === targetDir && name && name !== path.basename(targetPath)) return
        if (watchDir !== targetDir && fs.existsSync(targetDir)) {
          closeFileWatcher()
          ensureFileWatcher()
        }
        invalidateLocal()
        schedulePendingSettlement()
      })
      fileWatchDir = watchDir
    } catch {
      // A host without a watchable directory still settles on official catalog events or RPC.
    }
  }

  requestCatalogCheck = () => {
    invalidateLocal()
    if (pendingSessions.size > 0) schedulePendingSettlement()
  }

  const notifyChanged = async (sessionID: string) => {
    try {
      await registration.events?.emit("changed", { sessionID })
    } catch {
      // The next footer mount still reads the persisted totals.
    }
  }

  interface ActiveRawStep {
    readonly sessionID: string
    readonly messageID: string
    readonly model: ModelRef
    readonly agent?: string
  }
  const activeRawSteps = new Map<string, ActiveRawStep>()
  const rawPendingBySession = new Map<string, Map<string, RawPendingCapture>>()
  const capturedResponseIds = new Map<string, number>()
  const wsRawExchanges = new Map<string, { captured?: CapturedUsage; responseId?: string }>()
  const rawActiveKey = (sessionID: string, messageID: string) => `${sessionID}\u0000${messageID}`
  const wsExchangeKey = (sessionID: string, agent: string | undefined, model: ModelRef, kind: string) =>
    `${sessionID}\u0000${agent ?? ""}\u0000${model.providerID}/${model.id}\u0000${kind}`
  let rawChain: Promise<unknown> = Promise.resolve()
  const enqueueRaw = <T>(run: () => Promise<T> | T): Promise<T> => {
    const next = rawChain.then(run, run)
    rawChain = next.catch(() => undefined)
    return next
  }
  const touchBounded = (map: Map<string, number>, key: string, value: number, limit = 512) => {
    map.delete(key)
    map.set(key, value)
    while (map.size > limit) {
      const first = map.keys().next()
      if (first.done) break
      map.delete(first.value)
    }
  }
  const mergeCapturedUsage = (previous: CapturedUsage | undefined, next: CapturedUsage): CapturedUsage => {
    const cost = next.cost ?? previous?.cost
    const listCost = next.listCost ?? previous?.listCost
    const allowance = next.allowance ?? previous?.allowance
    const billingSource = next.billingSource ?? previous?.billingSource
    const tokens = next.tokens ?? previous?.tokens
    const responseId = next.responseId ?? previous?.responseId
    return {
      ...(cost !== undefined ? { cost } : {}),
      ...(listCost !== undefined ? { listCost } : {}),
      ...(allowance !== undefined ? { allowance } : {}),
      ...(billingSource !== undefined ? { billingSource } : {}),
      ...(tokens !== undefined ? { tokens } : {}),
      ...(responseId !== undefined ? { responseId } : {}),
    }
  }
  const rawReady = (async () => {
    try {
      for (const sessionID of await store.rawPendingSessions()) {
        if (disposed) return
        const entries = await store.rawPending(sessionID)
        if (entries.length === 0) {
          await store.writeRawPending(sessionID, []).catch(() => undefined)
          continue
        }
        const map = new Map<string, RawPendingCapture>()
        for (const entry of entries) map.set(entry.key, entry)
        rawPendingBySession.set(sessionID, map)
      }
    } catch {
      // Missing storage keeps raw capture in memory only.
    }
  })()
  const persistRawSession = async (sessionID: string) => {
    const map = rawPendingBySession.get(sessionID)
    const entries = map ? [...map.values()] : []
    if (!map || entries.length === 0) rawPendingBySession.delete(sessionID)
    await store.writeRawPending(sessionID, entries)
  }
  const upsertRawPending = async (
    sessionID: string,
    key: string,
    base: {
      readonly stepID?: string
      readonly responseId?: string
      readonly kind: string
      readonly agent?: string
      readonly model: ModelRef
      readonly captured: CapturedUsage
      readonly at: number
    },
  ) => {
    let map = rawPendingBySession.get(sessionID)
    if (!map) {
      map = new Map()
      rawPendingBySession.set(sessionID, map)
    }
    const previous = map.get(key)
    const captured = mergeCapturedUsage(previous?.captured, base.captured)
    const responseId = base.responseId ?? captured.responseId ?? previous?.responseId
    const stepID = base.stepID ?? previous?.stepID
    const agent = base.agent ?? previous?.agent
    const entry: RawPendingCapture = {
      key,
      sessionID,
      ...(stepID !== undefined ? { stepID } : {}),
      ...(responseId !== undefined ? { responseId } : {}),
      kind: base.kind,
      ...(agent !== undefined ? { agent } : {}),
      model: base.model,
      captured: responseId !== undefined && captured.responseId === undefined ? { ...captured, responseId } : captured,
      at: previous?.at ?? base.at,
    }
    map.set(key, entry)
    await persistRawSession(sessionID)
  }
  const releaseRawEntry = async (entry: RawPendingCapture, markResponseId?: string): Promise<boolean> => {
    const map = rawPendingBySession.get(entry.sessionID)
    const current = map?.get(entry.key) ?? entry
    if (map) {
      map.delete(entry.key)
      if (map.size === 0) rawPendingBySession.delete(entry.sessionID)
    }
    const responseId = current.responseId ?? current.captured.responseId
    if (responseId && capturedResponseIds.has(responseId)) {
      await persistRawSession(entry.sessionID)
      return false
    }
    const added = await store.add(entry.sessionID, current.captured, current.at).catch(() => false)
    if (responseId) touchBounded(capturedResponseIds, responseId, Date.now())
    if (markResponseId) touchBounded(capturedResponseIds, markResponseId, Date.now())
    await persistRawSession(entry.sessionID)
    if (added && !disposed) await notifyChanged(entry.sessionID)
    return added
  }
  const releaseRawDirect = async (sessionID: string, captured: CapturedUsage, at: number): Promise<boolean> => {
    const responseId = captured.responseId
    if (responseId && capturedResponseIds.has(responseId)) return false
    const added = await store.add(sessionID, captured, at).catch(() => false)
    if (responseId) touchBounded(capturedResponseIds, responseId, Date.now())
    if (added && !disposed) await notifyChanged(sessionID)
    return added
  }
  const matchActiveRaw = (
    sessionID: string,
    model: ModelRef,
    agent: string | undefined,
  ): { kind: "unique"; step: ActiveRawStep } | { kind: "ambiguous" } | { kind: "none" } => {
    const matches: ActiveRawStep[] = []
    for (const step of activeRawSteps.values()) {
      if (step.sessionID !== sessionID) continue
      if (step.model.providerID !== model.providerID || step.model.id !== model.id) continue
      if (agent !== undefined && step.agent !== undefined && agent !== step.agent) continue
      matches.push(step)
    }
    if (matches.length === 1) return { kind: "unique", step: matches[0]! }
    if (matches.length > 1) return { kind: "ambiguous" }
    return { kind: "none" }
  }
  const holdRawIfCorrelated = async (input: {
    readonly sessionID: string
    readonly agent?: string
    readonly model: ModelRef
    readonly kind: string
    readonly captured: CapturedUsage
    readonly at: number
  }): Promise<boolean> => {
    if (input.kind !== "primary") return false
    const match = matchActiveRaw(input.sessionID, input.model, input.agent)
    const responseId = input.captured.responseId
    if (match.kind === "unique") {
      const step = match.step
      await upsertRawPending(input.sessionID, `step:${step.messageID}`, {
        stepID: step.messageID,
        ...(responseId !== undefined ? { responseId } : {}),
        kind: input.kind,
        ...(input.agent ?? step.agent ? { agent: input.agent ?? step.agent } : {}),
        model: input.model,
        captured: input.captured,
        at: input.at,
      })
      return true
    }
    if (match.kind === "ambiguous" && responseId !== undefined) {
      await upsertRawPending(input.sessionID, `resp:${responseId}`, {
        responseId,
        kind: input.kind,
        ...(input.agent !== undefined ? { agent: input.agent } : {}),
        model: input.model,
        captured: input.captured,
        at: input.at,
      })
      return true
    }
    return false
  }
  const handleHttpRaw = async (
    event: {
      readonly sessionID: string
      readonly agent?: string
      readonly kind?: string
      readonly model?: unknown
    },
    captured: CapturedUsage,
  ) => {
    await rawReady
    if (disposed) return
    const model = modelRef(event.model)
    if (!model) return
    if (captured.responseId && capturedResponseIds.has(captured.responseId)) return
    const kind = typeof event.kind === "string" ? event.kind : "primary"
    const at = Date.now()
    if (
      await holdRawIfCorrelated({
        sessionID: event.sessionID,
        ...(event.agent !== undefined ? { agent: event.agent } : {}),
        model,
        kind,
        captured,
        at,
      })
    ) {
      return
    }
    await releaseRawDirect(event.sessionID, captured, at)
  }
  const handleWsRaw = async (event: {
    readonly sessionID: string
    readonly agent?: string
    readonly kind?: string
    readonly model?: unknown
    readonly frame: string
  }) => {
    await rawReady
    if (disposed) return
    const model = modelRef(event.model)
    if (!model) return
    const kind = typeof event.kind === "string" ? event.kind : "primary"
    const agent = event.agent
    const info = captureFrameEvent(event.frame)
    if (!info) return
    const key = wsExchangeKey(event.sessionID, agent, model, kind)
    if (info.created) {
      wsRawExchanges.set(key, { ...(info.responseId !== undefined ? { responseId: info.responseId } : {}) })
      return
    }
    if (!info.usage && !info.terminal) return
    const incoming = info.usage
    let exchange = wsRawExchanges.get(key)
    if (exchange && incoming?.responseId && exchange.responseId && exchange.responseId !== incoming.responseId) {
      exchange = undefined
    }
    if (!exchange && !incoming) return
    if (incoming) {
      exchange = exchange ?? {}
      exchange.captured = mergeCapturedUsage(exchange.captured, incoming)
      exchange.responseId = incoming.responseId ?? info.responseId ?? exchange.responseId
      if (exchange.responseId && exchange.captured && !exchange.captured.responseId) {
        exchange.captured = { ...exchange.captured, responseId: exchange.responseId }
      }
      wsRawExchanges.set(key, exchange)
    }
    const usage = exchange?.captured ?? incoming
    if (!usage) {
      if (info.terminal) wsRawExchanges.delete(key)
      return
    }
    const at = Date.now()
    if (!info.terminal) {
      if (usage.responseId && capturedResponseIds.has(usage.responseId)) return
      await holdRawIfCorrelated({
        sessionID: event.sessionID,
        ...(agent !== undefined ? { agent } : {}),
        model,
        kind,
        captured: usage,
        at,
      })
      return
    }
    wsRawExchanges.delete(key)
    if (usage.responseId && capturedResponseIds.has(usage.responseId)) return
    if (
      await holdRawIfCorrelated({
        sessionID: event.sessionID,
        ...(agent !== undefined ? { agent } : {}),
        model,
        kind,
        captured: usage,
        at,
      })
    ) {
      return
    }
    await releaseRawDirect(event.sessionID, usage, at)
  }
  const handleStepRawTerminal = async (sessionID: string, messageID: string | undefined, data: Record<string, unknown>) => {
    await rawReady
    if (messageID) activeRawSteps.delete(rawActiveKey(sessionID, messageID))
    const map = rawPendingBySession.get(sessionID)
    if (!map || map.size === 0) return
    const terminalResponseId = responseIdFromNative(data.native)
    for (const entry of [...map.values()]) {
      const entryResponseId = entry.responseId ?? entry.captured.responseId
      const byResponse =
        terminalResponseId !== undefined && entryResponseId !== undefined && entryResponseId === terminalResponseId
      const byStep = messageID !== undefined && entry.stepID === messageID
      if (!byResponse && !byStep) continue
      if (byStep && !byResponse && terminalResponseId && entryResponseId && entryResponseId !== terminalResponseId) {
        // The raw response id does not match this step's official native id. Never attach it
        // to this step or mark the step id as captured; release the raw capture as uncorrelated.
        await releaseRawEntry(entry, entryResponseId)
        continue
      }
      await releaseRawEntry(entry, terminalResponseId ?? entryResponseId)
    }
  }
  const recoverRawAfterRestart = async () => {
    await rawReady
    if (disposed || rawPendingBySession.size === 0) return
    const reader = await getReader().catch(() => undefined)
    if (!reader) return
    for (const sessionID of [...rawPendingBySession.keys()]) {
      if (disposed) return
      if (reader.terminalResponseIds === undefined) continue
      const terminal = await reader.terminalResponseIds(sessionID).catch(() => [])
      if (terminal.length === 0) continue
      await enqueueRaw(async () => {
        const current = rawPendingBySession.get(sessionID)
        if (!current) return
        for (const entry of [...current.values()]) {
          const entryResponseId = entry.responseId ?? entry.captured.responseId
          const match = terminal.find(
            (row) => (entryResponseId !== undefined && row.responseId === entryResponseId) || (entry.stepID !== undefined && row.id === entry.stepID),
          )
          if (!match) continue
          if (match.responseId && entryResponseId && match.responseId !== entryResponseId) continue
          await releaseRawEntry(entry, match.responseId ?? entryResponseId)
        }
      })
    }
  }

  const registration = await context.rpc.register(OpencodeUsageRpc, {
    sessionCost: async (input: unknown) => {
      const empty = {
        allowance: 0,
        allowanceCount: 0,
        listCost: 0,
        listCostCount: 0,
        liveCost: 0,
        liveCount: 0,
        estimated: 0,
        pendingCount: 0,
        firstCapturedAt: 0,
      }
      const sessionID = isRecord(input) && typeof input.sessionID === "string" ? input.sessionID : ""
      if (!sessionID) return empty
      let totals = await store.totalsFor(sessionID)
      const picked = (full: SessionCostTotals) => ({
        allowance: full.allowance,
        allowanceCount: full.allowanceCount,
        listCost: full.listCost,
        listCostCount: full.listCostCount,
        liveCost: full.liveCost,
        liveCount: full.liveCount,
        estimated: full.estimated,
        pendingCount: full.pendingCount,
        firstCapturedAt: full.firstCapturedAt,
      })
      try {
        totals = await ensureMigrated(sessionID, totals)
        await recoverySettled.catch(() => undefined)
        if (
          (totals.pendingCount > 0 || (totals.rebuild?.pending ?? 0) > 0 || pendingSessions.has(sessionID)) &&
          lastSettlementEpoch.get(sessionID) !== pricingEpoch
        ) {
          pendingSessions.add(sessionID)
          ensureFileWatcher()
          if (settleSessionNow) await settleSessionNow(sessionID)
          totals = await store.totalsFor(sessionID)
        }
        totals = await ensureEstimated(sessionID, totals)
        return picked(totals)
      } catch {
        return picked(totals)
      }
    },
  })
  cleanups.push(async () => {
    await registration.dispose()
  })
  void recoverRawAfterRestart().catch(() => undefined)

  if (typeof context.session?.hook === "function") {
    try {
      const hook = await context.session.hook("http.response", (event) => {
        try {
          // Go plan allowance is only present in raw gateway payloads. Subscription
          // models are priced by official step events, not here, so HTTP and event
          // paths can never count the same step twice.
          const gateway = isGatewayRequest(event.request)
          if (!gateway && !CAPTURE_PROVIDERS.has(event.model.providerID)) return
          const clone = event.response.clone()
          void captureFromResponse(clone)
            .then((captured) => {
              if (!captured) return
              return enqueueRaw(() =>
                handleHttpRaw(
                  {
                    sessionID: event.sessionID,
                    ...(typeof event.agent === "string" ? { agent: event.agent } : {}),
                    kind: event.kind,
                    model: event.model,
                  },
                  captured,
                ),
              )
            })
            .catch(() => undefined)
        } catch {
          // Capture is best-effort and must never disturb the provider response.
        }
      })
      cleanups.push(async () => {
        await hook.dispose()
      })
    } catch {
      // A host without http.response hooks simply has no raw Go quota capture.
    }
  }

  if (typeof context.session?.hook === "function") {
    try {
      // Go models default to WebSocket transport, which bypasses http.response.
      // Inbound frames carry the same gateway usage object; inspect them without
      // modifying or retaining the frame.
      const hook = await context.session.hook("experimental.ws.receive", (event) => {
        try {
          if (!CAPTURE_PROVIDERS.has(event.model.providerID)) return
          void enqueueRaw(() =>
            handleWsRaw({
              sessionID: event.sessionID,
              ...(typeof event.agent === "string" ? { agent: event.agent } : {}),
              ...(typeof event.kind === "string" ? { kind: event.kind } : {}),
              model: event.model,
              frame: event.frame,
            }),
          ).catch(() => undefined)
        } catch {
          // Capture is best-effort and must never disturb the WebSocket frame.
        }
      })
      cleanups.push(async () => {
        await hook.dispose()
      })
    } catch {
      // A host without experimental.ws.receive hooks only captures raw Go quota over HTTP.
    }
  }

  if (typeof context.event?.subscribe === "function") {
    const controller = new AbortController()
    const stepModels = new Map<string, ModelRef>()
    const key = (sessionID: string, messageID: string) => `${sessionID}\u0000${messageID}`
    void (async () => {
      try {
        for await (const event of context.event.subscribe({
          signal: controller.signal,
          types: [
            "session.deleted",
            "session.step.started",
            "session.step.ended",
            "session.step.failed",
            "models-dev.refreshed",
            "model.updated",
            "provider.updated",
          ],
        })) {
          try {
            if (CATALOG_EVENTS.has(event.type)) {
              // Official catalog refresh events invalidate both the final host view
              // and any local fallback snapshot before pending settlement.
              invalidateCatalog()
              requestCatalogCheck?.()
              continue
            }
            const raw: unknown = (event as { data?: unknown }).data
            const data: Record<string, unknown> = isRecord(raw) ? raw : {}
            const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
            if (!sessionID) continue
            if (event.type === "session.deleted") {
              stepModels.forEach((_model, entry) => {
                if (entry.startsWith(`${sessionID}\u0000`)) stepModels.delete(entry)
              })
              await enqueueRaw(() => {
                for (const [entry, step] of activeRawSteps) {
                  if (step.sessionID === sessionID) activeRawSteps.delete(entry)
                }
                rawPendingBySession.delete(sessionID)
                for (const key of [...wsRawExchanges.keys()]) {
                  if (key.startsWith(`${sessionID}\u0000`)) wsRawExchanges.delete(key)
                }
              })
              estimateRevision.delete(sessionID)
              checkedRevision.delete(sessionID)
              pendingSessions.delete(sessionID)
              lastSettlementEpoch.delete(sessionID)
              if (pendingSessions.size === 0) closeFileWatcher()
              await store.removeSession(sessionID)
              continue
            }
            const messageID = typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined
            if (event.type === "session.step.ended" || event.type === "session.step.failed") {
              await enqueueRaw(() => handleStepRawTerminal(sessionID, messageID, data))
            }
            if (event.type === "session.step.started") {
              touchEstimate(sessionID)
              const model = modelRef(data.model)
              if (!model || !messageID) continue
              stepModels.set(key(sessionID, messageID), model)
              await enqueueRaw(async () => {
                await rawReady
                activeRawSteps.set(rawActiveKey(sessionID, messageID), {
                  sessionID,
                  messageID,
                  model,
                  ...(typeof data.agent === "string" ? { agent: data.agent } : {}),
                })
              })
              if ((await subscriptionCandidateState(model)) === "not") continue
              const observed =
                typeof event.created === "number"
                  ? event.created
                  : typeof data.started === "number"
                    ? data.started
                    : Date.now()
              await store.markLiveBoundary(sessionID, observed)
              continue
            }
            if (!messageID) continue
            touchEstimate(sessionID)
            const entryKey = key(sessionID, messageID)
            let model = stepModels.get(entryKey)
            stepModels.delete(entryKey)
            if (await store.hasStep(sessionID, messageID)) continue
            if (!model) {
              // A server restart or activation after step.started can miss the live map.
              // The durable row already exists when step.ended arrives.
              const reader = await getReader().catch(() => undefined)
              model = await reader?.model(sessionID, messageID)
            }
            if (!model) continue
            if (event.type === "session.step.failed" && !isRecord(data.tokens)) continue
            const tokens = isRecord(data.tokens)
              ? billedTokens(data.tokens as NonNullable<Parameters<typeof billedTokens>[0]>)
              : undefined
            if (!tokens) continue
            const at = typeof event.created === "number" ? event.created : Date.now()
            const state = await subscriptionCandidateState(model)
            if (state === "not") continue
            const resolution = await resolveMappedPrice(model)
            if (state !== "confirmed" || !resolution.mapped || !resolution.tiers) {
              const pending: StepDetail = {
                v: 4,
                source: "live",
                stepID: messageID,
                state: "pending",
                model,
                tokens,
                at,
                ...(resolution.target ? { target: resolution.target } : {}),
                ...(state === "unconfirmed" ? { confirmed: false } : {}),
              }
              if (await store.addLivePending(sessionID, pending)) {
                pendingSessions.add(sessionID)
                ensureFileWatcher()
                lastSettlementEpoch.set(sessionID, pricingEpoch)
                if (state === "confirmed") await notifyChanged(sessionID)
              }
              continue
            }
            const tier = selectedPriceTier(tokens, resolution.tiers)
            if (!tier) continue
            const cost = catalogCostWithPrice(tokens, tier)
            const detail: StepDetail = {
              v: 4,
              source: "live",
              stepID: messageID,
              state: "settled",
              model,
              tokens,
              at,
              ...(resolution.target ? { target: resolution.target } : {}),
              amount: cost,
              price: tier,
              pricedAt: Date.now(),
            }
            if (await store.addLive(sessionID, cost, at, messageID, detail)) {
              lastSettlementEpoch.set(sessionID, pricingEpoch)
              await notifyChanged(sessionID)
            }
          } catch {
            // One event's storage/read error must not silently end the subscription;
            // later official lifecycle events still need transport-independent pricing.
          }
        }
      } catch {
        // The subscription ends on cleanup.
      }
    })()
    cleanups.push(async () => {
      controller.abort()
    })
  }

  const recoverPending = async () => {
    const sessions = await store.pendingSessionIDs().catch(() => [])
    if (disposed) return
    for (const sessionID of sessions) pendingSessions.add(sessionID)
    if (pendingSessions.size === 0) return
    ensureFileWatcher()
    schedulePendingSettlement()
  }
  recoverySettled = recoverPending()

  cleanups.push(async () => {
    disposed = true
    if (settleTimer) {
      clearTimeout(settleTimer)
      settleTimer = undefined
    }
    closeFileWatcher()
  })

  return async () => {
    for (const cleanup of cleanups.toReversed()) await cleanup()
  }
}
