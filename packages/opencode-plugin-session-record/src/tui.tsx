import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { TextAttributes, type InputRenderable, type ScrollBoxRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { SessionRecordRpc } from "./rpc.js"
import { resolveOptions } from "./options.js"
import type { RecordingList, RecordingStatusResult, RecordingSummary } from "./types.js"

export const COMMAND_ID = "max10240.session-record.open"
export const SLASH_COMMAND = "record-session-transcript"

type View = "session" | "all" | "files"
type Action = "stop" | "delete"
type Pending = { readonly action: Action; readonly id: string }

export default Plugin.define({
  id: "max10240.session-record.tui",
  setup(context) {
    return setupSessionRecordTui(context)
  },
})

export function setupSessionRecordTui(context: Context) {
  if (!resolveOptions(context.options).enabled) return
  const options = resolveOptions(context.options)

  context.keymap.layer(() => ({
    mode: "global",
    priority: 10,
    commands: [
      {
        id: COMMAND_ID,
        title: "Record Session Transcript",
        description: "Record every model request for a session and inspect the transcript diffs",
        group: "Session",
        bind: options.keybind === false ? false : options.keybind,
        palette: true,
        slash: { name: SLASH_COMMAND, arguments: true },
        run: () => {
          openPanel(context, "session")
        },
      },
    ],
  }))

  if (typeof context.ui?.slot !== "function") return
  try {
    return context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => <RecordFooter context={context} sessionID={input.sessionID} />,
    })
  } catch {
    return
  }
}

function openPanel(context: Context, initialView: View, sessionID = currentSessionID(context)) {
  context.ui.dialog.show(() => (
    <RecordPanel context={context} initialView={initialView} sessionID={sessionID} />
  ))
}

function currentSessionID(context: Context): string | undefined {
  const route = context.ui.router.current()
  return route.type === "session" ? route.sessionID : undefined
}

function describe(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message
      : error && typeof error === "object" && "message" in error && typeof (error as { message?: unknown }).message === "string"
        ? (error as { message: string }).message
        : undefined
  if (message === undefined) return "Session record command failed"
  if (message.includes("unavailable") || message.includes("not registered") || message.includes("is unavailable")) {
    return "Session-record server plugin is not loaded for this project. Restart OpenCode after updating Unicorn, then try again."
  }
  return message
}

type LocationOption = { readonly directory: string }

/** The session's own location; a TUI cwd may be a symlinked variant of it. */
async function sessionLocation(context: Context, sessionID: string | undefined): Promise<LocationOption | undefined> {
  // The TUI resolves its cwd through symlinks; use that location so the RPC lands on
  // the same plugin instance that serves the session.
  if (context.location?.directory) return { directory: context.location.directory }
  if (sessionID !== undefined) {
    try {
      const info = await context.client.session.get({ sessionID })
      const directory = info?.location?.directory
      if (typeof directory === "string" && directory) return { directory }
    } catch {
      // Fall back to no explicit location below.
    }
  }
  return undefined
}

function rpcOptions(location: LocationOption | undefined) {
  return location === undefined ? undefined : { location }
}

async function statusFor(context: Context, sessionID: string): Promise<RecordingStatusResult> {
  const location = await sessionLocation(context, sessionID)
  return (await context.client.rpc(SessionRecordRpc).status({ sessionID }, rpcOptions(location))) as RecordingStatusResult
}

