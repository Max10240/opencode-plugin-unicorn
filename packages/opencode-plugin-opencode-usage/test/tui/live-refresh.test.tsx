/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import type { Context as ServerContext } from "@opencode/plugin/promise/plugin"
import type { Context as TuiContext } from "@opencode/plugin/tui/context"
import { testRender, useRenderer } from "@opentui/solid"
import { createMemo, createSignal, onMount, type JSX } from "solid-js"
import { setupOpencodeUsage } from "../../src/index.js"
import { setupSessionCostTui } from "../../src/tui.js"

type Handler = (event: unknown) => void

test("dynamic footer receives the real server changed event after Go HTTP capture", async () => {
  const changed = new Set<Handler>()
  let hook: ((event: any) => void) | undefined
  let wsHook: ((event: any) => void) | undefined
  let registered: { handlers: any } | undefined
  const storage = new Map<string, unknown>()
  const server = {
    options: { dbPath: `/tmp/opencode-usage-live-refresh-${process.pid}-${Date.now()}.db` },
    rpc: {
      register: async (_definition: unknown, handlers: unknown) => {
        registered = { handlers }
        return {
          dispose: async () => {},
          events: {
            emit: async (name: string, data: Record<string, unknown>) => {
              if (name !== "changed") return
              for (const handler of changed) handler({ type: "rpc.max10240.opencode-usage.changed", data })
            },
          },
        }
      },
    },
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => void storage.set(key, value),
      remove: async (key: string) => void storage.delete(key),
    },
    session: {
      hook: async (name: string, callback: (event: any) => void) => {
        if (name === "http.response") hook = callback
        else if (name === "experimental.ws.receive") wsHook = callback
        return { dispose: async () => {} }
      },
    },
    model: {},
  } as unknown as ServerContext
  const stopServer = await setupOpencodeUsage(server)

  const [slot, setSlot] = createSignal<{ render: (input: { sessionID: string }) => JSX.Element }>()
  let stopTui: (() => void) | undefined
  const context = {
    options: {},
    theme: { surface: () => ({ text: { muted: "#aaaaaa" } }) },
    client: {
      rpc: (definition: { id?: string }) => {
        expect(definition.id).toBe("max10240.opencode-usage")
        return {
          sessionCost: async (input: unknown) => registered!.handlers.sessionCost(input),
        events: {
          on: (name: string, handler: Handler) => {
            if (name === "changed") changed.add(handler)
            return () => changed.delete(handler)
          },
        },
        }
      },
    },
    data: {
      session: { get: () => ({ location: undefined }), cost: () => 0, family: (id: string) => [id] },
      on: () => () => {},
    },
    ui: {
      router: { current: () => ({ type: "session", sessionID: "ses_go_live" }) },
      slot: (claim: { render: (input: { sessionID: string }) => JSX.Element }) => {
        setSlot(claim)
        return () => setSlot(undefined)
      },
    },
  } as unknown as TuiContext
  const app = await testRender(() => {
    useRenderer()
    onMount(() => { stopTui = setupSessionCostTui(context) })
    const footer = createMemo(() => slot()?.render({ sessionID: "ses_go_live" }))
    return <box width="100%" height={6}>{footer()}</box>
  }, { width: 100, height: 6 })
  const waitFor = async (check: () => boolean, message: string) => {
    const deadline = Date.now() + 4_000
    while (Date.now() < deadline) {
      await app.flush()
      if (check()) return
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
    throw new Error(`${message}\n${app.captureCharFrame()}`)
  }
  const invoke = async (requestURL: string, providerID: string, usage: Record<string, unknown>) => {
    const response = new Response("data: " + JSON.stringify({ choices: [], usage }) + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
    hook!({
      sessionID: "ses_go_live",
      model: { providerID, id: "deepseek-v4.1-flash" },
      kind: "primary",
      request: new Request(requestURL, { method: "POST" }),
      response,
    })
    await response.text()
  }
  try {
    await waitFor(() => changed.size === 1, "TUI did not subscribe to the real RPC changed stream")
    await waitFor(() => registered !== undefined && hook !== undefined, "server plugin did not register")
    const goShape = { prompt_tokens: 1200, completion_tokens: 300, cost: 0, opencode: { billing_source: "go", list_cost: 0.00236933, allowance: 0.036 } }
    await invoke("https://opencode.ai/inference/go/openai/v1/chat/completions", "opencode-go", goShape)
    await waitFor(() => app.captureCharFrame().includes("quota $0.036"), "real server changed event did not update the dynamic footer")
    expect(await registered!.handlers.sessionCost({ sessionID: "ses_go_live" })).toMatchObject({ allowance: 0.036, allowanceCount: 1, listCost: 0 })

    // Free and balance responses on gateway/provider IDs are ignored, never mislabelled as quota.
    await invoke("https://opencode.ai/inference/go/openai/v1/chat/completions", "opencode-go", { cost: 0, opencode: { billing_source: "free", list_cost: 9, allowance: 7 } })
    await invoke("https://opencode.ai/inference/openai/v1/chat/completions", "opencode", { cost: 0.25, opencode: { billing_source: "balance", list_cost: 0.25, allowance: 0.2 } })
    // Spoofed suffix host is not an official gateway for canonical maker providers.
    await invoke("https://evilopencode.ai/inference/go/openai/v1/chat/completions", "deepseek", { cost: 0, opencode: { billing_source: "go", list_cost: 0.5, allowance: 0.5 } })
    // Canonical provider through the real gateway is captured by official URL.
    await invoke("https://opencode.ai/inference/go/openai/v1/chat/completions", "deepseek", { cost: 0, opencode: { billing_source: "go-plus", list_cost: 0.02, allowance: 0.01 } })
    await waitFor(() => app.captureCharFrame().includes("quota $0.046"), "canonical gateway capture did not reach dynamic footer")
    await new Promise<void>((resolve) => setImmediate(resolve))
    const totals = await registered!.handlers.sessionCost({ sessionID: "ses_go_live" })
    expect(totals).toMatchObject({ allowanceCount: 2, listCost: 0, liveCost: 0, estimated: 0 })
    expect(totals.allowance).toBeCloseTo(0.046, 12)

    // Go's default WebSocket transport bypasses http.response; the inbound frame reaches the same footer.
    expect(wsHook).toBeDefined()
    wsHook!({
      sessionID: "ses_go_live",
      model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
      kind: "primary",
      frame: JSON.stringify({
        type: "response.completed",
        response: {
          usage: {
            input_tokens: 733,
            output_tokens: 3,
            cost: 0,
            opencode: { billing_source: "go", list_cost: 0.00011175, allowance: 0.0005 },
          },
        },
      }),
    })
    await waitFor(() => app.captureCharFrame().includes("quota $0.0465"), "Go WebSocket frame did not update the dynamic footer")
    const wsTotals = await registered!.handlers.sessionCost({ sessionID: "ses_go_live" })
    expect(wsTotals).toMatchObject({ allowanceCount: 3, listCost: 0, liveCost: 0, estimated: 0, pendingCount: 0 })
    expect(wsTotals.allowance).toBeCloseTo(0.0465, 12)
  } finally {
    stopTui?.()
    app.renderer.destroy()
    await app.flush()
    expect(changed.size).toBe(0)
    await stopServer()
  }
})
