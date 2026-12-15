/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { testRender, useRenderer } from "@opentui/solid"
import { createMemo, createSignal, onMount, type JSX } from "solid-js"
import { setupTtftTui } from "../../src/tui.js"

type SlotClaim = {
  append: string
  render: (input: { sessionID: string }) => JSX.Element
}

const THEME = { surface: () => ({ text: { muted: "#aaaaaa" } }) }

const turn = (id: string, created: number, firstToken: number) => [
  { id: `${id}-user`, type: "user", time: { created: 0 } },
  { id: `${id}-assistant`, type: "assistant", time: { created, firstToken } },
]

async function renderFooter(initial: Record<string, unknown[]>) {
  const [sessionID, setSessionID] = createSignal("a")
  const [messages, setMessages] = createSignal(initial)
  const [revert, setRevert] = createSignal<string | undefined>(undefined)
  const [slot, setSlot] = createSignal<SlotClaim>()
  let cleanup: (() => void) | undefined

  const context = {
    options: {},
    theme: THEME,
    data: {
      session: {
        message: { list: (id: string) => messages()[id] },
        get: (id: string) => (messages()[id] ? { revert: revert() ? { messageID: revert() } : undefined } : undefined),
      },
    },
    ui: {
      router: { current: () => ({ type: "session", sessionID: sessionID() }) },
      slot: (claim: SlotClaim) => {
        expect(claim.append).toBe("prompt.footer.status")
        setSlot(claim)
        return () => setSlot(undefined)
      },
    },
  } as unknown as Context

  const app = await testRender(
    () => {
      useRenderer()
      onMount(() => {
        cleanup = setupTtftTui(context)
      })
      // The host hands slot claims a reactive sessionID input; re-render on switch like it does.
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
    const deadline = Date.now() + 2_000
    while (Date.now() < deadline) {
      await app.flush()
      if (check()) return
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
    throw new Error(`${message}\n${app.captureCharFrame()}`)
  }

  return { app, cleanup: () => cleanup?.(), setSessionID, setMessages, setRevert, waitFor }
}

test("shows the slot session's latest ttft and follows session switches and staged reverts", async () => {
  const a = [...turn("a1", 1_000, 1_111), { id: "a-idle", type: "idle", time: { created: 2_000 } }, ...turn("a2", 5_000, 5_250)]
  const b = turn("b1", 1_000, 1_610)
  const view = await renderFooter({ a, b })
  try {
    await view.waitFor(() => view.app.captureCharFrame().includes("ttft 250ms"), "session a ttft was not shown")
    view.setSessionID("b")
    await view.waitFor(() => view.app.captureCharFrame().includes("ttft 610ms"), "session b ttft was not shown after the switch")
    expect(view.app.captureCharFrame()).not.toContain("ttft 250ms")
    view.setSessionID("a")
    view.setRevert("a2-user")
    await view.waitFor(() => view.app.captureCharFrame().includes("ttft 111ms"), "the reverted turn still reported its stale ttft")
    expect(view.app.captureCharFrame()).not.toContain("ttft 250ms")
  } finally {
    view.cleanup()
    await view.app.flush()
    expect(view.app.captureCharFrame()).not.toContain("ttft")
    view.app.renderer.destroy()
  }
})

test("shows nothing until a step records a first token", async () => {
  const view = await renderFooter({ a: [...turn("a1", 1_000, 1_111)] })
  try {
    view.setMessages({ a: [{ id: "a-user", type: "user", time: { created: 0 } }, { id: "a1", type: "assistant", time: { created: 1_000 } }] })
    await view.app.flush()
    expect(view.app.captureCharFrame()).not.toContain("ttft")
    view.setMessages({ a: turn("a1", 1_000, 1_250) })
    await view.waitFor(() => view.app.captureCharFrame().includes("ttft 250ms"), "ttft did not appear with the first token")
  } finally {
    view.cleanup()
    view.app.renderer.destroy()
  }
})
