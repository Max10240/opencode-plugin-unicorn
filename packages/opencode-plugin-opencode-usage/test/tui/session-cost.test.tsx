/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { testRender, useRenderer } from "@opentui/solid"
import { createMemo, createSignal, onMount, type JSX } from "solid-js"
import { setupSessionCostTui } from "../../src/tui.js"

type SlotClaim = { append: string; render: (input: { sessionID: string }) => JSX.Element }

const THEME = { surface: () => ({ text: { muted: "#aaaaaa" } }) }
const MODEL = { providerID: "opencode-go", id: "muse-ember-1.1" }
const TOKENS_EST_0012 = { input: 100_000, output: 10_000, reasoning: 0, cache: { read: 750_000, write: 0 } }

function assistant(id: string, created: number) {
  return { id, type: "assistant", model: MODEL, cost: 0, tokens: TOKENS_EST_0012, time: { created, completed: created + 10 } }
}

async function renderFooter(options: {
  readonly messages: unknown[]
  readonly official: number
  readonly captured: { allowance: number; listCost: number; cost: number; count: number; estimated: number; firstCapturedAt: number }
  readonly family?: string[]
  readonly messagesById?: Record<string, unknown[]>
  readonly capturedById?: Record<string, { allowance: number; listCost: number; cost: number; count: number; estimated: number; firstCapturedAt: number }>
}) {
  const [slot, setSlot] = createSignal<SlotClaim>()
  const loadCalls: string[] = []
  let cleanup: (() => void) | undefined
  const context = {
    options: {},
    theme: THEME,
    client: {
      rpc: () => ({
        sessionCost: async (input?: { sessionID?: string }) => (input?.sessionID ? (options.capturedById?.[input.sessionID] ?? options.captured) : options.captured),
        accounts: async () => ({ accounts: [] }),
        list: async () => ({ accounts: [] }),
      }),
    },
    data: {
      session: {
        message: {
          list: (id: string) => options.messagesById?.[id] ?? options.messages,
          loadMore: async (id: string) => { loadCalls.push(id) },
          more: () => true,
        },
        get: () => ({ location: undefined }),
        cost: () => options.official,
        family: (id: string) => options.family ?? [id],
      },
      location: {
        model: {
          list: () => [
            { id: "muse-ember-1.1", providerID: "opencode-go", cost: [{ input: 0.07, output: 0.35, cache: { read: 0.002, write: 0.25 } }] },
          ],
        },
      },
      on: () => () => {},
    },
    ui: {
      router: { current: () => ({ type: "session", sessionID: "ses" }) },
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
      const footer = createMemo(() => slot()?.render({ sessionID: "ses" }))
      return (
        <box width="100%" height="100%" flexDirection="column">
          {footer()}
        </box>
      )
    },
    { width: 100, height: 6 },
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
  return { app, cleanup: () => cleanup?.(), waitFor, loadCalls }
}

const ZERO = { allowance: 0, listCost: 0, cost: 0, count: 0, estimated: 0, firstCapturedAt: 0 }

test("shows captured allowance only when every message is covered", async () => {
  const view = await renderFooter({
    messages: [assistant("m1", 1_000)],
    official: 0,
    captured: { allowance: 0.036, listCost: 0.06, cost: 0, count: 3, estimated: 0, firstCapturedAt: 500 },
  })
  try {
    await view.waitFor(() => view.app.captureCharFrame().includes("$0.036"), "captured amount was not shown")
    expect(view.app.captureCharFrame()).not.toContain("est")
  } finally {
    view.cleanup()
    view.app.renderer.destroy()
  }
})

test("shows the combined total with exact and estimated parts", async () => {
  const view = await renderFooter({
    messages: [assistant("old", 500), assistant("new", 1_500)],
    official: 0,
    captured: { allowance: 0.036, listCost: 0.06, cost: 0, count: 1, estimated: 0.012, firstCapturedAt: 1_000 },
  })
  try {
    await view.waitFor(() => view.app.captureCharFrame().includes("≈$0.048 (+$0.012 est)"), "mixed total was not shown")
  } finally {
    view.cleanup()
    view.app.renderer.destroy()
  }
})

test("root footer includes subagent child captures and estimates", async () => {
  const view = await renderFooter({
    messages: [],
    messagesById: {
      ses: [assistant("root-new", 1_500)],
      ses_child: [assistant("child-old", 500), assistant("child-new", 1_500)],
    },
    family: ["ses", "ses_child"],
    official: 0,
    captured: ZERO,
    capturedById: {
      ses: { allowance: 0.036, listCost: 0.06, cost: 0, count: 1, estimated: 0, firstCapturedAt: 1_000 },
      ses_child: { allowance: 0.01, listCost: 0.02, cost: 0, count: 1, estimated: 0.012, firstCapturedAt: 1_000 },
    },
  })
  try {
    await view.waitFor(() => view.app.captureCharFrame().includes("≈$0.058 (+$0.012 est)"), "family total was not shown")
  } finally {
    view.cleanup()
    view.app.renderer.destroy()
  }
})

test("shows estimated only for historical sessions and nothing when official cost exists", async () => {
  const estimated = await renderFooter({ messages: [assistant("old", 500)], official: 0, captured: { ...ZERO, estimated: 0.012 } })
  try {
    await estimated.waitFor(() => estimated.app.captureCharFrame().includes("≈$0.012 est"), "estimated amount was not shown")
  } finally {
    estimated.cleanup()
    estimated.app.renderer.destroy()
  }
  const hidden = await renderFooter({
    messages: [assistant("m1", 500)],
    official: 1.5,
    captured: { allowance: 0.036, listCost: 0.06, cost: 0, count: 1, estimated: 0.012, firstCapturedAt: 400 },
  })
  try {
    await hidden.app.flush()
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    await hidden.app.flush()
    expect(hidden.app.captureCharFrame()).not.toContain("$0.036")
    expect(hidden.app.captureCharFrame()).not.toContain("est")
  } finally {
    hidden.cleanup()
    hidden.app.renderer.destroy()
  }
})
