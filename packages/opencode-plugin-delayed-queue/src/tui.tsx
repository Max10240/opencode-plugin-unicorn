import { TextAttributes } from "@opentui/core"
import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js"
import { detectQueuedCommand, type DelayedQueueAttachments } from "./controller.js"
import { parseDelayedQueueOptions, type DelayedQueueOptions } from "./options.js"
import { DelayedQueuePanel } from "./panel.js"
import { DelayedQueueRpc, type DelayedQueueStatusPayload } from "./rpc.js"

export const COMMAND_ID = "max10240.delayed-queue.open"
export const ENQUEUE_COMMAND_ID = "max10240.delayed-queue.enqueue"
export const SLASH_COMMAND = "delayed-queue"
export const SLASH_ALIASES = ["delay", "dq"] as const

const SPLIT_BORDER = {
  topLeft: "",
  bottomLeft: "",
  vertical: "┃",
  topRight: "",
  bottomRight: "",
  horizontal: " ",
  bottomT: "",
  topT: "",
  cross: "",
  leftT: "",
  rightT: "",
} as const

export default Plugin.define({
  id: "max10240.delayed-queue.tui",
  setup(context) {
    return setupDelayedQueueTui(context)
  },
})

export function setupDelayedQueueTui(context: Context) {
  let options: DelayedQueueOptions
  try {
    options = parseDelayedQueueOptions(context.options)
  } catch (error) {
    console.warn(`Delayed queue panel disabled: ${error instanceof Error ? error.message : "invalid options"}`)
    return
  }
  if (!options.enabled) return

  context.keymap.layer(() => ({
    mode: "global",
    priority: 10,
    commands: [
      {
        id: COMMAND_ID,
        title: "View delayed prompts",
        description: "Manage messages waiting for this session to become idle",
        group: "Prompt",
        bind: options.keybind === false ? false : options.keybind,
        palette: true,
        slash: { name: SLASH_COMMAND, aliases: [...SLASH_ALIASES], arguments: true },
        run: (input?: string) => {
          const route = context.ui.router.current()
          if (route.type !== "session") {
            context.ui.toast.show({ message: "Open a session first", variant: "warning" })
            return
          }
          const text = input?.trim()
          if (text) {
            void enqueue(context, route.sessionID, text)
            return
          }
          void openPanel(context, route.sessionID)
        },
      },
      {
        id: ENQUEUE_COMMAND_ID,
        title: "Queue delayed message",
        description: "Queue the current prompt to run after this session is idle and its background work finishes",
        group: "Prompt",
        bind: options.queueKeybind === false ? false : options.queueKeybind,
        palette: true,
        run: () => {
          const route = context.ui.router.current()
          if (route.type !== "session") {
            context.ui.toast.show({ message: "Open a session first", variant: "warning" })
            return
          }
          const composer = context.renderer.currentFocusedEditor
          const text =
            composer && typeof composer.plainText === "string" ? composer.plainText.trim() : ""
          if (text) {
            if (composer && typeof composer.setText === "function") composer.setText("")
            void enqueue(context, route.sessionID, text)
            return
          }
          void context.ui.dialog.prompt({ title: "Queue delayed message", placeholder: "Message" }).then((value) => {
            const message = value?.trim()
            if (message) void enqueue(context, route.sessionID, message)
          })
        },
      },
    ],
  }))

  const disposeSlot = context.ui.slot({
    append: "session.composer.top",
    render: (input) => <DelayedQueueDock context={context} sessionID={input.sessionID} options={options} />,
  })

  return () => {
    disposeSlot()
  }
}


type PluginLocation = ReturnType<Context["data"]["location"]["default"]>

function locationFor(context: Context, sessionID: string): PluginLocation {
  const session = context.data?.session?.get?.(sessionID) as { readonly location?: PluginLocation } | undefined
  if (session?.location) return session.location
  if (context.location) return context.location
  const fallback = context.data?.location?.default?.()
  return fallback ?? ({ directory: "/" } as PluginLocation)
}

type Expansion =
  | { readonly kind: "expanded"; readonly text: string; readonly attachments: DelayedQueueAttachments }
  | { readonly kind: "fallback" }
  | { readonly kind: "abandoned" }

/**
 * Expand a slash command with the official submit path before queueing it, so the queue holds
 * the same text the official Queue would. The borrowed official inbox item is cancelled right
 * away; if that fails we abandon the enqueue rather than risk a duplicate prompt.
 */
