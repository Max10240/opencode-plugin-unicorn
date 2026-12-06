import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { TextAttributes, type InputRenderable, type ScrollBoxRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { MemoriesRpc } from "./rpc.js"
import type { MemoryEntry } from "./store.js"

export const DEFAULT_KEYBIND = "ctrl+shift+m"
export const COMMAND_ID = "max10240.memories.open"

type Target = { directory: string; sessionID: string }
type Turn = { seq: number; createdAt: number; text: string; imageIDs: string[]; agent: string; tools: string[] }
type RecallUsage = { turns: number; chars: number }
type Usage = { memory: { count: number; chars: number }; recall: RecallUsage }
type Preview = { text: string; chars: number; count: number; updatedAt: number; recall: RecallUsage }
type View = "messages" | "memories" | "preview"

type UsageShape = { memory: { count: number; chars: number }; recall: RecallUsage }

function usageLabel(usage: UsageShape | undefined): string {
  const memory = usage && usage.memory.count > 0
    ? `memories ${usage.memory.count} · ${usage.memory.chars} chars`
    : "memories none"
  const recall = usage && usage.recall.turns > 0
    ? `recall ${usage.recall.turns} turns · ${usage.recall.chars} chars`
    : "recall none"
  return `${memory}   ${recall}`
}

function previewUsage(preview: Preview | undefined): UsageShape | undefined {
  return preview ? { memory: { count: preview.count, chars: preview.chars }, recall: preview.recall } : undefined
}

export default Plugin.define({ id: "max10240.memories.tui", setup: setupMemoriesTui })

export function setupMemoriesTui(context: Context) {
  if (context.options.enabled === false) return
  const keybind = typeof context.options.keybind === "string" && context.options.keybind.trim()
    ? context.options.keybind.trim()
    : DEFAULT_KEYBIND
  const slotCleanup = typeof context.ui?.slot === "function"
    ? context.ui.slot({
        append: "prompt.footer",
        render: () => <MemoryFooter context={context} />,
      })
    : undefined

  context.keymap.layer(() => ({
    mode: "global",
    priority: 10,
    commands: [{
      id: COMMAND_ID,
      title: "Important memories",
      description: "Curate messages from this session into session instructions",
      group: "Memories",
      bind: keybind,
      palette: true,
      slash: { name: "memories" },
      run: () => void open(context),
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

async function open(context: Context) {
  const target = await currentTarget(context)
  if (!target) {
    void context.ui.toast.show({ message: "Open a session first", variant: "warning" })
    return
  }
  context.ui.dialog.show(() => <MemoriesPanel context={context} target={target} />)
}

function MemoryFooter(props: { context: Context }) {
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
      const result = await props.context.client.rpc(MemoriesRpc).usage(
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
    <Show when={sessionID()}>
      <text fg={props.context.theme.surface("dialog").text.muted}>{usageLabel(usage())}</text>
    </Show>
  )
}

function MemoriesPanel(props: { context: Context; target: Target }) {
  const [view, setView] = createSignal<View>("messages")
  const [entries, setEntries] = createSignal<MemoryEntry[]>([])
  const [turns, setTurns] = createSignal<Turn[]>([])
  const [preview, setPreview] = createSignal<Preview>()
  const [query, setQuery] = createSignal("")
  const [cursor, setCursor] = createSignal(0)
  const [checked, setChecked] = createSignal<Set<number>>(new Set())
  const [help, setHelp] = createSignal(false)
  const [pendingDelete, setPendingDelete] = createSignal<string>()
  const [input, setInput] = createSignal<InputRenderable>()
  const [scroll, setScroll] = createSignal<ScrollBoxRenderable>()
  const theme = props.context.theme.surface("dialog")
  const formBackground = theme.background?.formfield?.base ?? theme.background?.base
  const formFocusedBackground = theme.background?.formfield?.focused ?? theme.background?.raised?.high
  const border = theme.border
  const borderMuted = (border && typeof border === "object" && "base" in border ? border.base : border) ?? theme.text.muted

  const rpc = () => props.context.client.rpc(MemoriesRpc)
  const base = () => props.target
  const notify = (error: unknown) => void props.context.ui.toast.show({ message: message(error), variant: "error" })

  const fetchMessages = async () => {
    const result = await rpc().messages(base(), { location: props.context.location }) as { turns: Turn[] }
    setTurns(result.turns)
  }
  const fetchEntries = async () => {
    const result = await rpc().list(base(), { location: props.context.location }) as { entries: MemoryEntry[] }
    setEntries(result.entries)
  }
  const fetchPreview = async () => {
    const result = await rpc().preview(base(), { location: props.context.location }) as { preview: Preview }
    setPreview(result.preview)
  }
  const refresh = async () => {
    try {
      await Promise.all([fetchMessages(), fetchEntries(), fetchPreview()])
    } catch (error) {
      notify(error)
    }
  }

  const visible = createMemo(() => {
    const value = query().trim().toLowerCase()
    if (view() === "messages") return turns()
      .filter((turn) => !value || turn.text.toLowerCase().includes(value))
    return entries().filter((entry) => !value || entry.seqs.some((seq) => String(seq).includes(value)))
  })
  const active = createMemo(() => visible()[Math.min(cursor(), Math.max(0, visible().length - 1))])
  const activeTurn = () => active() as Turn | undefined
  const activeEntry = () => active() as MemoryEntry | undefined
  const checkedCount = createMemo(() => checked().size)

  createEffect(() => {
    visible()
    setCursor((value) => Math.min(value, Math.max(0, visible().length - 1)))
  })
  createEffect(() => {
    const item = active()
    const currentView = view()
    if (!item || !scroll() || scroll()!.isDestroyed) return
    const id = currentView === "messages"
      ? `message-${(item as Turn).seq}`
      : `memory-${(item as MemoryEntry).id}`
    // Keep the highlighted row visible when the user moves with arrow keys.
    setTimeout(() => {
      const box = scroll()
      if (box && !box.isDestroyed) box.scrollChildIntoView(id)
    }, 0)
  })
  createEffect(() => {
    const currentView = view()
    if (currentView !== "messages" && currentView !== "memories") return
    // Both list views share the search input; keep it focused so typing always filters.
    setTimeout(() => {
      const target = input()
      if (target && !target.isDestroyed) target.focus()
    }, 0)
  })
  onMount(() => {
    props.context.ui.dialog.set({ size: "large", centered: true })
    void refresh()
    const target = input()
    if (target && !target.isDestroyed) target.focus()
  })
  onCleanup(() => setChecked(new Set<number>()))

  const toggle = () => {
    if (view() !== "messages") return
    const turn = activeTurn()
    if (!turn) return
    setChecked((previous) => {
      const next = new Set(previous)
      if (next.has(turn.seq)) next.delete(turn.seq)
      else next.add(turn.seq)
      return next
    })
  }
  const selectAll = () => {
    if (view() !== "messages") return
    setChecked(new Set((visible() as Turn[]).map((turn) => turn.seq)))
  }
  const clearSelection = () => setChecked(new Set<number>())

  const add = async () => {
    const seqs = [...checked()].sort((a, b) => a - b)
    if (seqs.length === 0) {
      void props.context.ui.toast.show({ message: "Select user messages with ctrl+x first", variant: "warning" })
      return
    }
    try {
      await rpc().add({
        ...base(),
        seqs,
      }, { location: props.context.location })
      const target = "Important memories"
      void props.context.ui.toast.show({ message: `Saved ${seqs.length} user turn${seqs.length === 1 ? "" : "s"} to ${target}`, variant: "success" })
      setChecked(new Set<number>())
      setView("memories")
      await Promise.all([fetchEntries(), fetchPreview()])
    } catch (error) {
      notify(error)
    }
  }

  const remove = async () => {
    if (view() !== "memories") return
    const entry = activeEntry()
    if (!entry) return
    // Destructive action: the first press arms, the second confirms. A different selection
    // re-arms so a stale pending id can never delete the wrong memory.
    if (pendingDelete() !== entry.id) {
      setPendingDelete(entry.id)
      void props.context.ui.toast.show({ message: "Press ctrl+d again to delete", variant: "warning" })
      return
    }
    setPendingDelete(undefined)
    try {
      await rpc().remove({ ...base(), id: entry.id }, { location: props.context.location })
      setEntries((values) => values.filter((item) => item.id !== entry.id))
      await fetchPreview()
    } catch (error) {
      notify(error)
    }
  }

  const toolSummary = (names: readonly string[]) => {
    const counts = new Map<string, number>()
    for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1)
    const parts = [...counts].map(([name, count]) => count > 1 ? `${name} x${count}` : name)
    return parts.length > 0 ? parts.join(", ") : "none"
  }

  const move = (delta: number) => {
    const items = visible()
    if (items.length === 0) return
    setPendingDelete(undefined)
    setCursor((value) => (value + delta + items.length) % items.length)
  }

  props.context.keymap.layer(() => ({
    mode: "modal",
    priority: 20,
    commands: [
      { bind: "ctrl+x", title: "Toggle user message", enabled: () => view() === "messages", run: toggle },
      { bind: "ctrl+b", title: "Select all visible", enabled: () => view() === "messages", run: selectAll },
      { bind: "ctrl+u", title: "Clear selection", enabled: () => view() === "messages", run: clearSelection },
      { bind: "ctrl+a", title: "Save selected as Important memories", enabled: () => view() === "messages", run: () => void add() },
      { bind: "ctrl+d", title: "Delete memory", enabled: () => view() === "memories", run: () => void remove() },
      { bind: "ctrl+g", title: "Show injected instruction preview", run: () => { setView("preview"); void fetchPreview() } },
      { bind: "ctrl+r", title: "Refresh", run: () => void refresh() },
      { bind: "tab", title: "Switch view", run: () => { setView(view() === "messages" ? "memories" : "messages"); setCursor(0); setPendingDelete(undefined) } },
      { bind: "shift+tab", title: "Switch view", run: () => { setView(view() === "messages" ? "memories" : "messages"); setCursor(0); setPendingDelete(undefined) } },
      { bind: "up", title: "Previous row", run: () => move(-1) },
      { bind: "down", title: "Next row", run: () => move(1) },
      { bind: "f1", title: "Toggle help", run: () => setHelp((value) => !value) },
      { bind: "escape", title: "Close or return to list", run: () => {
        if (view() === "preview") { setView("memories"); return }
        if (help()) { setHelp(false); return }
        props.context.ui.dialog.clear()
      } },
    ],
  }))

  return (
    <box paddingLeft={2} paddingRight={2} gap={1}>
      <box flexDirection="row" gap={1}>
        <text attributes={TextAttributes.BOLD} fg={theme.text.base}>Important memories</text>
        <text fg={props.context.theme.text.action.primary.focused ?? theme.text.base}>
          {view() === "messages" ? "Messages" : view() === "memories" ? "Saved" : "Instruction preview"}
        </text>
      </box>
      <text fg={theme.text.muted}>{props.context.ui.format.path(props.target.directory)} · {props.target.sessionID}</text>
      <text fg={theme.text.muted}>{usageLabel(previewUsage(preview()))}</text>
      <Show when={help()}>
        <box flexDirection="column" paddingLeft={1} backgroundColor={theme.background.raised.high}>
          <text fg={theme.text.base}>ctrl+x select · ctrl+b select all · ctrl+u clear · ctrl+a save</text>
          <text fg={theme.text.muted}>ctrl+d twice delete</text>
          <text fg={theme.text.muted}>ctrl+g instruction preview · ctrl+r refresh · tab messages/saved · ↑/↓ move · f1 help · esc close</text>
        </box>
      </Show>
      <Show when={view() === "messages" || view() === "memories"}>
        <box width="100%" border={["bottom"]} borderColor={borderMuted}>
          <input
            ref={(value: InputRenderable) => setInput(value)}
            width="100%"
            value={query()}
            onInput={setQuery}
            placeholder={view() === "messages" ? "Search user messages" : "Search saved memories"}
            placeholderColor={theme.text.muted}
            backgroundColor={formBackground}
            focusedBackgroundColor={formFocusedBackground}
            textColor={theme.text.formfield.base}
            focusedTextColor={theme.text.formfield.focused ?? theme.text.base}
            cursorColor={theme.text.formfield.base}
          />
        </box>
      </Show>
      <Show when={view() === "messages"}>
        <text fg={theme.text.muted}>{`Selected ${checkedCount()} user turn(s). A turn owns every agent reply until the next user message.`}</text>
      </Show>
      <scrollbox ref={(value: ScrollBoxRenderable) => setScroll(value)} maxHeight={view() === "preview" ? 24 : 14}>
        <Show when={view() === "messages"}>
          <For each={visible() as Turn[]}>
            {(turn, index) => (
              <box id={`message-${turn.seq}`} paddingLeft={1} backgroundColor={index() === cursor() ? theme.background.raised.high : undefined}>
                <text fg={index() === cursor() ? theme.text.base : theme.text.muted} wrapMode="word">
                  {`${checked().has(turn.seq) ? "[x] " : "[ ] "}U${turn.seq} · ${turn.text.replace(/\s+/g, " ").slice(0, 160)}`}
                </text>
                <text fg={theme.text.muted}>
                  {`${new Date(turn.createdAt).toISOString()} · tools: ${toolSummary(turn.tools)}${turn.imageIDs.length ? ` · images: ${turn.imageIDs.join(", ")}` : ""}`}
                </text>
              </box>
            )}
          </For>
        </Show>
        <Show when={view() === "memories"}>
          <For each={visible() as MemoryEntry[]}>
            {(entry, index) => (
              <box id={`memory-${entry.id}`} paddingLeft={1} backgroundColor={index() === cursor() ? theme.background.raised.high : undefined}>
                <text fg={index() === cursor() ? theme.text.base : theme.text.muted} wrapMode="word">
                  {`${pendingDelete() === entry.id ? "[ctrl+d again] " : ""}U${entry.seqs[0]}`}
                </text>
                <text fg={theme.text.muted}>{new Date(entry.updatedAt).toISOString()}</text>
              </box>
            )}
          </For>
        </Show>
        <Show when={view() === "preview"}>
          <text fg={theme.text.muted}>
            {`${usageLabel(previewUsage(preview()))} · updated ${preview()?.updatedAt ? new Date(preview()!.updatedAt).toISOString() : "never"}`}
          </text>
          <text fg={theme.text.base} wrapMode="word">{preview()?.text ?? "No instruction preview available."}</text>
        </Show>
      </scrollbox>
      <text fg={theme.text.muted}>
        {view() === "messages"
          ? "ctrl+x select · ctrl+b all · ctrl+u clear · ctrl+a save · tab saved · esc close"
          : view() === "memories"
            ? "ctrl+d twice delete · ctrl+g preview · ctrl+r refresh · esc close"
            : "esc return to saved list · f1 help"}
      </text>
    </box>
  )
}
