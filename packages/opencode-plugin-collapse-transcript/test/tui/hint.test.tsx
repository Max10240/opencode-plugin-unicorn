/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { testRender, useRenderer } from "@opentui/solid"
import { createSignal, For, onMount, Show, type JSX } from "solid-js"
import { setupCollapseTranscript } from "../../src/tui.js"

type GroupSpec = {
  id: string
  label: string
  body: string
  initial?: boolean
  expandedIcon?: string
  collapsedIcon?: string
}

type SlotClaim = {
  append: string
  render: (input: { sessionID: string }) => JSX.Element
}

const THEME = {
  text: { action: { secondary: { base: "#aaaaaa", hovered: "#ffffff" } } },
}

function DemoGroup(props: { spec: GroupSpec }) {
  const [expanded, setExpanded] = createSignal(props.spec.initial ?? false)
  return (
    <box flexDirection="column" id={`group-${props.spec.id}`}>
      <box id={`group-${props.spec.id}-header`} flexDirection="row" onMouseUp={() => setExpanded((value) => !value)}>
        <text width={2}>{expanded() ? (props.spec.expandedIcon ?? "-") : (props.spec.collapsedIcon ?? "+")}</text>
        <text>{props.spec.label}</text>
      </box>
      <Show when={expanded()}>
        <text>{props.spec.body}</text>
      </Show>
    </box>
  )
}