async function expandViaOfficialQueue(
  context: Context,
  sessionID: string,
  raw: string,
  location: PluginLocation,
): Promise<Expansion> {
  const command = detectQueuedCommand(raw)
  const own = [SLASH_COMMAND, ...SLASH_ALIASES] as readonly string[]
  if (!command || own.includes(command.name)) return { kind: "fallback" }

  // An idle session may let the official inbox deliver the borrowed prompt before we cancel it.
  try {
    const info = context.data?.session?.get?.(sessionID) as { time?: { busy?: number; idle?: number } } | undefined
    const time = info?.time
    const busy = time?.busy !== undefined && (time.idle === undefined || time.busy > time.idle)
    if (!busy) return { kind: "fallback" }
  } catch {
    return { kind: "fallback" }
  }

  const options = { location: { directory: location.directory } } as never
  let before: ReadonlySet<string>
  try {
    const list = await context.client.session.inbox.list({ sessionID }, options)
    before = new Set(list.map((item) => item.id))
  } catch {
    return { kind: "fallback" }
  }

  try {
    await context.client.session.command(
      { sessionID, name: command.name, text: command.args, delivery: "queue" },
      options,
    )
  } catch {
    return { kind: "fallback" }
  }

  let added
  try {
    // session.command is awaited, so its prompt is already in the inbox when it returns.
    const list = await context.client.session.inbox.list({ sessionID }, options)
    added = list.findLast((item) => !before.has(item.id) && item.type === "user")
  } catch {
    // The command already ran; falling back would execute it a second time. The official copy
    // remains queued and will still be delivered.
    return { kind: "abandoned" }
  }
  if (!added || added.type !== "user") {
    // The command succeeded without a cancellable prompt in this session: it either already
    // delivered, or it spawned a subagent elsewhere. Re-queuing would repeat those side effects.
    return { kind: "abandoned" }
  }

  try {
    await context.client.session.inbox.cancel({ sessionID, inboxID: added.id }, options)
  } catch {
    // The official copy is still queued; never add a second one to this plugin's queue.
    return { kind: "abandoned" }
  }

  const payload = added.payload
  return {
    kind: "expanded",
    text: payload.text,
    attachments: {
      ...(payload.files === undefined ? {} : { files: payload.files as never }),
      ...(payload.agents === undefined ? {} : { agents: payload.agents as never }),
      ...(payload.skills === undefined ? {} : { skills: payload.skills as never }),
    },
  }
}

export async function enqueue(context: Context, sessionID: string, text: string) {
  const location = locationFor(context, sessionID)
  const expansion = await expandViaOfficialQueue(context, sessionID, text, location)
  if (expansion.kind === "abandoned") {
    context.ui.toast.show({
      message: "Command was submitted directly and is not in this delayed queue",
      variant: "info",
    })
    return
  }
  try {
    const state = (await context.client.rpc(DelayedQueueRpc).enqueue({
      sessionID,
      text: expansion.kind === "expanded" ? expansion.text : text,
      jobs: (await visibleJobs(context, sessionID)) as never,
      ...(expansion.kind === "expanded" ? expansion.attachments : {}),
      expanded: expansion.kind === "expanded",
    }, { location })) as DelayedQueueStatusPayload
    // A normal enqueue is visible in the pending bar, so do not add a success toast.
    if (state.paused) {
      context.ui.toast.show({ message: "Delayed message queued · resume the queue to run it", variant: "warning" })
    }
  } catch (error) {
    context.ui.toast.show({ message: describe(error, "Could not queue the delayed message"), variant: "error" })
  }
}

export async function openPanel(context: Context, sessionID: string): Promise<void> {
  const location = locationFor(context, sessionID)
  let state: DelayedQueueStatusPayload
  try {
    state = (await context.client.rpc(DelayedQueueRpc).status({ sessionID }, { location })) as DelayedQueueStatusPayload
  } catch (error) {
    context.ui.toast.show({ message: describe(error, "Delayed queue is unavailable"), variant: "error" })
    return
  }
  if (state.items.length === 0) {
    context.ui.toast.show({ message: "No delayed prompts", variant: "info" })
    return
  }
  context.ui.dialog.show(() => (
    <DelayedQueuePanel context={context} sessionID={sessionID} initial={state} location={location} />
  ))
}

