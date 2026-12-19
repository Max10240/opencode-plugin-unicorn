import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { captureFromResponse } from "./capture.js"
import { SessionCostStore, ZERO_TOTALS, type CostStorageLike } from "./cost-store.js"
import { sessionCostEnabled, usageEnabled } from "./options.js"
import { OpencodeGoUsageRpc } from "./rpc.js"
import { INTEGRATION_ID, listAccountRefs, listAccountUsage, type UsageSource } from "./usage.js"

type ServerContext = Pick<Context, "options" | "rpc" | "integration" | "session" | "event" | "storage">
type ResolveConnection = Parameters<NonNullable<ServerContext["integration"]>["connection"]["resolve"]>[0]

// The Console gateway (Zen balance and Go subscription) reports per-request
// list_cost/allowance in its usage payload; capturing those server-reported
// fields at request time is the only source that stays exact when prices,
// peak windows, or per-model limits change later.
const CAPTURE_PROVIDERS = ["opencode-go", "opencode"] as const

export default Plugin.define({
  id: "max10240.opencode-go-usage",
  setup: setupOpencodeGoUsage,
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export async function setupOpencodeGoUsage(context: ServerContext) {
  const usageOn = usageEnabled(context.options)
  const costOn = sessionCostEnabled(context.options)
  if ((!usageOn && !costOn) || !context.rpc) return async () => {}

  const cleanups: Array<() => Promise<void>> = []
  const source: UsageSource | undefined = context.integration
    ? {
        get: (input) => context.integration!.get(input).then((output) => output.data),
        active: () => context.integration!.connection.active(INTEGRATION_ID),
        resolve: (connection) => context.integration!.connection.resolve(connection as ResolveConnection),
      }
    : undefined
  const store = new SessionCostStore(context.storage as unknown as CostStorageLike | undefined)

  const registration = await context.rpc.register(OpencodeGoUsageRpc, {
    accounts: async () => {
      if (!usageOn || !source) return { accounts: [] }
      try {
        return { accounts: await listAccountRefs(source) }
      } catch {
        return { accounts: [] }
      }
    },
    list: async () => {
      if (!usageOn || !source) return { accounts: [] }
      return { accounts: await listAccountUsage(source) }
    },
    sessionCost: async (input: unknown) => {
      const sessionID = isRecord(input) && typeof input.sessionID === "string" ? input.sessionID : ""
      return costOn && sessionID ? await store.totalsFor(sessionID) : { ...ZERO_TOTALS }
    },
  })
  cleanups.push(async () => {
    await registration.dispose()
  })

  if (costOn && typeof context.session?.hook === "function") {
    for (const providerID of CAPTURE_PROVIDERS) {
      try {
        const hook = await context.session.hook(
          "http.response",
          (event) => {
            try {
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
          },
          { providerID },
        )
        cleanups.push(async () => {
          await hook.dispose()
        })
      } catch {
        // A host without scoped http.response hooks simply has no captured totals.
      }
    }
  }

  if (costOn && typeof context.event?.subscribe === "function") {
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