async function listFor(
  context: Context,
  input: Record<string, unknown>,
  location: LocationOption | undefined,
): Promise<RecordingSummary[]> {
  return ((await context.client.rpc(SessionRecordRpc).list(input, rpcOptions(location))) as RecordingList).recordings
}

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, "0")}s`
  return `${seconds}s`
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

function formatStarted(at: number): string {
  const date = new Date(at)
  return `${date.toISOString().slice(0, 10)} ${date.toTimeString().slice(0, 8)}`
}

function statusLabel(recording: RecordingSummary): string {
  if (recording.status === "recording") return "recording"
  if (recording.status === "interrupted") return "interrupted"
  return recording.endReason === "session-deleted" ? "session deleted" : "stopped"
}

function isActive(recording: RecordingSummary): boolean {
  return recording.status === "recording"
}

function sessionLabel(recording: RecordingSummary): string {
  return recording.title?.trim() || recording.sessionID
}

function RecordFooter(props: { context: Context; sessionID?: string }) {
  const theme = props.context.theme
  const [active, setActive] = createSignal<RecordingSummary[]>([])
  const [now, setNow] = createSignal(Date.now())
  let request = 0
  let failures = 0
  let retryAt = 0
  let disposed = false

  const sessionID = () => props.sessionID ?? currentSessionID(props.context)
  const refresh = async () => {
    const id = sessionID()
    if (!id) {
      if (!disposed) setActive([])
      return
    }
    if (Date.now() < retryAt) return
    const current = ++request
    try {
      const result = await statusFor(props.context, id)
      if (disposed || current !== request || sessionID() !== id) return
      failures = 0
      retryAt = 0
      setActive(result.active)
    } catch {
      failures += 1
      retryAt = Date.now() + Math.min(30_000, 1_000 * 2 ** Math.min(failures, 5))
      if (!disposed && current === request && sessionID() === id) setActive([])
    }
  }

  createEffect(() => {
    sessionID()
    void refresh()
  })

  onMount(() => {
    const timer = setInterval(() => {
      setNow(Date.now())
      void refresh()
    }, 2_000)
    let stop: (() => void) | undefined
    try {
      stop = props.context.data?.listen(({ details }) => {
        const type = String(details.type)
        if (type.startsWith("session.") || type.startsWith("rpc.max10240.session-record")) void refresh()
      })
    } catch {
      // The interval still keeps the badge current.
    }
    onCleanup(() => {
      disposed = true
      clearInterval(timer)
      stop?.()
    })
  })

  const label = () => {
    const current = active()[0]
    if (!current) return ""
    const duration = formatDuration(now() - current.startedAt)
    return `● REC ${duration} · ${current.calls}`
  }
  return (
    <Show when={active().length > 0}>
      <box flexShrink={0} paddingLeft={1} paddingRight={1} backgroundColor={theme.background.raised.high}>
        <text fg={theme.text.feedback.warning.base} attributes={TextAttributes.BOLD} wrapMode="none">
          {label()}
        </text>
      </box>
    </Show>
  )
}

function RecordPanel(props: { context: Context; initialView: View; sessionID?: string }) {
  const theme = props.context.theme.surface("dialog")
  const [view, setView] = createSignal<View>(props.initialView)
  const [recordings, setRecordings] = createSignal<RecordingSummary[]>([])
  const [selected, setSelected] = createSignal(0)
  const [pending, setPending] = createSignal<Pending>()
  const [starting, setStarting] = createSignal(false)
  const [directory, setDirectory] = createSignal("")
  const [loading, setLoading] = createSignal(true)
  const [working, setWorking] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const [location, setLocation] = createSignal<LocationOption | undefined>(
    props.context.location ? { directory: props.context.location.directory } : undefined,
  )
  const [now, setNow] = createSignal(Date.now())
  const [help, setHelp] = createSignal(false)
  let listTarget: ScrollBoxRenderable | undefined
  let directoryInput: InputRenderable | undefined
  let previousView: View = props.initialView === "files" ? "session" : "session"
  let pendingTimer: ReturnType<typeof setTimeout> | undefined
  let scrollTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  const formBackground = theme.background?.formfield?.base ?? theme.background?.base
  const formFocusedBackground = theme.background?.formfield?.focused ?? theme.background?.raised?.high
  const formFocusedText = theme.text?.formfield?.focused ?? theme.text.formfield.base
  const accent = theme.text?.action?.primary?.focused ?? theme.text.base
  const muted = theme.text.muted
  const borderMuted =
    (theme.border && typeof theme.border === "object" && "base" in theme.border ? theme.border.base : theme.border) ?? muted

  const sessionID = createMemo(() => props.sessionID ?? currentSessionID(props.context))
  const entries = createMemo(() => {
    const items = recordings().slice()
    items.sort((left, right) => Number(isActive(right)) - Number(isActive(left)) || right.startedAt - left.startedAt)
    return items
  })
  const selectedItem = createMemo(() => entries()[selected()])
  const activeForSession = createMemo(() => {
    const id = sessionID()
    return id === undefined ? undefined : recordings().find((item) => item.sessionID === id && isActive(item))
  })

  const clearPending = () => {
    if (pendingTimer !== undefined) clearTimeout(pendingTimer)
    pendingTimer = undefined
    setPending(undefined)
  }

  const refresh = async () => {
    if (disposed) return
    const target = sessionID()
    if (view() === "session" && target === undefined) {
      setRecordings([])
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const input =
        view() === "session"
          ? { sessionID: target }
          : view() === "all"
            ? { active: true }
            : {}
      const listed = await listFor(props.context, input, location())
      if (disposed) return
      setRecordings(listed)
      setError(undefined)
    } catch (cause) {
      if (!disposed) setError(describe(cause))
    } finally {
      if (!disposed) setLoading(false)
    }
  }

  const switchView = (next: View) => {
    if (next === view()) return
    if (view() !== "files") previousView = view()
    setView(next)
    setSelected(0)
    clearPending()
    void refresh()
  }

  const toggleAll = () => {
    switchView(view() === "all" ? "session" : "all")
  }

  const toggleFiles = () => {
    switchView(view() === "files" ? previousView : "files")
  }

  const moveSelection = (delta: number) => {
    const count = entries().length
    if (count === 0) return
    setSelected((value) => Math.min(count - 1, Math.max(0, value + delta)))
  }

  const execute = async (action: Action, item: RecordingSummary) => {
    if (working()) return
    setWorking(true)
    try {
      const targetLocation = await sessionLocation(props.context, item.sessionID)
      if (action === "stop") {
        await props.context.client.rpc(SessionRecordRpc).stop({ recordingID: item.recordingID }, rpcOptions(targetLocation))
        void props.context.ui.toast.show({ message: "Recording stopped", variant: "info" })
      } else {
        await props.context.client.rpc(SessionRecordRpc).remove({ recordingID: item.recordingID }, rpcOptions(targetLocation))
        void props.context.ui.toast.show({ message: "Recording deleted", variant: "info" })
      }
      clearPending()
      await refresh()
    } catch (cause) {
      void props.context.ui.toast.show({ message: describe(cause), variant: "error" })
    } finally {
      setWorking(false)
    }
  }

  const requestAction = () => {
    if (starting()) {
      void props.context.ui.toast.show({ message: "Press enter to start or esc to cancel", variant: "info" })
      return
    }
    if (working()) {
      void props.context.ui.toast.show({ message: "Wait for the current action", variant: "info" })
      return
    }
    const item = selectedItem()
    if (item === undefined) {
      void props.context.ui.toast.show({ message: "Select a recording first", variant: "warning" })
      return
    }
    const action: Action = view() === "files" ? "delete" : "stop"
    if (action === "stop" && !isActive(item)) {
      void props.context.ui.toast.show({ message: "This recording is not running", variant: "info" })
      return
    }
    if (action === "delete" && isActive(item)) {
      void props.context.ui.toast.show({ message: "Stop the recording before deleting it", variant: "warning" })
      return
    }
    const current = pending()
    if (current?.action === action && current.id === item.recordingID) {
      void execute(action, item)
      return
    }
    clearPending()
    setPending({ action, id: item.recordingID })
    pendingTimer = setTimeout(() => {
      pendingTimer = undefined
      setPending(undefined)
    }, 3_000)
  }

  const start = async () => {
    if (working()) return
    const target = sessionID()
    if (target === undefined) {
      void props.context.ui.toast.show({ message: "Open a session first", variant: "warning" })
      return
    }
    if (activeForSession() !== undefined) {
      void props.context.ui.toast.show({ message: "A recording is already running for this session", variant: "info" })
      return
    }
    setWorking(true)
    try {
      const raw = directory().trim()
      const targetLocation = await sessionLocation(props.context, target)
      await props.context.client.rpc(SessionRecordRpc).start(
        { sessionID: target, ...(raw ? { directory: raw } : {}) },
        rpcOptions(targetLocation),
      )
      setStarting(false)
      setDirectory("")
      void props.context.ui.toast.show({ message: "Recording started", variant: "success" })
      await refresh()
    } catch (cause) {
      setError(describe(cause))
      void props.context.ui.toast.show({ message: describe(cause), variant: "error" })
    } finally {
      setWorking(false)
    }
  }

  const requestStart = () => {
    if (view() !== "session") {
      void props.context.ui.toast.show({ message: "Switch to the current session to start recording", variant: "info" })
      return
    }
    if (activeForSession() !== undefined) {
      void props.context.ui.toast.show({ message: "A recording is already running for this session", variant: "info" })
      return
    }
    if (starting()) {
      void start()
      return
    }
    setStarting(true)
  }

  const cancelStart = () => {
    setStarting(false)
    setDirectory("")
  }

  createEffect(() => {
    const count = entries().length
    if (selected() >= count) setSelected(Math.max(0, count - 1))
  })

  createEffect(() => {
    if (!starting()) return
    const timer = setTimeout(() => {
      if (directoryInput && !directoryInput.isDestroyed) directoryInput.focus()
    }, 0)
    onCleanup(() => clearTimeout(timer))
  })

  createEffect(() => {
    selected()
    view()
    clearPending()
  })

  createEffect(() => {
    const item = entries()[selected()]
    if (item === undefined || listTarget === undefined) return
    if (scrollTimer !== undefined) clearTimeout(scrollTimer)
    scrollTimer = setTimeout(() => {
      scrollTimer = undefined
      if (listTarget && !listTarget.isDestroyed) listTarget.scrollChildIntoView(item.recordingID)
    }, 0)
  })

  createEffect(() => {
    const id = sessionID()
    void sessionLocation(props.context, id).then((next) => {
      if (disposed || sessionID() !== id) return
      setLocation(next)
      void refresh()
    })
  })

  onMount(() => {
    props.context.ui.dialog.set({ size: "large", centered: true })
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    onCleanup(() => {
      disposed = true
      clearInterval(timer)
      if (pendingTimer !== undefined) clearTimeout(pendingTimer)
      if (scrollTimer !== undefined) clearTimeout(scrollTimer)
    })
    void refresh()
  })

  props.context.keymap.layer(() => ({
    mode: "modal",
    priority: 20,
    commands: [
      {
        bind: "ctrl+s",
        title: "Start recording",
        enabled: () => view() === "session" && !working(),
        run: requestStart,
      },
      {
        bind: "return",
        title: "Start recording",
        enabled: () => starting(),
        run: () => void start(),
      },
      {
        // Always consume ctrl+d: the host binds it to app.exit, so a disabled command
        // would let the dialog close and the TUI quit.
        bind: "ctrl+d",
        title: "Stop or delete recording",
        run: requestAction,
      },
      {
        bind: "ctrl+a",
        title: "Show all recording sessions",
        enabled: () => !starting(),
        run: toggleAll,
      },
      {
        bind: "tab",
        title: "Show recording files",
        enabled: () => !starting(),
        run: toggleFiles,
      },
      {
        bind: "up",
        title: "Previous recording",
        run: () => moveSelection(-1),
      },
      {
        bind: "down",
        title: "Next recording",
        run: () => moveSelection(1),
      },
      {
        bind: "f1",
        title: "Toggle recording help",
        run: () => setHelp((value) => !value),
      },
      {
        bind: "escape",
        title: "Close recording panel",
        run: () => {
          if (help()) {
            setHelp(false)
            return
          }
          if (starting()) {
            cancelStart()
            return
          }
          props.context.ui.dialog.clear()
        },
      },
    ],
  }))

  props.context.keymap.layer(() => ({
    mode: "modal",
    target: () => directoryInput,
    priority: 21,
    commands: [
      { bind: "return", title: "Start recording", run: () => void start() },
      { bind: "ctrl+s", title: "Start recording", run: () => void start() },
      { bind: "escape", title: "Cancel output directory", run: cancelStart },
      {
        bind: "ctrl+d",
        title: "Stop or delete recording",
        run: () => {
          void props.context.ui.toast.show({ message: "Press enter to start or esc to cancel", variant: "info" })
        },
      },
      { bind: "up", title: "Previous recording", run: () => moveSelection(-1) },
      { bind: "down", title: "Next recording", run: () => moveSelection(1) },
    ],
  }))

  const viewLabel = () => (view() === "session" ? "Current session" : view() === "all" ? "All sessions" : "Recording files")
  const statusLine = () => {
    if (view() === "session") {
      const active = activeForSession()
      if (active === undefined) return "Not recording"
      return `● REC ${formatDuration(now() - active.startedAt)} · ${active.calls} calls · ${active.exchanges} exchanges · ${formatBytes(active.bytes)}`
    }
    if (view() === "all") return `${recordings().filter(isActive).length} session(s) recording`
    return `${recordings().length} recording(s)`
  }
  const helpText = () => {
    const action = view() === "files" ? "delete" : "stop"
    const pendingText = pending() === undefined ? "" : ` · ctrl+d again to ${pending()!.action}`
    return `ctrl+s start · ctrl+d ${action}${pendingText} · ctrl+a all sessions · tab files · ↑/↓ select · f1 help · esc close`
  }

  return (
    <box paddingLeft={2} paddingRight={2} gap={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text attributes={TextAttributes.BOLD} fg={theme.text.base}>Record Session Transcript</text>
        <text fg={muted}>{viewLabel()}</text>
      </box>
      <box flexDirection="row" gap={2}>
        <text fg={view() === "session" ? accent : muted} attributes={view() === "session" ? TextAttributes.BOLD | TextAttributes.UNDERLINE : 0}>Current</text>
        <text fg={view() === "all" ? accent : muted} attributes={view() === "all" ? TextAttributes.BOLD | TextAttributes.UNDERLINE : 0}>All sessions</text>
        <text fg={view() === "files" ? accent : muted} attributes={view() === "files" ? TextAttributes.BOLD | TextAttributes.UNDERLINE : 0}>Files</text>
      </box>
      <text fg={muted}>{statusLine()}</text>
      <Show when={sessionID() !== undefined}>
        <text fg={muted}>{props.context.ui.format.path(sessionID()!)}</text>
      </Show>
      <Show when={starting()}>
        <box flexDirection="column" gap={1} paddingLeft={1} paddingRight={1} backgroundColor={theme.background.raised.high}>
          <text fg={theme.text.base} attributes={TextAttributes.BOLD}>Output directory</text>
          <text fg={muted}>Leave blank for $TMPDIR/opencode-session-record</text>
          <input
            ref={(value: InputRenderable) => {
              directoryInput = value
            }}
            width="100%"
            value={directory()}
            onInput={setDirectory}
            onSubmit={() => void start()}
            placeholder="Optional output root"
            placeholderColor={muted}
            backgroundColor={formBackground}
            focusedBackgroundColor={formFocusedBackground}
            textColor={theme.text.formfield.base}
            focusedTextColor={formFocusedText}
            cursorColor={theme.text.formfield.base}
          />
        </box>
      </Show>
      <Show when={help()}>
        <box flexDirection="column" paddingLeft={1} paddingRight={1} backgroundColor={theme.background.raised.high}>
          <text fg={theme.text.base} attributes={TextAttributes.BOLD}>Recording help</text>
          <text fg={muted}>ctrl+s opens the output directory, enter starts, esc cancels</text>
          <text fg={muted}>ctrl+d stops in recording views and deletes in the files view</text>
          <text fg={muted}>both actions require a second ctrl+d within three seconds</text>
          <text fg={muted}>ctrl+a shows all recording sessions · tab switches to files</text>
          <text fg={muted}>↑/↓ select · f1 help · esc close</text>
        </box>
      </Show>
      <Show when={error()}>
        <text fg={theme.text.feedback.error.base} wrapMode="word">{error()}</text>
      </Show>
      <scrollbox ref={(value: ScrollBoxRenderable) => { listTarget = value }} maxHeight={16}>
        <Show
          when={entries().length > 0}
          fallback={
            <text fg={muted}>
              {loading() ? "Loading recordings…" : view() === "session" && sessionID() === undefined ? "Open a session first" : "No recordings yet"}
            </text>
          }
        >
          <For each={entries()}>
            {(item, index) => (
              <RecordingRow
                context={props.context}
                recording={item}
                selected={index() === selected()}
                pending={pending()?.id === item.recordingID ? pending() : undefined}
                view={view()}
                now={now()}
                theme={theme}
              />
            )}
          </For>
        </Show>
      </scrollbox>
      <text fg={muted} wrapMode="word">{helpText()}</text>
    </box>
  )
}

function RecordingRow(props: {
  context: Context
  recording: RecordingSummary
  selected: boolean
  pending?: Pending
  view: View
  now: number
  theme: any
}) {
  const item = props.recording
  const theme = props.theme
  const active = isActive(item)
  const duration = formatDuration((item.stoppedAt ?? props.now) - item.startedAt)
  const marker = active ? "●" : "○"
  const title =
    props.view === "session"
      ? item.recordingID
      : `${sessionLabel(item)} · ${item.sessionID} · ${item.recordingID}`
  return (
    <box
      id={item.recordingID}
      flexDirection="column"
      paddingLeft={1}
      paddingRight={1}
      backgroundColor={props.selected ? theme.background.raised.high : undefined}
    >
      <text fg={props.selected ? theme.text.base : theme.text.muted} wrapMode="word">
        {`${marker} ${title} · ${statusLabel(item)}`}
      </text>
      <text fg={props.pending ? (theme.text.feedback?.warning?.base ?? theme.text.base) : theme.text.muted}>
        {props.pending
          ? `Press ctrl+d again to ${props.pending.action}.`
          : `${formatStarted(item.startedAt)} · ${duration} · ${item.calls} calls · ${item.exchanges} exchanges · ${formatBytes(item.bytes)}`}
      </text>
    </box>
  )
}
