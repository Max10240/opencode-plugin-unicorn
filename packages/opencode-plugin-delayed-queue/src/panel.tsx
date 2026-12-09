/** @jsxImportSource @opentui/solid */
import { TextAttributes, type InputRenderable, type ScrollBoxRenderable } from "@opentui/core"
import type { Context } from "@opencode/plugin/tui/context"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import type { DelayedQueueBackground, DelayedQueueItem, DelayedQueueStatus, PauseReason } from "./controller.js"
import { DelayedQueueRpc } from "./rpc.js"

type PluginLocation = ReturnType<Context["data"]["location"]["default"]>

export function DelayedQueuePanel(props: {
  context: Context
  sessionID: string
  initial: DelayedQueueStatus
  location: PluginLocation
}) {
  const theme = props.context.theme.surface("dialog")
  const [items, setItems] = createSignal<readonly DelayedQueueItem[]>(props.initial.items)
  const [paused, setPaused] = createSignal(props.initial.paused)
  const [pauseReason, setPauseReason] = createSignal(props.initial.pauseReason)
  const [waitingFor, setWaitingFor] = createSignal<readonly DelayedQueueBackground[]>(props.initial.waitingFor)
  const [lastError, setLastError] = createSignal(props.initial.lastError)
  const [pendingDelete, setPendingDelete] = createSignal<string | undefined>()
  const [selected, setSelected] = createSignal<string | undefined>(props.initial.items[0]?.id)
  const [query, setQuery] = createSignal("")
  const [input, setInput] = createSignal<InputRenderable>()
  const [scroll, setScroll] = createSignal<ScrollBoxRenderable>()
  // Every mutation takes a slot so a reorder never races another action's snapshot. Moves chain
  // their own slots, so a rapid second keypress waits instead of being dropped.
  const [mutations, setMutations] = createSignal(0)
  const busy = () => mutations() > 0
  const begin = () => setMutations((value) => value + 1)
  const end = () => setMutations((value) => (value > 0 ? value - 1 : 0))
  let disposed = false
  let focusTimer: ReturnType<typeof setTimeout> | undefined
  let deleteTimer: ReturnType<typeof setTimeout> | undefined
  // Rapid presses must not drop or apply out of order, so moves run one after another.
  let moveChain: Promise<void> = Promise.resolve()
  let moveCount = 0

  const filtered = createMemo(() => {
    const needle = query().trim().toLowerCase()
    const current = items()
    return needle ? current.filter((item) => item.text.toLowerCase().includes(needle)) : current
  })
  const selectedItem = () => filtered().find((item) => item.id === selected())

  const ensureSelection = () => {
    const visible = filtered()
    if (!visible.some((item) => item.id === selected())) setSelected(visible[0]?.id)
  }

  function applyState(state: DelayedQueueStatus) {
    setItems(state.items)
    setPaused(state.paused)
    setPauseReason(state.pauseReason)
    setWaitingFor(state.waitingFor)
    setLastError(state.lastError)
    if (state.items.every((item) => item.id !== pendingDelete())) clearPendingDelete()
  }

  function clearPendingDelete() {
    if (deleteTimer !== undefined) clearTimeout(deleteTimer)
    deleteTimer = undefined
    setPendingDelete(undefined)
  }

  function armPendingDelete(id: string) {
    clearPendingDelete()
    setPendingDelete(id)
    deleteTimer = setTimeout(() => {
      deleteTimer = undefined
      setPendingDelete(undefined)
    }, 3_000)
  }

  createEffect(() => {
    // Re-select a visible row when the query or the queue changes.
    filtered()
    ensureSelection()
  })

  createEffect(() => {
    if (items().length === 0) props.context.ui.dialog.clear()
  })

  createEffect(() => {
    const sessionID = props.sessionID
    const rpc = props.context.client.rpc(DelayedQueueRpc)
    let active = true
    const stop = rpc.events.on("changed", (event) => {
      const data = event.data as { sessionID: string; state: DelayedQueueStatus }
      if (!active || data.sessionID !== sessionID) return
      applyState(data.state)
    })
    onCleanup(() => {
      active = false
      stop()
    })
  })

  createEffect(() => {
    const id = selected()
    // Banners and reordering change the row layout; keep the selection in view.
    items()
    paused()
    pendingDelete()
    waitingFor()
    const box = scroll()
    if (!id || !box) return
    const timer = setTimeout(() => {
      if (!box.isDestroyed) box.scrollChildIntoView(`delayed-queue-item-${id}`)
    }, 0)
    onCleanup(() => clearTimeout(timer))
  })

  function move(delta: number) {
    const visible = filtered()
    if (visible.length === 0) return
    const current = visible.findIndex((item) => item.id === selected())
    if (current < 0) {
      setSelected(visible[0]?.id)
      return
    }
    const index = Math.max(0, Math.min(visible.length - 1, current + delta))
    setSelected(visible[index]?.id)
  }

  async function deleteSelected() {
    if (busy() || disposed) return
    const item = selectedItem()
    if (!item) return
    if (pendingDelete() !== item.id) {
      armPendingDelete(item.id)
      return
    }
    clearPendingDelete()
    const visible = filtered()
    const index = visible.findIndex((entry) => entry.id === item.id)
    const next = visible[index + 1] ?? visible[index - 1]
    begin()
    try {
      const state = (await props.context.client.rpc(DelayedQueueRpc).remove(
        { sessionID: props.sessionID, ids: [item.id] },
        { location: props.location },
      )) as DelayedQueueStatus
      if (disposed) return
      applyState(state)
      const remaining = filtered()
      setSelected(next && remaining.some((entry) => entry.id === next.id) ? next.id : remaining[0]?.id)
      props.context.ui.toast.show({ message: "Delayed prompt deleted", variant: "info" })
    } catch (error) {
      if (!disposed) {
        props.context.ui.toast.show({ message: describe(error, "Could not delete the delayed prompt"), variant: "error" })
      }
    } finally {
      if (!disposed) end()
    }
  }

  async function steerSelected() {
    if (busy() || disposed) return
    const item = selectedItem()
    if (!item) return
    begin()
    try {
      const state = (await props.context.client.rpc(DelayedQueueRpc).deliver(
        { sessionID: props.sessionID, id: item.id },
        { location: props.location },
      )) as DelayedQueueStatus
      if (disposed) return
      applyState(state)
      if (state.items.some((entry) => entry.id === item.id)) {
        props.context.ui.toast.show({ message: "Delayed prompt is still waiting", variant: "warning" })
        return
      }
      props.context.ui.dialog.clear()
    } catch (error) {
      if (!disposed) {
        props.context.ui.toast.show({ message: describe(error, "Could not send the delayed prompt"), variant: "error" })
      }
    } finally {
      if (!disposed) end()
    }
  }

  function moveSelected(direction: "up" | "down") {
    if (disposed) return
    // Hidden rows would make "one position" ambiguous, so reordering needs the full queue.
    if (query().trim()) {
      props.context.ui.toast.show({ message: "Clear the search to reorder delayed prompts", variant: "info" })
      return
    }
    // Wait for a non-move action (delete, steer, pause, clear) instead of racing its snapshot.
    if (busy() && moveCount === 0) return
    moveCount += 1
    begin()
    moveChain = moveChain
      .then(async () => {
        if (disposed) return
        // Read the selection when the move runs so repeated presses follow the same message.
        const item = selectedItem()
        if (!item) return
        const visible = filtered()
        const index = visible.findIndex((entry) => entry.id === item.id)
        const target = index + (direction === "up" ? -1 : 1)
        if (index < 0 || target < 0 || target >= visible.length) return
        try {
          const state = (await props.context.client.rpc(DelayedQueueRpc).move(
            { sessionID: props.sessionID, id: item.id, direction },
            { location: props.location },
          )) as DelayedQueueStatus
          if (disposed) return
          applyState(state)
          // Selection is keyed by id, so the cursor stays on the moved message.
          setSelected(item.id)
        } catch (error) {
          if (!disposed) {
            props.context.ui.toast.show({ message: describe(error, "Could not reorder delayed prompts"), variant: "error" })
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        moveCount -= 1
        end()
      })
  }

  async function clearAll() {
    if (busy() || disposed || items().length === 0) return
    clearPendingDelete()
    const count = items().length
    begin()
    try {
      const confirmed = await props.context.ui.dialog.confirm({
        title: "Clear all delayed prompts?",
        message: `${count} ${count === 1 ? "message" : "messages"} will be removed from this session's queue.`,
        label: { confirm: "Clear all", cancel: "Cancel" },
      })
      if (confirmed !== true || disposed) return
      const state = (await props.context.client.rpc(DelayedQueueRpc).clear(
        { sessionID: props.sessionID },
        { location: props.location },
      )) as DelayedQueueStatus
      if (disposed) return
      applyState(state)
      props.context.ui.toast.show({
        message: `Cleared ${count} delayed ${count === 1 ? "message" : "messages"}`,
        variant: "info",
      })
    } catch (error) {
      if (!disposed) {
        props.context.ui.toast.show({ message: describe(error, "Could not clear the delayed queue"), variant: "error" })
      }
    } finally {
      if (!disposed) end()
    }
  }

  async function togglePause() {
    if (busy() || disposed) return
    begin()
    try {
      const rpc = props.context.client.rpc(DelayedQueueRpc)
      const state = (paused()
        ? await rpc.resume({ sessionID: props.sessionID }, { location: props.location })
        : await rpc.pause({ sessionID: props.sessionID }, { location: props.location })) as DelayedQueueStatus
      if (disposed) return
      applyState(state)
      props.context.ui.toast.show({
        message: state.paused
          ? "Paused the whole delayed queue · messages stay queued"
          : "Resumed the whole delayed queue",
        variant: state.paused ? "info" : "success",
      })
    } catch (error) {
      if (!disposed) {
        props.context.ui.toast.show({ message: describe(error, "Could not change the delayed queue"), variant: "error" })
      }
    } finally {
      if (!disposed) end()
    }
  }

  const commands = () => [
    { bind: "shift+up", title: "Move selected delayed prompt up", run: () => void moveSelected("up") },
    { bind: "shift+down", title: "Move selected delayed prompt down", run: () => void moveSelected("down") },
    { bind: "ctrl+d", title: "Delete selected delayed prompt", run: () => void deleteSelected() },
    { bind: "ctrl+s", title: "Steer selected delayed prompt", run: () => void steerSelected() },
    { bind: "ctrl+p", title: paused() ? "Resume delayed queue" : "Pause delayed queue", run: () => void togglePause() },
    { bind: "ctrl+shift+d", title: "Clear all delayed prompts", run: () => void clearAll() },
    { bind: "escape", title: "Close delayed prompts", run: () => props.context.ui.dialog.clear() },
  ]
  const navigation = () => [
    { bind: "up", title: "Previous delayed prompt", run: () => move(-1) },
    { bind: "down", title: "Next delayed prompt", run: () => move(1) },
    { bind: "return", title: "Steer selected delayed prompt", run: () => void steerSelected() },
  ]

  props.context.keymap.layer(() => ({
    mode: "modal",
    target: input,
    priority: 20,
    commands: [
      ...commands(),
      ...navigation(),
      { bind: "tab", title: "Focus delayed prompt list", run: () => scroll()?.focus() },
    ],
  }))
  props.context.keymap.layer(() => ({
    mode: "modal",
    target: scroll,
    priority: 20,
    commands: [
      ...commands(),
      ...navigation(),
      { bind: "tab", title: "Focus delayed prompt search", run: () => input()?.focus() },
    ],
  }))

  onMount(() => {
    props.context.ui.dialog.set({ size: "large", centered: true })
    focusTimer = setTimeout(() => input()?.focus(), 1)
  })
  onCleanup(() => {
    disposed = true
    if (focusTimer !== undefined) clearTimeout(focusTimer)
    focusTimer = undefined
    if (deleteTimer !== undefined) clearTimeout(deleteTimer)
    deleteTimer = undefined
  })

  return (
    <box paddingLeft={2} paddingRight={2} gap={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text attributes={TextAttributes.BOLD} fg={theme.text.base}>Delayed prompts</text>
        <text fg={theme.text.muted}>{`${items().length} queued${paused() ? " · paused" : ""}${busy() ? " · working" : ""}`}</text>
      </box>
      <Show when={paused()}>
        <box flexDirection="column" paddingLeft={1} paddingRight={1} backgroundColor={theme.background.raised.high}>
          <box flexDirection="row" gap={1}>
            <text attributes={TextAttributes.BOLD} fg={theme.text.feedback?.warning?.base ?? theme.text.muted}>⏸ Whole queue paused</text>
            <text fg={theme.text.muted}>{pauseReasonLabel(pauseReason())}</text>
          </box>
          <text fg={theme.text.muted}>
            {`${items().length} message${items().length === 1 ? "" : "s"} stay${items().length === 1 ? "s" : ""} queued · automatic delivery is off · ctrl+s still sends one now`}
          </text>
          <Show when={lastError()}>
            {(error) => (
              <text fg={theme.text.feedback?.error?.base ?? theme.text.base}>
                {`Last delivery error: ${error().replaceAll("\n", " ").trim()}`}
              </text>
            )}
          </Show>
        </box>
      </Show>
      <Show when={pendingDelete()}>
        {(pending) => {
          const target = () => items().find((item) => item.id === pending())
          return (
            <box paddingLeft={1} paddingRight={1} backgroundColor={theme.background.raised.high}>
              <text fg={theme.text.feedback?.warning?.base ?? theme.text.muted}>
                {`Press ctrl+d again to delete “${target()?.text.replaceAll("\n", " ").slice(0, 40) ?? ""}”`}
              </text>
            </box>
          )
        }}
      </Show>
      <input
        ref={setInput}
        value={query()}
        onInput={(value) => setQuery(value)}
        onSubmit={() => void steerSelected()}
        placeholder="Search delayed prompts..."
        placeholderColor={theme.text.muted}
        backgroundColor={theme.background?.formfield?.base ?? theme.background?.base}
        focusedBackgroundColor={theme.background?.formfield?.focused ?? theme.background?.raised?.high}
        textColor={theme.text.formfield.base}
        focusedTextColor={theme.text?.formfield?.focused ?? theme.text.formfield.base}
        cursorColor={theme.text.formfield.base}
      />
      <Show when={waitingFor().length > 0}>
        {(_hasWaiting) => (
          <box flexDirection="column" paddingLeft={1} paddingRight={1}>
            <text fg={theme.text.muted}>
              {`Waiting for ${waitingFor().length} background ${waitingFor().length === 1 ? "job" : "jobs"}:`}
            </text>
            <For each={waitingFor()}>
              {(work) => <text fg={theme.text.muted}>{`  • ${workLabel(work)}`}</text>}
            </For>
          </box>
        )}
      </Show>
      <scrollbox ref={setScroll} focusable maxHeight={18} scrollbarOptions={{ visible: false }}>
        <Show
          when={filtered().length > 0}
          fallback={<text fg={theme.text.muted}>{query().trim() ? "No matching delayed prompts" : "No delayed prompts"}</text>}
        >
          <For each={filtered()}>
            {(item, index) => {
              const active = () => item.id === selected()
              return (
                <box
                  id={`delayed-queue-item-${item.id}`}
                  flexDirection="row"
                  paddingLeft={1}
                  paddingRight={1}
                  backgroundColor={active() ? theme.background.raised.high : undefined}
                  onMouseUp={() => setSelected(item.id)}
                >
                  <text fg={active() ? theme.text.base : theme.text.muted} flexGrow={1} flexShrink={1} minWidth={0} wrapMode="none" truncate>
                    {`${active() ? "▶ " : "  "}${item.text.replaceAll("\n", " ")}`}
                  </text>
                  <text fg={theme.text.muted}>{`${index() + 1} of ${filtered().length}`}</text>
                </box>
              )
            }}
          </For>
        </Show>
      </scrollbox>
      <box flexDirection="column">
        <box flexDirection="row" gap={2}>
          <text fg={theme.text.muted}>↑/↓ select</text>
          <text fg={theme.text.muted}>tab focus</text>
          <text fg={theme.text.muted} onMouseUp={() => void steerSelected()}>ctrl+s steer</text>
          <text fg={theme.text.muted} onMouseUp={() => void deleteSelected()}>
            {pendingDelete() ? "ctrl+d confirm delete" : "ctrl+d delete"}
          </text>
          <text fg={theme.text.muted} onMouseUp={() => void togglePause()}>{`ctrl+p ${paused() ? "resume" : "pause"} queue`}</text>
          <text fg={theme.text.muted} onMouseUp={() => props.context.ui.dialog.clear()}>esc close</text>
        </box>
        <box flexDirection="row" gap={2}>
          <text fg={theme.text.muted}>{query().trim() ? "shift+↑/↓ move (needs no search)" : "shift+↑/↓ move"}</text>
          <text fg={theme.text.muted} onMouseUp={() => void clearAll()}>ctrl+shift+d clear all</text>
        </box>
      </box>
    </box>
  )
}

function workLabel(work: DelayedQueueBackground): string {
  const detail = work.label ?? work.command ?? work.description ?? work.path ?? work.kind
  return `${work.kind}: ${detail}`
}

function pauseReasonLabel(reason: PauseReason | undefined) {
  switch (reason) {
    case "interrupted":
      return "after an interrupt"
    case "failed":
      return "after a failure"
    case "restart":
      return "after a restart"
    case "delivery":
      return "after delivery failures"
    case "manual":
      return "manually"
    default:
      return "no reason recorded"
  }
}

function describe(error: unknown, fallback: string) {
  const message = error instanceof Error ? error.message : String(error)
  if (!message || message === "undefined" || message === "null") return fallback
  return message
}
