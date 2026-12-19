import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { captureFromResponse } from "./capture.js"
import { SessionCostStore, type SessionCostTotals, type CostStorageLike } from "./cost-store.js"
import { openHistoryReader, resolveHistoryDBPath, rowToCostMessage, type HistoryReader } from "./history.js"
import { sessionCostEnabled } from "./options.js"
import { OpencodeUsageRpc } from "./rpc.js"
import { estimateSessionCostDetailed, livePriceMap, type PriceResolver, type PriceTier } from "./session-cost.js"

type ServerContext = Pick<Context, "options" | "rpc" | "session" | "event" | "storage" | "model">

// The Console gateway (Zen balance and Go subscription) reports per-request
// list_cost/allowance in its usage payload; capturing those server-reported
// fields at request time is the only source that stays exact when prices,
// peak windows, or per-model limits change later. The hook is unscoped
// because the resolved model ref may carry the canonical maker provider
// (e.g. deepseek) rather than opencode-go; gateway requests are recognized
// by URL instead, before any response cloning happens.
function isGatewayRequest(request: Request): boolean {
  try {
    const url = new URL(request.url)
    return url.hostname.endsWith("opencode.ai") && (url.pathname.startsWith("/inference/") || url.pathname.startsWith("/zen/"))
  } catch {
    return false
  }
}

const CAPTURE_PROVIDERS = new Set(["opencode-go", "opencode"])

