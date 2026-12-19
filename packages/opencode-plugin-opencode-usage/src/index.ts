import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { captureFromResponse } from "./capture.js"
import { SessionCostStore, ZERO_TOTALS, type CostStorageLike } from "./cost-store.js"
import { sessionCostEnabled } from "./options.js"
import { OpencodeUsageRpc } from "./rpc.js"

type ServerContext = Pick<Context, "options" | "rpc" | "session" | "event" | "storage">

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

  const registration = await context.rpc.register(OpencodeUsageRpc, {
    sessionCost: async (input: unknown) => {
      const sessionID = isRecord(input) && typeof input.sessionID === "string" ? input.sessionID : ""
      return sessionID ? await store.totalsFor(sessionID) : { ...ZERO_TOTALS }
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
