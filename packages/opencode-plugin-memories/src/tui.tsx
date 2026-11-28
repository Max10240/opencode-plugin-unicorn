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
type Preview = { text: string; chars: number; estimatedTokens: number; updatedAt: number; count: number }
type View = "messages" | "memories" | "detail" | "preview"

export default Plugin.define({ id: "max10240.memories.tui", setup: setupMemoriesTui })

export function setupMemoriesTui(context: Context) {
  if (context.options.enabled === false) return
  const keybind = typeof context.options.keybind === "string" && context.options.keybind.trim()
    ? context.options.keybind.trim()
    : DEFAULT_KEYBIND
  const slotCleanup = typeof context.ui?.slot === "function"
    ? context.ui.slot({
        append: "prompt.footer.status",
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
  const [count, setCount] = createSignal(0)
  const sessionID = createMemo(() => {
    const route = props.context.ui.router.current()
    return route.type === "session" ? route.sessionID : undefined
  })
  const refresh = async () => {
    const id = sessionID()
    if (!id) {
      setCount(0)
      return
    }
    try {
      const session = await props.context.client.session.get({ sessionID: id })
      const directory = session?.location?.directory
      if (!directory) return
      const result = await props.context.client.rpc(MemoriesRpc).list(
        { sessionID: id, directory },
        { location: props.context.location },
      ) as { entries: readonly unknown[] }
      if (sessionID() === id) setCount(result.entries.length)
    } catch {
      setCount(0)
    }
  }
  createEffect(() => { sessionID(); void refresh() })
  onMount(() => {
    const timer = setInterval(() => void refresh(), 1_000)
    onCleanup(() => clearInterval(timer))
  })
  return (
    <Show when={count() > 0}>
      <text fg={props.context.theme.surface("dialog").text.muted}>{`memories ${count()}`}</text>
    </Show>
  )
}

function MemoriesPanel(props: { context: Context; target: Target }) {
  const [view, setView] = createSignal<View>("messages")
  const [entries, setEntries] = createSignal<MemoryEntry[]>([])
  const [turns, setTurns] = createSignal<Turn[]>([])
  const [preview, setPreview] = createSignal<Preview>()
  const [query, setQuery] = createSignal("")
  const [imageOnly, setImageOnly] = createSignal(false)
  const [cursor, setCursor] = createSignal(0)
  const [checked, setChecked] = createSignal<Set<number>>(new Set())
  const [detail, setDetail] = createSignal("")
  const [note, setNote] = createSignal("")
  const [tags, setTags] = createSignal("")
  const [ttl, setTtl] = createSignal("")
  const [help, setHelp] = createSignal(false)
  const [pendingDelete, setPendingDelete] = createSignal<string>()
  const [input, setInput] = createSignal<InputRenderable>()
  const [noteInput, setNoteInput] = createSignal<InputRenderable>()
  const [tagsInput, setTagsInput] = createSignal<InputRenderable>()
  const [ttlInput, setTtlInput] = createSignal<InputRenderable>()
  const [ttlArmed, setTtlArmed] = createSignal(false)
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
      .filter((turn) => !imageOnly() || turn.imageIDs.length > 0)
      .filter((turn) => !value || turn.text.toLowerCase().includes(value))
    return entries().filter((entry) =>
      !value || entry.seqs.some((seq) => String(seq).includes(value)) ||
      (entry.note ?? "").toLowerCase().includes(value) || (entry.tags ?? []).some((tag) => tag.toLowerCase().includes(value)),
    )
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
    setTimeout(() => {
      const target = input()
      if (target && !target.isDestroyed) target.focus()
    }, 50)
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

  const setMemoryTtl = async () => {
    const entry = activeEntry()
    if (!entry) return
    const minutes = Number(ttl())
    try {
      await rpc().update({
        ...base(),
        id: entry.id,
        ...(Number.isFinite(minutes) && minutes > 0 ? { ttlMs: minutes * 60_000 } : { clearExpiry: true }),
      }, { location: props.context.location })
      await Promise.all([fetchEntries(), fetchPreview()])
      void props.context.ui.toast.show({ message: minutes > 0 ? `TTL set to ${minutes} minutes` : "TTL cleared", variant: "success" })
    } catch (error) {
      notify(error)
    }
  }

  const add = async () => {
    const seqs = [...checked()].sort((a, b) => a - b)
    if (seqs.length === 0) {
      void props.context.ui.toast.show({ message: "Select user messages with ctrl+x first", variant: "warning" })
      return
    }
    try {
      const parsedTags = tags().split(/[,\s]+/).map((tag) => tag.trim()).filter(Boolean)
      const ttlMinutes = Number(ttl())
      await rpc().add({
        ...base(),
        seqs,
        ...(note().trim() ? { note: note().trim() } : {}),
        ...(parsedTags.length ? { tags: parsedTags } : {}),
        ...(Number.isFinite(ttlMinutes) && ttlMinutes > 0 ? { ttlMs: ttlMinutes * 60_000 } : {}),
      }, { location: props.context.location })
      const target = "Important memories"
      void props.context.ui.toast.show({ message: `Saved ${seqs.length} user turn${seqs.length === 1 ? "" : "s"} to ${target}`, variant: "success" })
      setChecked(new Set<number>())
      setNote("")
      setTags("")
      setTtl("")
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
      setDetail("")
      await fetchPreview()
    } catch (error) {
      notify(error)
    }
  }

  const rename = async () => {
    if (view() !== "memories") return
    const entry = activeEntry()
    if (!entry) return
    try {
      const parsedTags = tags().split(/[,\s]+/).map((tag) => tag.trim()).filter(Boolean)
      await rpc().update({
        ...base(),
        id: entry.id,
        note: note(),
        tags: parsedTags,
      }, { location: props.context.location })
      await Promise.all([fetchEntries(), fetchPreview()])
    } catch (error) {
      notify(error)
    }
  }

  const showDetail = async () => {
    if (view() !== "memories") return
    const entry = activeEntry()
    if (!entry) return
    try {
      const result = await rpc().detail({ ...base(), id: entry.id }, { location: props.context.location }) as { text: string }
      setDetail(result.text)
      setView("detail")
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
    setTtlArmed(false)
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
      { bind: "ctrl+e", title: "Update memory note", enabled: () => view() === "memories", run: () => {
        setNote(activeEntry()?.note ?? "")
        setView("memories")
        setTimeout(() => { const target = noteInput(); if (target && !target.isDestroyed) target.focus() }, 0)
      } },
      { bind: "ctrl+t", title: "Edit memory tags", enabled: () => view() === "memories", run: () => {
        setTags((activeEntry()?.tags ?? []).join(", "))
        setView("memories")
        setTimeout(() => { const target = tagsInput(); if (target && !target.isDestroyed) target.focus() }, 0)
      } },
      { bind: "ctrl+f", title: "Toggle image-only filter", enabled: () => view() === "messages", run: () => setImageOnly((value) => !value) },
      { bind: "ctrl+g", title: "Show injected instruction preview", run: () => { setView("preview"); void fetchPreview() } },
      { bind: "ctrl+y", title: "Set memory TTL in minutes", enabled: () => view() === "memories", run: () => {
        if (ttlArmed()) {
          setTtlArmed(false)
          void setMemoryTtl()
          return
        }
        const expires = activeEntry()?.expiresAt
        setTtl(expires ? String(Math.max(1, Math.ceil((expires - Date.now()) / 60_000))) : "0")
        setTtlArmed(true)
        void props.context.ui.toast.show({ message: "Type TTL minutes, then press ctrl+y again to apply", variant: "warning" })
        setTimeout(() => { const target = ttlInput(); if (target && !target.isDestroyed) target.focus() }, 0)
      } },
      { bind: "ctrl+r", title: "Refresh", run: () => void refresh() },
      { bind: "return", title: "Show full memory detail", enabled: () => view() === "memories", run: () => void showDetail() },
      { bind: "tab", title: "Switch view", run: () => { setView(view() === "messages" ? "memories" : "messages"); setCursor(0); setDetail(""); setPendingDelete(undefined); setTtlArmed(false) } },
      { bind: "shift+tab", title: "Switch view", run: () => { setView(view() === "messages" ? "memories" : "messages"); setCursor(0); setDetail(""); setPendingDelete(undefined); setTtlArmed(false) } },
      { bind: "up", title: "Previous row", run: () => move(-1) },
      { bind: "down", title: "Next row", run: () => move(1) },
      { bind: "f1", title: "Toggle help", run: () => setHelp((value) => !value) },
      { bind: "escape", title: "Close or return to list", run: () => {
        if (view() === "detail" || view() === "preview") { setView("memories"); return }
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
          {view() === "messages" ? "Messages" : view() === "memories" ? "Saved" : view() === "detail" ? "Detail" : "Instruction preview"}
        </text>
      </box>
      <text fg={theme.text.muted}>{props.context.ui.format.path(props.target.directory)} · {props.target.sessionID}</text>
      <Show when={help()}>
        <box flexDirection="column" paddingLeft={1} backgroundColor={theme.background.raised.high}>
          <text fg={theme.text.base}>ctrl+x select · ctrl+b select all · ctrl+u clear · ctrl+a save</text>
          <text fg={theme.text.muted}>ctrl+f images only · enter detail · ctrl+e note · ctrl+t tags · ctrl+y TTL · ctrl+d twice delete</text>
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
            placeholder={view() === "messages" ? "Search user messages (ctrl+f: images only)" : "Search saved memories"}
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
      <Show when={view() === "memories"}>
        <box flexDirection="column" gap={0}>
          <box width="100%" border={["bottom"]} borderColor={borderMuted}>
            <input ref={(value: InputRenderable) => setNoteInput(value)} width="100%" value={note()} onInput={setNote} placeholder="Note for the selected memory (ctrl+e to apply)" placeholderColor={theme.text.muted} backgroundColor={formBackground} focusedBackgroundColor={formFocusedBackground} textColor={theme.text.formfield.base} focusedTextColor={theme.text.formfield.focused ?? theme.text.base} cursorColor={theme.text.formfield.base} />
          </box>
          <box width="100%" border={["bottom"]} borderColor={borderMuted}>
            <input ref={(value: InputRenderable) => setTagsInput(value)} width="100%" value={tags()} onInput={setTags} placeholder="Comma-separated tags (ctrl+t to apply)" placeholderColor={theme.text.muted} backgroundColor={formBackground} focusedBackgroundColor={formFocusedBackground} textColor={theme.text.formfield.base} focusedTextColor={theme.text.formfield.focused ?? theme.text.base} cursorColor={theme.text.formfield.base} />
            <input ref={(value: InputRenderable) => setTtlInput(value)} width="100%" value={ttl()} onInput={setTtl} placeholder="TTL minutes, 0 clears (ctrl+y to apply)" placeholderColor={theme.text.muted} backgroundColor={formBackground} focusedBackgroundColor={formFocusedBackground} textColor={theme.text.formfield.base} focusedTextColor={theme.text.formfield.focused ?? theme.text.base} cursorColor={theme.text.formfield.base} />
          </box>
        </box>
      </Show>
      <scrollbox ref={(value: ScrollBoxRenderable) => setScroll(value)} maxHeight={view() === "detail" || view() === "preview" ? 24 : 14}>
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
                  {`${pendingDelete() === entry.id ? "[ctrl+d again] " : ""}${entry.note ? `${entry.note} · ` : ""}${entry.tags?.length ? `[${entry.tags.join(", ")}] · ` : ""}U${entry.seqs.join(", U")}`}
                </text>
                <text fg={theme.text.muted}>
                  {`${entry.seqs.length} turn(s) · ${new Date(entry.updatedAt).toISOString()}${entry.expiresAt ? ` · expires ${new Date(entry.expiresAt).toISOString()}` : ""}`}
                </text>
              </box>
            )}
          </For>
        </Show>
        <Show when={view() === "detail"}>
          <text fg={theme.text.base} wrapMode="word">{detail()}</text>
        </Show>
        <Show when={view() === "preview"}>
          <text fg={theme.text.muted}>
            {`${preview()?.count ?? 0} memories · ${preview()?.chars ?? 0} chars · ~${preview()?.estimatedTokens ?? 0} tokens · updated ${preview()?.updatedAt ? new Date(preview()!.updatedAt).toISOString() : "never"}`}
          </text>
          <text fg={theme.text.base} wrapMode="word">{preview()?.text ?? "No instruction preview available."}</text>
        </Show>
      </scrollbox>
      <text fg={theme.text.muted}>
        {view() === "messages"
          ? "ctrl+x select · ctrl+b all · ctrl+u clear · ctrl+a save · ctrl+f images · tab saved · esc close"
          : view() === "memories"
            ? "enter detail · ctrl+e note · ctrl+t tags · ctrl+y TTL · ctrl+d twice delete · ctrl+g preview · ctrl+r refresh · esc close"
            : "esc return to saved list · f1 help"}
      </text>
    </box>
  )
}
