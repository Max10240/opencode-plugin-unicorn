import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js"
import { ZERO_TOTALS, type SessionCostTotals } from "./cost-store.js"
import { sessionCostEnabled } from "./options.js"
import { OpencodeUsageRpc } from "./rpc.js"
import { estimateSessionCost, livePriceMap, loadFallbackPrices, mapPriceResolver, type CostMessage, type PriceResolver } from "./session-cost.js"

export default Plugin.define({
  id: "max10240.opencode-usage.tui",
  setup: setupOpencodeUsageTui,
})

export function setupOpencodeUsageTui(context: Context) {
  if (!sessionCostEnabled(context.options)) return () => {}
  const cleanup = setupSessionCostTui(context)
  return cleanup ?? (() => {})
}
const sessionMoney = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
})

/** Registers the per-session cost footer slot. Returns the slot disposal, if any. */
export function setupSessionCostTui(context: Context) {
  try {
    const dispose = context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => <SessionCostFooter context={context} sessionID={input.sessionID} />,
    })
    return typeof dispose === "function" ? dispose : undefined
  } catch {
    return undefined
  }
}

export function SessionCostFooter(props: { context: Context; sessionID?: string }) {
  const context = props.context
  const sessionID = createMemo(() => {
    if (props.sessionID) return props.sessionID
    const route = context.ui.router?.current?.() as { type?: string; sessionID?: string } | undefined
    return route?.type === "session" ? route.sessionID : undefined
  })
  const session = createMemo(() => {
    const id = sessionID()
    return id ? context.data.session.get(id) : undefined
  })
  const official = createMemo(() => {
    const id = sessionID()
    return id ? context.data.session.cost(id) : 0
  })
  const messages = createMemo<readonly CostMessage[]>(() => {
    const id = sessionID()
    if (!id) return []
    return (context.data.session.message.list(id) ?? []) as unknown as CostMessage[]
  })
  const [captured, setCaptured] = createSignal<SessionCostTotals>({ ...ZERO_TOTALS })

  createEffect(() => {
    const id = sessionID()
    void messages().length
    if (!id) {
      setCaptured({ ...ZERO_TOTALS })
      return
    }
    const info = session()
    const ids =
      !info?.parentID && !info?.fork
        ? (context.data.session.family?.(id) ?? [id])
        : [id]
    const rpc = (context.client?.rpc as ((definition: unknown) => Record<string, unknown> | undefined) | undefined)?.(
      OpencodeUsageRpc,
    ) as
      | { sessionCost?: (input: { sessionID: string }) => Promise<Partial<SessionCostTotals> | undefined> }
      | undefined
    if (!rpc?.sessionCost) {
      setCaptured({ ...ZERO_TOTALS })
      return
    }
    let alive = true
    onCleanup(() => {
      alive = false
    })
    void Promise.all(
      ids.map((sid) =>
        rpc.sessionCost!({ sessionID: sid }).catch(() => undefined),
      ),
    ).then((results) => {
      if (!alive) return
      let allowance = 0
      let listCost = 0
      let cost = 0
      let count = 0
      let firstCapturedAt = 0
      for (const result of results) {
        if (!result) continue
        allowance += result.allowance ?? 0
        listCost += result.listCost ?? 0
        cost += result.cost ?? 0
        count += result.count ?? 0
        const first = result.firstCapturedAt ?? 0
        if (first > 0 && (firstCapturedAt === 0 || first < firstCapturedAt)) firstCapturedAt = first
      }
      setCaptured({ allowance, listCost, cost, count, firstCapturedAt })
    })
  })

  const models = createMemo(() => {
    try {
      return context.data.location.model.list(session()?.location) ?? []
    } catch {
      return []
    }
  })
  const liveMap = createMemo(() => livePriceMap(models() as unknown[]))
  const [fallback, setFallback] = createSignal<Map<string, readonly import("./session-cost.js").PriceTier[]> | undefined>(undefined)
  let fallbackLoading = false
  createEffect(() => {
    void messages()
    if (fallback() || fallbackLoading) return
    const live = mapPriceResolver(liveMap())
    const needs = messages().some((message) => {
      const eligible = message.type === "assistant" || (message.type === "compaction" && message.status === "completed")
      return (
        eligible &&
        !(message.cost && message.cost > 0) &&
        !!message.model?.providerID &&
        !!message.model?.id &&
        !live(message.model.providerID, message.model.id)
      )
    })
    if (!needs) return
    fallbackLoading = true
    void loadFallbackPrices().then((map) => {
      fallbackLoading = false
      if (map) setFallback(map)
    })
  })

  const resolvePrice: PriceResolver = (providerID, modelID) =>
    liveMap().get(`${providerID}/${modelID}`) ?? fallback()?.get(`${providerID}/${modelID}`)

  const accurate = createMemo(() => captured().allowance)
  const estimated = createMemo(() =>
    estimateSessionCost(messages(), {
      revertMessageID: session()?.revert?.messageID,
      forkBoundary: session()?.fork?.boundary,
      capturedCount: captured().count,
      resolvePrice,
    }),
  )
  const total = createMemo(() => accurate() + estimated())
  const label = createMemo(() => {
    if (accurate() > 0 && estimated() > 0) return `≈ ${sessionMoney.format(total())} (${sessionMoney.format(accurate())} exact + ${sessionMoney.format(estimated())} est)`
    if (estimated() > 0) return `≈ ${sessionMoney.format(estimated())} est`
    return sessionMoney.format(accurate())
  })

  return (
    <Show when={official() === 0 && total() > 0}>
      <text fg={context.theme.surface("dialog").text.muted}>{label()}</text>
    </Show>
  )
}
