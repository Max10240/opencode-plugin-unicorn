import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { TextAttributes, type ScrollBoxRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { RecallRpc } from "./rpc.js"

export const COMMAND_ID = "max10240.recall.open"

type Target = { directory: string; sessionID: string }
type Turn = { seq: number; createdAt: number; text: string }
type Usage = { turns: number; chars: number }
type Panel = { text: string; chars: number; turns: Turn[] }
type View = "list" | "preview"

function usageLabel(usage: Usage | undefined): string {
  return usage && usage.turns > 0
    ? `recall ${usage.turns} turns · ${usage.chars} chars`
    : "recall none"
}

export default Plugin.define({ id: "max10240.recall.tui", setup: setupRecallTui })

export function setupRecallTui(context: Context) {
  if (context.options.enabled === false) return
  const slotCleanup = typeof context.ui?.slot === "function"
    ? context.ui.slot({
        append: "prompt.footer",
        render: () => <RecallFooter context={context} />,
      })
    : undefined

  context.keymap.layer(() => ({
    mode: "global",
    priority: 10,
    commands: [{
      id: COMMAND_ID,
      title: "Recall",
      description: "Show the turns currently restored after compaction",
      group: "Recall",
      palette: true,
      slash: { name: "recall" },
      run: () => void openRecall(context),
    }],
  }))
  return () => slotCleanup?.()
}

async function currentTarget(context: Context): Promise<Target | undefined> {
  const route = context.ui.router.current()
  if (route.type !== "session") return undefined
  const session = await context.client.session.get({ sessionID: route.sessionID }).catch(() => undefined)
  const directory = session?.location?.directory ?? context.location?.directory
  return typeof directory === "string" && directory ? { directory, sessionID: route.sessionID } : undefined
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

async function openRecall(context: Context) {
  const target = await currentTarget(context)
  if (!target) {
    void context.ui.toast.show({ message: "Open a session first", variant: "warning" })
    return
  }
  context.ui.dialog.show(() => <RecallPanel context={context} target={target} />)
}

function RecallFooter(props: { context: Context }) {
  const [usage, setUsage] = createSignal<Usage>()
  const sessionID = createMemo(() => {
    const route = props.context.ui.router.current()
    return route.type === "session" ? route.sessionID : undefined
  })
  const refresh = async () => {
    const id = sessionID()
    if (!id) {
      setUsage(undefined)
      return
    }
    try {
      const session = await props.context.client.session.get({ sessionID: id })
      const directory = session?.location?.directory
      if (!directory) return
      const result = await props.context.client.rpc(RecallRpc).usage(
        { sessionID: id, directory },
        { location: props.context.location },
      ) as Usage
      if (sessionID() === id) setUsage(result)
    } catch {
      setUsage(undefined)
    }
  }
  createEffect(() => { sessionID(); void refresh() })
  onMount(() => {
    const timer = setInterval(() => void refresh(), 1_000)
    onCleanup(() => clearInterval(timer))
  })
  return (
    <Show when={sessionID() && (usage()?.turns ?? 0) > 0}>
      <text
        fg={props.context.theme.surface("dialog").text.muted}
        onMouseUp={() => void openRecall(props.context)}
      >
        {`   ${usageLabel(usage())}`}
      </text>
    </Show>
  )
}

function RecallPanel(props: { context: Context; target: Target }) {
  const [view, setView] = createSignal<View>("list")
  const [panel, setPanel] = createSignal<Panel>()
  const [cursor, setCursor] = createSignal(0)
  const [scroll, setScroll] = createSignal<ScrollBoxRenderable>()
  const theme = props.context.theme.surface("dialog")
  const turns = createMemo(() => panel()?.turns ?? [])
  const active = createMemo(() => turns()[Math.min(cursor(), Math.max(0, turns().length - 1))])
  const stats = createMemo(() => panel() ? { turns: panel()!.turns.length, chars: panel()!.chars } : undefined)

  const fetchPanel = async () => {
    try {
      const result = await props.context.client.rpc(RecallRpc).panel(
        { sessionID: props.target.sessionID, directory: props.target.directory },
        { location: props.context.location },
      ) as Panel
      setPanel(result)
    } catch (error) {
      void props.context.ui.toast.show({ message: message(error), variant: "error" })
    }
  }

  createEffect(() => {
    const item = active()
    if (!item || !scroll() || scroll()!.isDestroyed) return
    setTimeout(() => {
      const box = scroll()
      if (box && !box.isDestroyed) box.scrollChildIntoView(`recall-${item.seq}`)
    }, 0)
  })

  onMount(() => {
    props.context.ui.dialog.set({ size: "large", centered: true })
    void fetchPanel()
  })

  const move = (delta: number) => {
    const items = turns()
    if (items.length === 0) return
    setCursor((value) => (value + delta + items.length) % items.length)
  }

  props.context.keymap.layer(() => ({
    mode: "modal",
    priority: 20,
    commands: [
      { bind: "ctrl+g", title: "Toggle list and instruction", run: () => setView(view() === "preview" ? "list" : "preview") },
      { bind: "up", title: "Previous row", enabled: () => view() === "list", run: () => move(-1) },
      { bind: "down", title: "Next row", enabled: () => view() === "list", run: () => move(1) },
      { bind: "escape", title: "Close or return to list", run: () => {
        if (view() === "preview") { setView("list"); return }
        props.context.ui.dialog.clear()
      } },
    ],
  }))

  return (
    <box paddingLeft={2} paddingRight={2} gap={1}>
      <box flexDirection="row" gap={1}>
        <text attributes={TextAttributes.BOLD} fg={theme.text.base}>Recall</text>
        <text fg={props.context.theme.text.action.primary.focused ?? theme.text.base}>
          {view() === "preview" ? "Instruction" : "Injected turns"}
        </text>
      </box>
      <text fg={theme.text.muted}>{props.context.ui.format.path(props.target.directory)} · {props.target.sessionID}</text>
      <text fg={theme.text.muted}>{usageLabel(stats())}</text>
      <scrollbox ref={(value: ScrollBoxRenderable) => setScroll(value)} maxHeight={view() === "preview" ? 24 : 14}>
        <Show when={view() === "list"}>
          <For each={turns()}>
            {(turn, index) => (
              <box id={`recall-${turn.seq}`} paddingLeft={1} backgroundColor={index() === cursor() ? theme.background.raised.high : undefined}>
                <text fg={index() === cursor() ? theme.text.base : theme.text.muted} wrapMode="word">
                  {`U${turn.seq} · ${turn.text.replace(/\s+/g, " ").slice(0, 160)}`}
                </text>
                <text fg={theme.text.muted}>{new Date(turn.createdAt).toISOString()}</text>
              </box>
            )}
          </For>
          <Show when={turns().length === 0}>
            <text fg={theme.text.muted}>none</text>
          </Show>
        </Show>
        <Show when={view() === "preview"}>
          <text fg={theme.text.base} wrapMode="word">{panel()?.text || "none"}</text>
        </Show>
      </scrollbox>
      <text fg={theme.text.muted}>
        {view() === "preview"
          ? "ctrl+g list · esc close"
          : "ctrl+g instruction · ↑/↓ move · esc close"}
      </text>
    </box>
  )
}