export default Plugin.define({
  id: "max10240.opencode-usage",
  setup: setupOpencodeUsage,
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export async function setupOpencodeUsage(context: ServerContext) {
  if (!sessionCostEnabled(context.options) || !context.rpc) return async () => {}

  const cleanups: Array<() => Promise<void>> = []
  const store = new SessionCostStore(context.storage as unknown as CostStorageLike | undefined)

  // Pre-transform provider catalog snapshot: subscription logins zero the
  // live model prices (e.g. ChatGPT), but the immutable provider inputs
  // still carry the original prices. The host re-runs this transform on
  // every catalog reload, so the snapshot tracks the host's own freshness
  // with no fetching or TTL logic of our own.
  let snapshotPrices = new Map<string, readonly PriceTier[]>()
  if (typeof context.model?.transform === "function") {
    try {
      const registration = await context.model.transform((editor) => {
        const next = new Map<string, readonly PriceTier[]>()
        try {
          for (const record of editor.provider.list()) {
            for (const [priceKey, tiers] of livePriceMap([...record.models.values()])) next.set(priceKey, tiers)
          }
        } catch {
          return
        }
        snapshotPrices = next
      })
      cleanups.push(async () => {
        await registration.dispose()
      })
      try {
        await context.model.reload?.()
      } catch {
        // The snapshot fills in on the next host catalog reload.
      }
    } catch {
      // Without a transform host the live list alone prices estimates.
    }
  }

  // Estimates are computed server-side from the complete stored history, so
  // they never depend on which transcript pages the TUI has loaded. The
  // first read for a session establishes a baseline over all rows; later
  // reads fold in only rows after the persisted seq high-water mark.
  const dbPathOption = typeof context.options.dbPath === "string" && context.options.dbPath.length > 0 ? context.options.dbPath : undefined
  let readerPromise: Promise<HistoryReader | undefined> | undefined
  const getReader = () => {
    if (!readerPromise) readerPromise = openHistoryReader(resolveHistoryDBPath(dbPathOption)).catch(() => undefined)
    return readerPromise
  }
  cleanups.push(async () => {
    const reader = await readerPromise?.catch(() => undefined)
    reader?.close()
  })
  const ensureEstimated = async (sessionID: string, totals: SessionCostTotals): Promise<SessionCostTotals> => {
    const baselined = totals.estSeq > 0
    const reader = await getReader().catch(() => undefined)
    if (!reader) return totals
    const rows = await reader.rows(sessionID, baselined ? totals.estSeq : undefined)
    if (rows.length === 0) return totals
    let forkBoundary: { type: "before" | "through"; messageID: string } | undefined
    let revertMessageID: string | undefined
    if (!baselined && typeof context.session?.get === "function") {
      try {
        const raw: unknown = await context.session.get({ sessionID })
        const info = isRecord(raw) && isRecord(raw.data) ? raw.data : raw
        if (isRecord(info)) {
          const fork = isRecord(info.fork) ? info.fork : undefined
          const boundary = fork && isRecord(fork.boundary) ? fork.boundary : undefined
          if (boundary && typeof boundary.messageID === "string") {
            forkBoundary = { type: boundary.type === "before" ? "before" : "through", messageID: boundary.messageID }
          }
          const revert = isRecord(info.revert) ? info.revert : undefined
          if (revert && typeof revert.messageID === "string") revertMessageID = revert.messageID
        }
      } catch {
        // Fork/revert slicing is best-effort for the baseline estimate.
      }
    }
    const messages = rows.map(rowToCostMessage)
    let live = new Map<string, readonly import("./session-cost.js").PriceTier[]>()
    try {
      if (typeof context.model?.list === "function") {
        const result: unknown = await context.model.list()
        const models = isRecord(result) && Array.isArray(result.data) ? result.data : result
        if (Array.isArray(models)) live = livePriceMap(models)
      }
    } catch {
      // Fall through to the catalog fallback below.
    }
    const resolvePrice: PriceResolver = (providerID, modelID) =>
      live.get(`${providerID}/${modelID}`) ?? snapshotPrices.get(`${providerID}/${modelID}`)
    const capturedCount = baselined ? Math.max(0, totals.count - totals.estCapturedCount) : totals.count
    const detail = estimateSessionCostDetailed(messages, { revertMessageID, forkBoundary, capturedCount, resolvePrice })
    // Never advance the history high-water mark past messages whose price
    // could not be resolved: a later read (once prices exist) must still
    // be able to price them instead of permanently counting them as zero.
    if (detail.unresolved) return totals
    return store.applyEstimated(sessionID, (baselined ? totals.estimated : 0) + detail.amount, rows[rows.length - 1]!.seq, totals.count)
  }

  const registration = await context.rpc.register(OpencodeUsageRpc, {
    sessionCost: async (input: unknown) => {
      const sessionID = isRecord(input) && typeof input.sessionID === "string" ? input.sessionID : ""
      if (!sessionID) return { allowance: 0, listCost: 0, cost: 0, count: 0, estimated: 0, firstCapturedAt: 0 }
      const totals = await store.totalsFor(sessionID)
      const picked = (full: SessionCostTotals) => ({
        allowance: full.allowance,
        listCost: full.listCost,
        cost: full.cost,
        count: full.count,
        estimated: full.estimated,
        firstCapturedAt: full.firstCapturedAt,
      })
      try {
        return picked(await ensureEstimated(sessionID, totals))
      } catch {
        return picked(totals)
      }
    },
  })
  cleanups.push(async () => {
    await registration.dispose()
  })

  if (typeof context.session?.hook === "function") {
    try {
      const hook = await context.session.hook("http.response", (event) => {
        try {
          if (!isGatewayRequest(event.request) && !CAPTURE_PROVIDERS.has(event.model.providerID)) return
          const clone = event.response.clone()
          void captureFromResponse(clone)
            .then(async (captured) => {
              if (!captured) return
              if (captured.allowance === undefined && captured.listCost === undefined && captured.cost === undefined) return
              await store.add(event.sessionID, captured, Date.now(), event.kind)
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
      // A host without http.response hooks simply has no captured totals.
    }
  }

  if (typeof context.event?.subscribe === "function") {
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of context.event.subscribe({ signal: controller.signal, types: ["session.deleted"] })) {
          const sessionID = (event.data as { sessionID?: string } | undefined)?.sessionID
          if (sessionID) await store.removeSession(sessionID)
        }
      } catch {
        // The subscription ends on cleanup; nothing else to do.
      }
    })()
    cleanups.push(async () => {
      controller.abort()
    })
  }

  return async () => {
    for (const cleanup of cleanups.toReversed()) await cleanup()
  }
}