async function renderTranscript(initialSession = "a") {
  const [sessionID, setSessionID] = createSignal(initialSession)
  const [slot, setSlot] = createSignal<SlotClaim>()
  const [groups, setGroups] = createSignal<GroupSpec[]>([])
  let cleanup: (() => void) | undefined

  const context = {
    options: {},
    renderer: undefined,
    theme: THEME,
    ui: {
      router: { current: () => ({ type: "session", sessionID: sessionID() }) },
      slot: (claim: SlotClaim) => {
        expect(claim.append).toBe("session.composer.top")
        setSlot(claim)
        return () => setSlot(undefined)
      },
    },
  } as unknown as Context

  const app = await testRender(
    () => {
      const renderer = useRenderer()
      ;(context as any).renderer = renderer
      onMount(() => {
        cleanup = setupCollapseTranscript(context)
      })
      return (
        <box width="100%" height="100%" flexDirection="column">
          <box flexGrow={1} flexDirection="column">
            <For each={groups()}>{(spec) => <DemoGroup spec={spec} />}</For>
          </box>
          <text>Jump to latest ↓</text>
          <Show when={slot()}>{(claim) => claim().render({ sessionID: sessionID() })}</Show>
        </box>
      )
    },
    { width: 100, height: 30 },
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

  const click = async (id: string) => {
    const node = app.renderer.root.findDescendantById(id)
    if (!node) throw new Error(`missing renderable ${id}\n${app.captureCharFrame()}`)
    await app.mockMouse.click(node.x + 1, node.y)
    await app.flush()
  }

  const frame = () => app.captureCharFrame()
  return { app, frame, waitFor, click, setSessionID, setGroups, cleanup: () => cleanup?.() }
}

test("tracks expanded groups, collapses them together, and follows session changes", async () => {
  const harness = await renderTranscript()
  const { app, frame, waitFor, click } = harness
  try {
    harness.setGroups([
      { id: "one", label: "Thought", body: "BODY_ONE" },
      { id: "two", label: "2 thoughts", body: "BODY_TWO" },
    ])
    await waitFor(() => frame().includes("+ Thought"), "groups did not render")
    expect(frame()).not.toContain("Collapse all")

    await click("group-one-header")
    await waitFor(() => frame().includes("Collapse all (1)"), "the first expansion was not counted")
    await click("group-two-header")
    await waitFor(() => frame().includes("Collapse all (2)"), "the second expansion was not counted")
    expect(frame()).toContain("BODY_ONE")
    expect(frame()).toContain("BODY_TWO")

    await click("collapse-transcript-hint")
    await waitFor(() => !frame().includes("Collapse all"), "the hint did not disappear after collapsing")
    expect(frame()).not.toContain("BODY_ONE")
    expect(frame()).not.toContain("BODY_TWO")
    expect(frame().match(/\+ (Thought|2 thoughts)/g)).toHaveLength(2)

    // A session switch clears the old rows. The new session has no expanded group.
    harness.setGroups([{ id: "three", label: "Thought", body: "BODY_THREE" }])
    harness.setSessionID("b")
    await waitFor(() => frame().includes("+ Thought") && !frame().includes("BODY_ONE"), "session b did not render")
    expect(frame()).not.toContain("Collapse all")

    await click("group-three-header")
    await waitFor(() => frame().includes("Collapse all (1)"), "session b expansion was not counted")
    harness.setSessionID("a")
    harness.setGroups([
      { id: "one", label: "Thought", body: "BODY_ONE" },
      { id: "two", label: "2 thoughts", body: "BODY_TWO" },
    ])
    await waitFor(() => frame().includes("+ Thought") && !frame().includes("BODY_THREE"), "session a did not return")
    expect(frame()).not.toContain("Collapse all")
  } finally {
    harness.cleanup()
    app.renderer.destroy()
  }
})

test("seeds groups opened by high verbosity and handles detail icons", async () => {
  const harness = await renderTranscript()
  const { app, frame, waitFor, click } = harness
  try {
    harness.setGroups([
      {
        id: "explore",
        label: "Explored: 1 read",
        body: "EXPLORE_BODY",
        initial: true,
        expandedIcon: "\u2192",
        collapsedIcon: "\u2192",
      },
      {
        id: "instructions",
        label: "Instructions: 2 files",
        body: "INSTRUCTIONS_BODY",
        initial: true,
        expandedIcon: "\u25c8",
        collapsedIcon: "\u25c8",
      },
    ])
    await waitFor(() => frame().includes("Collapse all (2)"), "default-expanded groups were not seeded")
    expect(frame()).toContain("EXPLORE_BODY")
    expect(frame()).toContain("INSTRUCTIONS_BODY")

    await click("collapse-transcript-hint")
    await waitFor(() => !frame().includes("Collapse all"), "the hint did not disappear")
    expect(frame()).not.toContain("EXPLORE_BODY")
    expect(frame()).not.toContain("INSTRUCTIONS_BODY")

    // Re-expanding a detail-icon group grows its parent again; the count must come back.
    await click("group-explore-header")
    await waitFor(() => frame().includes("Collapse all (1)"), "the reopened exploration group was not counted")
  } finally {
    harness.cleanup()
    app.renderer.destroy()
  }
})

test("counts expanded groups that mount after the startup timers", async () => {
  const harness = await renderTranscript()
  const { app, frame, waitFor } = harness
  try {
    // Both startup seed timers (250ms and 1000ms) fire before any group exists.
    await new Promise<void>((resolve) => setTimeout(resolve, 1_200))
    harness.setGroups([
      { id: "late", label: "Explored: 1 read", body: "LATE_BODY", initial: true, expandedIcon: "→", collapsedIcon: "→" },
    ])
    await waitFor(() => frame().includes("Collapse all (1)"), "a group mounted after startup was not counted")
    expect(frame()).toContain("LATE_BODY")
  } finally {
    harness.cleanup()
    app.renderer.destroy()
  }
})

test("drops groups destroyed by a revert or session deletion", async () => {
  const harness = await renderTranscript()
  const { app, frame, waitFor, click } = harness
  try {
    harness.setGroups([{ id: "gone", label: "Thought", body: "GONE_BODY" }])
    await waitFor(() => frame().includes("+ Thought"), "the group did not render")
    await click("group-gone-header")
    await waitFor(() => frame().includes("Collapse all (1)"), "the expansion was not counted")

    harness.setGroups([])
    await waitFor(() => !frame().includes("GONE_BODY"), "the group did not unmount")
    expect(frame()).not.toContain("Collapse all")
  } finally {
    harness.cleanup()
    app.renderer.destroy()
  }
})
