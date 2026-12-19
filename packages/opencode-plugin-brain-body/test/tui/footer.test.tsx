/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { testRender } from "@opentui/solid"
import { createMemo, createSignal, onMount, type JSX } from "solid-js"
import { setupBrainBodyTui } from "../../src/tui.js"

type SlotClaim = {
  append: string
  render: (input: { sessionID: string }) => JSX.Element
}

const THEME = { surface: () => ({ text: { muted: "#aaaaaa" } }) }
const MODELS = [
  { id: "gpt-5.6-luna", providerID: "openai", name: "GPT-5.6 Luna" },
  { id: "gpt-5.6-sol", providerID: "openai", name: "GPT-5.6 Sol", variants: [{ id: "low" }, { id: "high" }] },
]

async function renderFooter() {
  const [sessionID, setSessionID] = createSignal("brain-1")
  const [slot, setSlot] = createSignal<SlotClaim>()
  const rpcCalls: any[] = []
  const toasts: any[] = []
  const dialogCalls: any[] = []
  let cleanup: (() => void) | undefined
  const rpcState = {
    choice: null as null | { providerID: string; modelID: string },
    bodyModel: null as null | { providerID: string; modelID: string },
    defaultModel: { providerID: "openai", modelID: "gpt-5.6-luna" } as null | { providerID: string; modelID: string },
    staleRecoveredAt: 1_700_000_000_000 as number | null,
  }
  const sessions: Record<string, any> = {
    "brain-1": { agent: "brain", location: { directory: "/repo" } },
    "plain-1": { agent: "build", location: { directory: "/repo" } },
  }
  const rpc = {
    getBodyModelState: async () => ({ ...rpcState }),
    setBodyModel: async (input: any) => {
      rpcCalls.push(input)
      rpcState.choice = { providerID: input.providerID, modelID: input.modelID, ...(input.variant ? { variant: input.variant } : {}) }
      return { choice: rpcState.choice }
    },
  }
  const context = {
    options: {},
    theme: THEME,
    location: { directory: "/repo" },
    client: { rpc: () => rpc },
    data: {
      session: { get: (id: string) => sessions[id], message: { list: () => [] } },
      location: {
        model: { list: () => MODELS },
        provider: { list: () => [{ id: "openai", name: "OpenAI" }] },
        sync: async () => undefined,
      },
    },
    ui: {
      router: { current: () => ({ type: "session", sessionID: sessionID() }) },
      slot: (claim: SlotClaim) => {
        expect(claim.append).toBe("prompt.footer.status")
        setSlot(claim)
        return () => setSlot(undefined)
      },
      dialog: {
        select: async (options: any) => {
          dialogCalls.push(options)
          return String(options.title).startsWith("Body variant") ? "high" : "openai/gpt-5.6-sol"
        },
      },
      toast: { show: (options: any) => toasts.push(options) },
    },
  } as unknown as Context

  const app = await testRender(
    () => {
      onMount(() => {
        cleanup = setupBrainBodyTui(context)
      })
      const footer = createMemo(() => slot()?.render({ sessionID: sessionID() }))
      return (
        <box width="100%" height="100%" flexDirection="column">
          {footer()}
        </box>
      )
    },
    { width: 60, height: 10 },
  )

  const waitFor = async (check: () => boolean, message: string) => {
    const deadline = Date.now() + 3_000
    while (Date.now() < deadline) {
      await app.flush()
      if (check()) return
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
    throw new Error(message + "\n" + app.captureCharFrame())
  }

  return { app, cleanup: () => cleanup?.(), setSessionID, waitFor, rpcCalls, toasts, getDialogOptions: () => dialogCalls[0], getVariantOptions: () => dialogCalls[1] }
}

test("footer shows the Body model only in Brain sessions and clicking it selects a model", async () => {
  const view = await renderFooter()
  try {
    await view.waitFor(() => view.app.captureCharFrame().includes("Body · GPT-5.6 Luna"), "Brain footer did not show the default Body model")
    await view.waitFor(
      () => view.toasts.some((toast: any) => toast.message === "Body recreated: the previous Body session no longer exists"),
      "stale-recovery toast was not shown",
    )
    view.setSessionID("plain-1")
    await view.waitFor(() => !view.app.captureCharFrame().includes("Body ·"), "ordinary session showed the Body footer")
    view.setSessionID("brain-1")
    await view.waitFor(() => view.app.captureCharFrame().includes("Body · GPT-5.6 Luna"), "Brain footer did not return")
    await view.app.mockMouse.click(1, 0)
    await view.waitFor(() => view.getDialogOptions() !== undefined, "click did not open the model picker")
    const options = view.getDialogOptions()
    expect(options.title).toBe("Body model")
    expect(options.placeholder).toBe("Search models")
    expect(options.current).toBe("openai/gpt-5.6-luna")
    expect(options.options.map((option: any) => option.value)).toContain("openai/gpt-5.6-sol")
    await view.waitFor(() => view.rpcCalls.length === 1, "selection did not reach the server")
    expect(view.rpcCalls[0]).toEqual({ sessionID: "brain-1", providerID: "openai", modelID: "gpt-5.6-sol", variant: "high" })
    const variantOptions = view.getVariantOptions()
    expect(variantOptions.title).toBe("Body variant — GPT-5.6 Sol")
    expect(variantOptions.options.map((option: any) => option.value)).toEqual(["__default__", "low", "high"])
    await view.waitFor(() => view.toasts.some((toast: any) => toast.message === "Body model set to GPT-5.6 Sol"), "success toast was not shown")
    await view.waitFor(() => view.app.captureCharFrame().includes("Body · GPT-5.6 Sol (high)"), "footer did not update to the selected model and variant")
  } finally {
    view.cleanup()
    await view.app.flush()
    expect(view.app.captureCharFrame()).not.toContain("Body ·")
    view.app.renderer.destroy()
  }
})
