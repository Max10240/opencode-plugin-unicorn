import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js"
import { sessionCostEnabled } from "./options.js"
import { OpencodeUsageRpc } from "./rpc.js"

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

export interface SessionCostView {
  readonly allowance: number
  readonly allowanceCount: number
  readonly listCost: number
  readonly listCostCount: number
  readonly liveCost: number
  readonly liveCount: number
  readonly estimated: number
  readonly pendingCount: number
  readonly firstCapturedAt: number
}

const ZERO_VIEW: SessionCostView = {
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

function amount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0
}

function normalize(result: Partial<SessionCostView> | undefined): SessionCostView {
  if (!result) return ZERO_VIEW
  return {
    allowance: amount(result.allowance),
    allowanceCount: amount(result.allowanceCount),
    listCost: amount(result.listCost),
    listCostCount: amount(result.listCostCount),
    liveCost: amount(result.liveCost),
    liveCount: amount(result.liveCount),
    estimated: amount(result.estimated),
    pendingCount: amount(result.pendingCount),
    firstCapturedAt: amount(result.firstCapturedAt),
  }
}

/**
 * Footer label keeps Go plan quota distinct from catalog-price value. Live
 * subscription steps use host catalog prices (normal currency); only historical
 * rows backfilled without raw usage carry the estimate marker.
 */
export function formatSessionCost(view: SessionCostView): string {
  const parts: string[] = []
  if (view.allowance > 0) parts.push(`quota ${sessionMoney.format(view.allowance)}`)
  if (view.listCost > 0) parts.push(`list ${sessionMoney.format(view.listCost)}`)
  if (view.liveCost > 0 && view.estimated > 0) {
    parts.push(`${sessionMoney.format(view.liveCost + view.estimated)} (+${sessionMoney.format(view.estimated)} est)`)
  } else if (view.liveCost > 0) {
    parts.push(sessionMoney.format(view.liveCost))
  } else if (view.estimated > 0) {
    parts.push(`≈${sessionMoney.format(view.estimated)} est`)
  }
  if (view.pendingCount > 0) parts.push("calculating")
  return parts.join(" · ")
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
  // Mirror official data.session.cost: subagent children show only themselves;
  // every top-level session (including a fork, whose parentID is absent) owns
  // its family, including its own subagents. Forked parent history is filtered
  // server-side by the fork creation boundary.
  const viewIDs = createMemo<string[]>(() => {
    const id = sessionID()
    if (!id) return []
    const info = session()
    if (info?.parentID) return [id]
    const family = context.data.session.family?.(id)
    return family && family.length > 0 ? family : [id]
  })
  const [byId, setById] = createSignal<Record<string, SessionCostView>>({})

  let alive = true
  let inFlight = false
  let pending = false
  let revision = 0
  onCleanup(() => {
    alive = false
  })

  const drain = async () => {
    if (inFlight || !alive) return
    inFlight = true
    try {
      while (alive) {
        pending = false
        const requested = revision
        const ids = viewIDs()
        if (ids.length === 0) {
          setById({})
          if (!pending) break
          continue
        }
        const rpc = context.client.rpc(OpencodeUsageRpc)
        const calls = ids.map((sid) =>
          Promise.resolve()
            .then(() => rpc.sessionCost({ sessionID: sid }))
            .catch(() => undefined),
        )
        const results = await Promise.all(calls)
        if (!alive) break
        if (requested !== revision) {
          pending = true
          continue
        }
        const previous = byId()
        const next: Record<string, SessionCostView> = {}
        ids.forEach((sid, index) => {
          const result = results[index]
          next[sid] = result ? normalize(result) : (previous[sid] ?? ZERO_VIEW)
        })
        setById(next)
        if (!pending) break
      }
    } finally {
      inFlight = false
    }
  }

  const scheduleRefresh = () => {
    revision++
    if (inFlight) {
      pending = true
      return
    }
    void drain()
  }

  createEffect(() => {
    const ids = new Set(viewIDs())
    const rpc = context.client.rpc(OpencodeUsageRpc)
    const disposers = [
      context.data.on("session.step.ended", (event) => {
        if (ids.has(event.data.sessionID)) scheduleRefresh()
      }),
      context.data.on("session.usage.updated", (event) => {
        if (ids.has(event.data.sessionID)) scheduleRefresh()
      }),
      rpc.events.on("changed", (event) => {
        const changedSessionID = event.data.sessionID
        if (typeof changedSessionID === "string" && ids.has(changedSessionID)) scheduleRefresh()
      }),
    ]
    scheduleRefresh()
    onCleanup(() => {
      for (const dispose of disposers) dispose()
    })
  })

  const view = createMemo<SessionCostView>(() =>
    viewIDs().reduce((total, id) => {
      const item = byId()[id]
      if (!item) return total
      return {
        allowance: total.allowance + item.allowance,
        allowanceCount: total.allowanceCount + item.allowanceCount,
        listCost: total.listCost + item.listCost,
        listCostCount: total.listCostCount + item.listCostCount,
        liveCost: total.liveCost + item.liveCost,
        liveCount: total.liveCount + item.liveCount,
        estimated: total.estimated + item.estimated,
        pendingCount: total.pendingCount + item.pendingCount,
        firstCapturedAt: Math.max(total.firstCapturedAt, item.firstCapturedAt),
      }
    }, ZERO_VIEW),
  )
  const label = createMemo(() => formatSessionCost(view()))

  return (
    <Show when={official() === 0 && label().length > 0}>
      <text fg={context.theme.surface("dialog").text.muted}>{label()}</text>
    </Show>
  )
}
