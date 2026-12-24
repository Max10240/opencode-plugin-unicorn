/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { testRender, useRenderer } from "@opentui/solid"
import { createMemo, createSignal, onMount, type JSX } from "solid-js"
import { formatSessionCost, setupSessionCostTui, type SessionCostView } from "../../src/tui.js"

type SlotClaim = { append: string; render: (input: { sessionID: string }) => JSX.Element }
type Handler = (event: unknown) => void
type CostInput = { sessionID: string }

const THEME = { surface: () => ({ text: { muted: "#aaaaaa" } }) }
const ZERO: SessionCostView = {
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

function view(partial: Partial<SessionCostView>): SessionCostView {
  return { ...ZERO, ...partial }
}

async function renderFooter(options: {
  readonly sessionID?: string
  readonly official?: number | (() => number)
  readonly infoById?: Record<string, Record<string, unknown>>
  readonly familyById?: Record<string, string[]>
  readonly sessionCost: (input: CostInput, call: number) => Promise<Partial<SessionCostView> | undefined> | Partial<SessionCostView> | undefined
}) {
  const [slot, setSlot] = createSignal<SlotClaim>()
  const listeners = new Map<string, Set<Handler>>()
  const rpcListeners = new Map<string, Set<Handler>>()
  let removed = 0
  const add = (map: Map<string, Set<Handler>>, type: string, handler: Handler) => {
    const set = map.get(type) ?? new Set<Handler>()
    set.add(handler)
    map.set(type, set)
    return () => {
      if (set.delete(handler)) removed++
    }
  }
  let calls = 0
  let cleanup: (() => void) | undefined
  const info = (id: string) => options.infoById?.[id] ?? { id, location: undefined }
  const rpc = {
    sessionCost: async (input: CostInput) => {
      calls++
      return await options.sessionCost(input, calls)
    },
    events: {
      on: (name: string, handler: Handler) => add(rpcListeners, name, handler),
    },
  }
  const context = {
    options: {},
    theme: THEME,
    client: {
      rpc: (definition: { id?: string }) => {
        expect(definition.id).toBe("max10240.opencode-usage")
        return rpc
      },
    },
    data: {
      session: {
        get: (id: string) => info(id),
        cost: (id: string) => {
          const value = typeof options.official === "function" ? options.official() : (options.official ?? 0)
          // Roots/fork top-levels sum family; a subagent child shows only itself.
          if (info(id).parentID) return value
          return (options.familyById?.[id] ?? [id]).reduce((sum, member) => sum + (member === id ? value : 0), 0)
        },
        family: (id: string) => options.familyById?.[id] ?? [id],
      },
      on: (type: string, handler: Handler) => add(listeners, type, handler),
    },
    ui: {
      router: { current: () => ({ type: "session", sessionID: options.sessionID ?? "ses" }) },
      slot: (claim: SlotClaim) => {
        expect(claim.append).toBe("prompt.footer.status")
        setSlot(claim)
        return () => setSlot(undefined)
      },
      dialog: { show: () => {}, clear: () => {}, set: () => {} },
    },
    keymap: { layer: () => {}, dispatch: () => {}, shortcuts: () => [] as string[] },
  } as unknown as Context

  const app = await testRender(
    () => {
      useRenderer()
      onMount(() => {
        cleanup = setupSessionCostTui(context)
      })
      const footer = createMemo(() => slot()?.render({ sessionID: options.sessionID ?? "ses" }))
      return (
        <box width="100%" height="100%" flexDirection="column">
          {footer()}
        </box>
      )
    },
    { width: 120, height: 6 },
  )
  const waitFor = async (check: () => boolean, message: string) => {
    const deadline = Date.now() + 4_000
    while (Date.now() < deadline) {
      await app.flush()
      if (check()) return
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
    throw new Error(`${message}\n${app.captureCharFrame()}`)
  }
  return {
    app,
    cleanup: () => cleanup?.(),
    waitFor,
    calls: () => calls,
    removedSubscriptions: () => removed,
    emitData: (type: string, sessionID: string) => {
      for (const handler of listeners.get(type) ?? []) handler({ type, data: { sessionID } })
    },
    emitRpc: (sessionID: string) => {
      for (const handler of rpcListeners.get("changed") ?? []) handler({ type: "rpc.max10240.opencode-usage.changed", data: { sessionID } })
    },
    rpcSubscriptions: () => [...rpcListeners.values()].reduce((sum, set) => sum + set.size, 0),
    dataSubscriptions: () => Object.fromEntries([...listeners].map(([type, set]) => [type, set.size])),
  }
}

async function stop(view: Awaited<ReturnType<typeof renderFooter>>) {
  view.cleanup()
  view.app.renderer.destroy()
  await view.app.flush()
}

test("labels keep quota, list fallback, live host-price currency and historical estimates distinct", () => {
  expect(formatSessionCost(view({ allowance: 0.036, allowanceCount: 3 }))).toBe("quota $0.036")
  expect(formatSessionCost(view({ allowance: 0.036, allowanceCount: 3, listCost: 0.02, listCostCount: 1 }))).toBe("quota $0.036 · list $0.02")
  expect(formatSessionCost(view({ listCost: 0.06, listCostCount: 1 }))).toBe("list $0.06")
  expect(formatSessionCost(view({ liveCost: 0.28, liveCount: 1 }))).toBe("$0.28")
  expect(formatSessionCost(view({ estimated: 0.012 }))).toBe("≈$0.012 est")
  // Only the historical portion carries the estimate marker in a mixed session.
  expect(formatSessionCost(view({ liveCost: 0.036, liveCount: 2, estimated: 0.012 }))).toBe("$0.048 (+$0.012 est)")
  // Quota and catalog-price currency are never added together.
  expect(formatSessionCost(view({ allowance: 0.036, allowanceCount: 1, liveCost: 0.28, liveCount: 1 }))).toBe("quota $0.036 · $0.28")
  expect(formatSessionCost(view({ allowance: 0.036, allowanceCount: 1, listCost: 0.02, listCostCount: 1, liveCost: 0.28 }))).toBe("quota $0.036 · list $0.02 · $0.28")
  // Missing-price steps show calculating while every already-settled amount stays visible.
  expect(formatSessionCost(view({ pendingCount: 1 }))).toBe("calculating")
  expect(formatSessionCost(view({ allowance: 0.036, allowanceCount: 1, pendingCount: 1 }))).toBe("quota $0.036 · calculating")
  expect(formatSessionCost(view({ estimated: 0.012, pendingCount: 2 }))).toBe("≈$0.012 est · calculating")
  expect(formatSessionCost(view({ liveCost: 0.28, liveCount: 1, estimated: 0.012, pendingCount: 1 }))).toBe("$0.292 (+$0.012 est) · calculating")
  expect(formatSessionCost(ZERO)).toBe("")
})

test("dynamic footer shows calculating with existing quota and clears it after settlement changed", async () => {
  let current: Partial<SessionCostView> = { allowance: 0.036, allowanceCount: 1, pendingCount: 1 }
  const rendered = await renderFooter({ sessionCost: () => current })
  try {
    await rendered.waitFor(() => rendered.app.captureCharFrame().includes("quota $0.036 · calculating"), "calculating with preserved quota was not rendered")
    expect(rendered.app.captureCharFrame()).not.toContain("est")
    current = { allowance: 0.036, allowanceCount: 1, liveCost: 0.28, liveCount: 1, pendingCount: 0 }
    rendered.emitRpc("ses")
    await rendered.waitFor(() => rendered.app.captureCharFrame().includes("quota $0.036 · $0.28"), "settlement changed did not replace calculating with the new amount")
    expect(rendered.app.captureCharFrame()).not.toContain("calculating")
  } finally {
    await stop(rendered)
  }
})

test("dynamic render distinguishes Go quota, live ChatGPT dollars, historical estimate and hidden official cost", async () => {
  const [official, setOfficial] = createSignal(0)
  const quota = await renderFooter({ official, sessionCost: () => ({ allowance: 0.036, allowanceCount: 3 }) })
  try {
    await quota.waitFor(() => quota.app.captureCharFrame().includes("quota $0.036"), "Go quota was not shown")
    expect(quota.app.captureCharFrame()).not.toContain("est")
    expect(quota.app.captureCharFrame()).not.toContain("≈")
    expect(quota.app.captureCharFrame()).not.toContain("list")
  } finally {
    await stop(quota)
  }
  // Official data.on and rpc.events.on return disposers; unmounting the slot footer releases all three.
  expect(quota.rpcSubscriptions()).toBe(0)
  expect(quota.dataSubscriptions()).toEqual({ "session.step.ended": 0, "session.usage.updated": 0 })
  expect(quota.removedSubscriptions()).toBe(3)
  const live = await renderFooter({ sessionCost: () => ({ liveCost: 0.28, liveCount: 1 }) })
  try {
    await live.waitFor(() => live.app.captureCharFrame().includes("$0.28"), "live ChatGPT catalog cost was not shown as currency")
    expect(live.app.captureCharFrame()).not.toContain("≈")
    expect(live.app.captureCharFrame()).not.toContain("est")
    expect(live.app.captureCharFrame()).not.toContain("quota")
  } finally {
    await stop(live)
  }
  const historical = await renderFooter({ sessionCost: () => ({ estimated: 0.012 }) })
  try {
    await historical.waitFor(() => historical.app.captureCharFrame().includes("≈$0.012 est"), "historical-only estimate lacked marker")
  } finally {
    await stop(historical)
  }
  const mixed = await renderFooter({ official, sessionCost: () => ({ liveCost: 0.036, liveCount: 2, estimated: 0.012 }) })
  try {
    await mixed.waitFor(() => mixed.app.captureCharFrame().includes("$0.048 (+$0.012 est)"), "mixed session did not mark only historical portion")
    expect(mixed.app.captureCharFrame()).not.toContain("≈")
    setOfficial(1.5)
    await mixed.waitFor(() => !mixed.app.captureCharFrame().includes("$0.048"), "positive official cost did not hide duplicate plugin value")
  } finally {
    await stop(mixed)
  }
})

test("official step completion, usage update and capture event refresh without token or polling triggers", async () => {
  let current: Partial<SessionCostView> = { allowance: 0.01, allowanceCount: 1 }
  const rendered = await renderFooter({ sessionCost: () => current })
  try {
    await rendered.waitFor(() => rendered.app.captureCharFrame().includes("quota $0.01"), "initial quota missing")
    expect(rendered.calls()).toBe(1)
    expect(rendered.dataSubscriptions()).toEqual({ "session.step.ended": 1, "session.usage.updated": 1 })
    expect(rendered.rpcSubscriptions()).toBe(1)
    // Token/text events have no subscription and cannot cause a refresh storm.
    rendered.emitData("session.text.delta", "ses")
    await rendered.app.flush()
    expect(rendered.calls()).toBe(1)

    current = { allowance: 0.02, allowanceCount: 2 }
    rendered.emitData("session.step.ended", "ses")
    await rendered.waitFor(() => rendered.app.captureCharFrame().includes("quota $0.02"), "step.ended did not refresh to newer amount")
    expect(rendered.calls()).toBe(2)

    current = { allowance: 0.03, allowanceCount: 3 }
    rendered.emitData("session.usage.updated", "ses")
    await rendered.waitFor(() => rendered.app.captureCharFrame().includes("quota $0.03"), "usage.updated did not refresh")
    expect(rendered.calls()).toBe(3)

    // Capture completion carries a sessionID; unrelated sessions must not refetch this footer.
    rendered.emitRpc("ses_other")
    await rendered.app.flush()
    expect(rendered.calls()).toBe(3)
    current = { allowance: 0.03, allowanceCount: 3, liveCost: 0.14, liveCount: 1 }
    rendered.emitRpc("ses")
    await rendered.waitFor(() => rendered.app.captureCharFrame().includes("quota $0.03 · $0.14"), "capture changed event did not refresh live dollars")
    expect(rendered.calls()).toBe(4)
  } finally {
    await stop(rendered)
  }
})

test("concurrent refresh events coalesce and a stale in-flight result never overwrites newer totals", async () => {
  const first = Promise.withResolvers<Partial<SessionCostView>>()
  const second = Promise.withResolvers<Partial<SessionCostView>>()
  const rendered = await renderFooter({
    sessionCost: (_input, call) => (call === 1 ? first.promise : second.promise),
  })
  try {
    await rendered.waitFor(() => rendered.calls() === 1, "initial RPC did not start")
    // Three signals during one response must merge into one pending refetch.
    rendered.emitData("session.step.ended", "ses")
    rendered.emitData("session.usage.updated", "ses")
    rendered.emitRpc("ses")
    first.resolve({ allowance: 0.01, allowanceCount: 1 })
    await rendered.waitFor(() => rendered.calls() === 2, "pending refresh was not coalesced into one follow-up")
    await rendered.app.flush()
    expect(rendered.app.captureCharFrame()).not.toContain("quota $0.01")
    second.resolve({ allowance: 0.02, allowanceCount: 2 })
    await rendered.waitFor(() => rendered.app.captureCharFrame().includes("quota $0.02"), "newer result was not applied")
    await rendered.app.flush()
    expect(rendered.calls()).toBe(2)
  } finally {
    await stop(rendered)
  }
})

test("root and fork top-level family footers include their own subagent children, while a child shows itself", async () => {
  const values: Record<string, Partial<SessionCostView>> = {
    root: { allowance: 0.036, allowanceCount: 1 },
    root_child: { allowance: 0.01, allowanceCount: 1, liveCost: 0.14, liveCount: 1 },
    fork: { allowance: 0.02, allowanceCount: 1 },
    fork_child: { allowance: 0.01, allowanceCount: 1, estimated: 0.012 },
    child: { allowance: 0.01, allowanceCount: 1 },
  }
  const shared = {
    infoById: {
      root: { id: "root" },
      root_child: { id: "root_child", parentID: "root" },
      fork: { id: "fork", fork: { sessionID: "root", boundary: { type: "through", messageID: "m" } } },
      fork_child: { id: "fork_child", parentID: "fork" },
      child: { id: "child", parentID: "root" },
    },
    familyById: {
      root: ["root", "root_child", "child", "root_grand"],
      root_grand: ["root", "root_child", "child", "root_grand"],
      fork: ["fork", "fork_child"],
      fork_child: ["fork", "fork_child"],
      child: ["child"],
    },
    sessionCost: (input: CostInput) => values[input.sessionID] ?? {},
  }
  const root = await renderFooter({ ...shared, sessionID: "root" })
  try {
    await root.waitFor(() => root.app.captureCharFrame().includes("quota $0.056 · $0.14"), "root family did not include its subagent child")
    expect(root.calls()).toBe(4)
  } finally {
    await stop(root)
  }
  const fork = await renderFooter({ ...shared, sessionID: "fork" })
  try {
    await fork.waitFor(() => fork.app.captureCharFrame().includes("quota $0.03 · ≈$0.012 est"), "fork top-level did not include its own subagent child")
    fork.emitRpc("fork_child")
    await fork.waitFor(() => fork.calls() === 4, "fork child changed event did not refetch family")
    expect(fork.app.captureCharFrame()).toContain("quota $0.03 · ≈$0.012 est")
  } finally {
    await stop(fork)
  }
  const child = await renderFooter({ ...shared, sessionID: "child" })
  try {
    await child.waitFor(() => child.app.captureCharFrame().includes("quota $0.01"), "subagent child did not show only itself")
    expect(child.calls()).toBe(1)
  } finally {
    await stop(child)
  }
})