export function DelayedQueueDock(props: { context: Context; sessionID: string; options: DelayedQueueOptions }) {
  const theme = props.context.theme
  const [state, setState] = createSignal<DelayedQueueStatusPayload>()
  const [hover, setHover] = createSignal(false)
  const next = createMemo(() => state()?.items[0]?.text.replaceAll("\n", " "))
  const count = createMemo(() => state()?.items.length ?? 0)
  const paused = createMemo(() => state()?.paused === true)
  const lastError = createMemo(() => state()?.lastError?.replaceAll("\n", " ").trim())
  const warning = () => theme.text.feedback?.warning?.base ?? theme.text.muted

  createEffect(() => {
    const sessionID = props.sessionID
    let active = true
    // Poll responses and change events arrive asynchronously. A response to an older poll can
    // land after a newer event; applying it would briefly restore stale items or clear fresh
    // ones, which unmounts and remounts the dock. A local monotonic order makes the newest
    // update win regardless of transport order.
    let sequence = 0
    let applied = 0
    const rpc = props.context.client.rpc(DelayedQueueRpc)
    const apply = (value: DelayedQueueStatusPayload, order: number) => {
      if (!active || value.sessionID !== sessionID || order < applied) return
      applied = order
      setState(value)
    }
    const refresh = () => {
      const order = ++sequence
      const location = locationFor(props.context, sessionID)
      void visibleJobs(props.context, sessionID).then(async (jobs) => {
        const value =
          jobs === undefined
            ? await rpc.status({ sessionID }, { location })
            : await rpc.syncJobs({ sessionID, jobs: jobs as never }, { location })
        apply(value as DelayedQueueStatusPayload, order)
      }, () => {}).catch(() => {})
    }
    refresh()
    const timer = setInterval(refresh, 1_000)
    const stop = rpc.events.on("changed", (event) => {
      const data = event.data as { sessionID: string; state: DelayedQueueStatusPayload }
      if (data.sessionID === sessionID) apply(data.state, ++sequence)
    })
    onCleanup(() => {
      active = false
      clearInterval(timer)
      stop()
    })
  })

  return (
    <Show when={count() > 0}>
      <box
        marginBottom={1}
        border={["left"]}
        borderColor={paused() ? warning() : theme.border.base}
        customBorderChars={SPLIT_BORDER}
        onMouseOver={() => setHover(true)}
        onMouseOut={() => setHover(false)}
        onMouseUp={() => void openPanel(props.context, props.sessionID)}
      >
        <box
          width="100%"
          paddingTop={1}
          paddingBottom={1}
          paddingLeft={2}
          paddingRight={2}
          backgroundColor={hover() ? theme.decrease(theme.background.raised.base) : theme.background.raised.base}
          flexDirection="row"
        >
          <text fg={theme.text.muted} wrapMode="none" truncate flexGrow={1} flexShrink={1} minWidth={0}>
            <Show
              when={paused()}
              fallback={
                <>
                  <span style={{ fg: theme.text.base }}>{count()} delayed</span>
                  <Show when={next()}>{(text) => <> · {text()}</>}</Show>
                </>
              }
            >
              <span style={{ fg: warning(), attributes: TextAttributes.BOLD }}>
                {`⏸ ${count()} delayed · ${dockPauseLabel(state()?.pauseReason)}`}
              </span>
              <Show when={lastError()}>
                {(error) => (
                  <span style={{ fg: warning() }}>
                    {` · ${error().length > 60 ? `${error().slice(0, 60)}…` : error()}`}
                  </span>
                )}
              </Show>
              <Show when={next()}>{(text) => <span style={{ fg: theme.text.muted }}> · {text()}</span>}</Show>
            </Show>
          </text>
        </box>
      </box>
    </Show>
  )
}

function dockPauseLabel(reason: DelayedQueueStatusPayload["pauseReason"]) {
  switch (reason) {
    case "interrupted":
      return "paused after interrupt"
    case "failed":
      return "paused after failure"
    case "restart":
      return "paused after restart"
    case "delivery":
      return "paused after delivery failures"
    default:
      return "paused"
  }
}

async function visibleJobs(context: Context, sessionID: string) {
  try {
    const jobs = await context.client.experimental.job.list({
      sessionID,
      descendants: true,
      status: "running",
    })
    return jobs.map((job) => {
      const base = { id: job.id, kind: job.kind, sessionID: job.sessionID, status: job.status }
      if (job.kind === "shell") return { ...base, shellID: job.shellID, command: job.command, title: job.title }
      if (job.kind === "subagent")
        return {
          ...base,
          childSessionID: job.childSessionID,
          description: job.description,
          title: job.title,
        }
      if (job.kind === "image") return { ...base, path: job.path, title: job.title }
      return base
    })
  } catch {
    return undefined
  }
}

function describe(error: unknown, fallback: string) {
  const message = error instanceof Error ? error.message : String(error)
  if (!message || message === "undefined" || message === "null") return fallback
  return message
}
