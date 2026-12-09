import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import {
  DelayedQueueController,
  type DelayedQueueAgent,
  type DelayedQueueBackground,
  type DelayedQueueFile,
  type DelayedQueueJob,
  type DelayedQueueSkill,
  type PersistedDelayedQueue,
} from "./controller.js"
import { delayedQueueEnabled, parseDelayedQueueOptions, type DelayedQueueOptions } from "./options.js"
import { DelayedQueueRpc, toJobPayload, toStatusPayload } from "./rpc.js"

const STORAGE_PREFIX = "state:"
const MAX_SCAN_PAGES = 100
const SESSION_PAGE_SIZE = 200
const MAX_SESSION_PAGES = 100
let processBoot: string | undefined
const boot = () => (processBoot ??= crypto.randomUUID())

type PluginContext = Pick<Context, "session" | "storage" | "event" | "rpc" | "options" | "command" | "location">
const SLASH_NAMES = ["delayed-queue", "delay", "dq"] as const

type IdleWork = {
  readonly kind: string
  readonly sessionID: string
  readonly jobID?: string
  readonly shellID?: string
  readonly command?: string
  readonly childSessionID?: string
  readonly agent?: string
  readonly description?: string
  readonly path?: string
  readonly model?: string
}

type RpcStatusInput = { readonly sessionID: string }
type RpcEnqueueInput = {
  readonly sessionID: string
  readonly text: string
  readonly jobs?: readonly DelayedQueueJob[]
  readonly files?: readonly DelayedQueueFile[]
  readonly agents?: readonly DelayedQueueAgent[]
  readonly skills?: readonly DelayedQueueSkill[]
  /** Text already expanded by the official command path; do not parse a command again. */
  readonly expanded?: boolean
}
type RpcRemoveInput = { readonly sessionID: string; readonly ids: readonly string[] }
type RpcMoveInput = {
  readonly sessionID: string
  readonly id: string
  readonly direction: "up" | "down"
}
type RpcSyncJobsInput = { readonly sessionID: string; readonly jobs: readonly DelayedQueueJob[] }
type RpcDeliverInput = { readonly sessionID: string; readonly id: string }

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function setupDelayedQueue(context: PluginContext) {
  let options: DelayedQueueOptions
  try {
    options = parseDelayedQueueOptions(context.options)
  } catch (error) {
    console.warn(`Delayed queue disabled: ${describe(error)}`)
    return async () => {}
  }
  if (!options.enabled || !delayedQueueEnabled(context.options) || !context.rpc) return async () => {}
  if (typeof context.session?.hook !== "function") {
    console.warn("Delayed queue disabled: the running OpenCode does not expose session hooks")
    return async () => {}
  }

  let emitChanged: (sessionID: string, status: ReturnType<DelayedQueueController["status"]>) => void = () => {}
  const controller = new DelayedQueueController({
    boot: boot(),
    recheckMs: options.recheckMs,
    waitKinds: options.waitKinds,
    waitDescendants: options.waitDescendants,
    pauseOnInterrupt: options.pauseOnInterrupt,
    pauseOnFailure: options.pauseOnFailure,
    ownCommands: SLASH_NAMES,
    now: () => Date.now(),
    isBusy: async (sessionID) => isSessionBusy(await context.session.get({ sessionID })),
    parentOf: async (sessionID) => (await context.session.get({ sessionID })).parentID,
    owns: async (sessionID) => ownsSession(context, await context.session.get({ sessionID })),
    deliver: async (sessionID, item) => {
      if (item.command) {
        // The server expands the command template (including $ARGUMENTS and shell
        // interpolation), exactly as it does when the command is typed in the composer.
        await context.session.command({
          sessionID,
          name: item.command.name,
          text: item.command.args,
          ...(item.files === undefined ? {} : { files: item.files as never }),
          ...(item.agents === undefined ? {} : { agents: item.agents as never }),
          ...(item.skills === undefined ? {} : { skills: item.skills as never }),
          delivery: "steer",
        })
        return
      }
      await context.session.prompt({
        sessionID,
        id: item.id as Parameters<Context["session"]["prompt"]>[0]["id"],
        text: item.text,
        ...(item.files === undefined ? {} : { files: item.files as never }),
        ...(item.agents === undefined ? {} : { agents: item.agents as never }),
        ...(item.skills === undefined ? {} : { skills: item.skills as never }),
        metadata: { delayedQueue: true, queueID: item.id },
      })
    },
    save: (sessionID, state) => context.storage.set(storageKey(sessionID), storageValue(state)),
    onChange: (status) => emitChanged(status.sessionID, status),
    onError: (error, sessionID) => console.warn(`Delayed queue failed for ${sessionID}: ${describe(error)}`),
  })

  const loaded = await loadStored(context, controller).catch((error) => {
    console.warn(`Delayed queue could not load persisted messages: ${describe(error)}`)
    return 0
  })

  const idleHook = await context.session.hook("experimental.idle", async (event) => {
    // Await the admission so the runner sees the admitted prompt when it re-checks its inbox
    // right after this hook. Returning before admission makes the session go idle first and
    // reopens the window where a poll can admit the next message into the same boundary.
    // Waiting for background work still happens through rechecks, never here.
    try {
      await controller.onIdle(event.sessionID, event.background.map(toBackground))
    } catch (error) {
      console.warn(`Delayed queue idle hook failed for ${event.sessionID}: ${describe(error)}`)
    }
  })
  const promptHook = await context.session.hook("prompt", (event) => {
    const own = isRecord(event.metadata) && event.metadata.delayedQueue === true
    controller.onPromptAdmitted(event.sessionID, event.messageID)
    void controller.onPrompt(event.sessionID, own)
  })

  const owns = async (sessionID: string) => {
    try {
      return ownsSession(context, await context.session.get({ sessionID: sessionID as never }))
    } catch {
      return false
    }
  }
  const invalid = (request: { error: (code: "invalid", message: string, metadata: Record<string, unknown>) => unknown }) =>
    request.error("invalid", "Session is not in this directory", {})
  const registration = await context.rpc.register(DelayedQueueRpc, {
    status: async (input, request) => {
      const value = input as RpcStatusInput
      if (!(await owns(value.sessionID))) return invalid(request)
      return toStatusPayload(controller.status(value.sessionID))
    },
    enqueue: async (input, request) => {
      const value = input as RpcEnqueueInput
      if (!(await owns(value.sessionID))) return invalid(request)
      return toStatusPayload(
        await controller.enqueue(
          value.sessionID,
          value.text,
          value.jobs?.map(toJobPayload),
          {
            ...(value.files === undefined ? {} : { files: value.files }),
            ...(value.agents === undefined ? {} : { agents: value.agents }),
            ...(value.skills === undefined ? {} : { skills: value.skills }),
          },
          value.expanded === true,
        ),
      )
    },
    syncJobs: async (input, request) => {
      const value = input as RpcSyncJobsInput
      if (!(await owns(value.sessionID))) return invalid(request)
      return toStatusPayload(await controller.syncJobs(value.sessionID, value.jobs.map(toJobPayload)))
    },
    remove: async (input, request) => {
      const value = input as RpcRemoveInput
      if (!(await owns(value.sessionID))) return invalid(request)
      return toStatusPayload(await controller.remove(value.sessionID, value.ids))
    },
    move: async (input, request) => {
      const value = input as RpcMoveInput
      if (!(await owns(value.sessionID))) return invalid(request)
      return toStatusPayload(await controller.move(value.sessionID, value.id, value.direction))
    },
    clear: async (input, request) => {
      const value = input as RpcStatusInput
      if (!(await owns(value.sessionID))) return invalid(request)
      return toStatusPayload(await controller.clear(value.sessionID))
    },
    pause: async (input, request) => {
      const value = input as RpcStatusInput
      if (!(await owns(value.sessionID))) return invalid(request)
      return toStatusPayload(await controller.pause(value.sessionID, "manual"))
    },
    resume: async (input, request) => {
      const value = input as RpcStatusInput
      if (!(await owns(value.sessionID))) return invalid(request)
      return toStatusPayload(await controller.resume(value.sessionID))
    },
    deliver: async (input, request) => {
      const value = input as RpcDeliverInput
      if (!(await owns(value.sessionID))) return invalid(request)
      return toStatusPayload(await controller.deliverNow(value.sessionID, value.id))
    },
  })
  emitChanged = (sessionID, status) => {
    void registration.events.emit("changed", { sessionID, state: toStatusPayload(status) }).catch((error) => {
      console.warn(`Delayed queue could not publish a change: ${describe(error)}`)
    })
  }

  // The current TUI resolves slash commands only from the server command catalog, so a keymap
  // slash command alone is never expanded when typed in the composer. Register the same names
  // as server commands so `/delayed-queue <message>` queues the text instead of sending it.
  const commandRegistration =
    typeof context.command?.transform === "function"
      ? await context.command.transform((editor) => {
          for (const name of SLASH_NAMES) {
            editor.add({
              name,
              description:
                "Queue a delayed message for this session; it runs after the current turn and its background work finish",
              execute: async (input) => {
                const text = input.prompt.text.trim()
                if (text)
                  await controller.enqueue(input.sessionID, text, undefined, {
                    ...(input.prompt.files === undefined ? {} : { files: input.prompt.files as never }),
                    ...(input.prompt.agents === undefined ? {} : { agents: input.prompt.agents as never }),
                    ...(input.prompt.skills === undefined ? {} : { skills: input.prompt.skills as never }),
                  })
              },
            })
          }
        })
      : undefined

  const abort = new AbortController()
  void watchEvents(context, controller, abort.signal)
  if (loaded > 0) console.info(`Delayed queue restored ${loaded} session(s)`)

  return async () => {
    abort.abort()
    controller.dispose()
    await idleHook.dispose()
    await promptHook.dispose()
    await commandRegistration?.dispose()
    await registration.dispose()
  }
}

export default Plugin.define({
  id: "max10240.delayed-queue",
  async setup(context) {
    return setupDelayedQueue(context)
  },
})

function isSessionBusy(info: { readonly time?: { readonly busy?: number; readonly idle?: number } } | undefined | null) {
  const busy = info?.time?.busy
  if (busy === undefined) return false
  const idle = info?.time?.idle
  if (idle === undefined) return true
  return busy > idle
}

/**
 * Plugin storage is shared across folders, so a queue entry found in storage may belong to a
 * session owned by a different OpenCode instance. Only the instance loaded at that session's
 * exact directory may hydrate or deliver it. Matching the project root would also claim sessions
 * opened in a nested folder, so two live instances would both try to deliver the same queue.
 */
export function ownsSession(
  context: Pick<PluginContext, "location">,
  info: { readonly location?: { readonly directory?: string; readonly workspaceID?: string } } | undefined | null,
): boolean {
  const own = context.location
  if (own === undefined) return true
  const directory = info?.location?.directory
  if (directory === undefined) return false
  if (directory !== own.directory) return false
  const workspaceID = info?.location?.workspaceID
  return workspaceID === undefined || own.workspaceID === undefined || workspaceID === own.workspaceID
}

function storageKey(sessionID: string): string {
  return STORAGE_PREFIX + sessionID
}

function storageValue(state: PersistedDelayedQueue) {
  return {
    version: state.version,
    boot: state.boot,
    paused: state.paused,
    ...(state.pauseReason === undefined ? {} : { pauseReason: state.pauseReason }),
    items: state.items.map((item) => ({
      id: item.id,
      text: item.text,
      createdAt: item.createdAt,
      ...(item.command === undefined ? {} : { command: { name: item.command.name, args: item.command.args } }),
      ...(item.files === undefined ? {} : { files: item.files.map((file) => ({ ...file })) }),
      ...(item.agents === undefined ? {} : { agents: item.agents.map((agent) => ({ ...agent })) }),
      ...(item.skills === undefined ? {} : { skills: item.skills.map((skill) => ({ ...skill })) }),
    })),
    updatedAt: state.updatedAt,
  }
}

export async function loadStored(context: PluginContext, controller: DelayedQueueController): Promise<number> {
  let after: string | undefined
  const seen = new Set<string>()
  const stored = new Map<string, PersistedDelayedQueue>()
  for (let pageIndex = 0; pageIndex < MAX_SCAN_PAGES; pageIndex++) {
    const page = await context.storage.scan({
      prefix: STORAGE_PREFIX,
      limit: 100,
      ...(after === undefined ? {} : { after }),
    })
    for (const entry of page.entries) {
      const state = decodeState(entry.value)
      if (!state) continue
      const sessionID = entry.key.slice(STORAGE_PREFIX.length)
      if (!sessionID) continue
      stored.set(sessionID, state)
    }
    const next = page.next === undefined || page.next === "" ? undefined : page.next
    if (!next || next === after || seen.has(next) || page.entries.length === 0) break
    seen.add(next)
    after = next
  }

  // A session deleted while the plugin was stopped must not leave its queue behind forever.
  // The server's session list is global, so one pass removes every stale entry we can prove gone.
  const live = await liveSessionIDs(context).catch(() => undefined)
  let loaded = 0
  for (const [sessionID, state] of stored) {
    let info: Awaited<ReturnType<typeof context.session.get>>
    try {
      info = await context.session.get({ sessionID: sessionID as never })
    } catch (error) {
      // Only a session missing from both the read and the authoritative list is deleted. A
      // startup list can be briefly empty before the session service is ready.
      if (live !== undefined && live.size > 0 && !live.has(sessionID)) {
        await context.storage.remove(storageKey(sessionID)).catch((removeError) => {
          console.warn(`Delayed queue could not remove a deleted session ${sessionID}: ${describe(removeError)}`)
        })
        continue
      }
      console.warn(`Delayed queue skipped a missing session ${sessionID}: ${describe(error)}`)
      continue
    }
    if (!ownsSession(context, info)) continue
    controller.hydrate(sessionID, state)
    loaded++
  }
  return loaded
}

async function liveSessionIDs(context: PluginContext): Promise<Set<string> | undefined> {
  if (typeof context.session?.list !== "function") return undefined
  const ids = new Set<string>()
  let cursor: string | undefined
  for (let pageIndex = 0; pageIndex < MAX_SESSION_PAGES; pageIndex++) {
    const page = await context.session.list({
      limit: SESSION_PAGE_SIZE,
      order: "desc",
      // Omit `archived` to include both active and archived sessions; this set is only used to
      // prove that a stored queue's session is really gone.
      ...(cursor === undefined ? {} : { cursor }),
    })
    if (!page || !Array.isArray(page.data)) return undefined
    for (const info of page.data) if (typeof info.id === "string") ids.add(info.id)
    const next = page.cursor?.next
    if (typeof next !== "string" || !next) return ids
    cursor = next
  }
  return ids
}

function decodeMention(value: unknown): { readonly mention: { readonly start: number; readonly end: number; readonly text: string } } | Record<string, never> {
  if (!isRecord(value)) return {}
  if (typeof value.start !== "number" || typeof value.end !== "number" || typeof value.text !== "string") return {}
  return { mention: { start: value.start, end: value.end, text: value.text } }
}

function decodeList<T>(value: unknown, decode: (entry: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(value)) return undefined
  const decoded = value.flatMap((entry) => {
    const item = decode(entry)
    return item === undefined ? [] : [item]
  })
  return decoded.length > 0 ? decoded : undefined
}

function decodeState(value: unknown): PersistedDelayedQueue | undefined {
  if (!isRecord(value) || value.version !== 1) return undefined
  if (typeof value.boot !== "string" || !Array.isArray(value.items)) return undefined
  if (typeof value.updatedAt !== "number") return undefined
  const items = value.items.flatMap((entry) => {
    if (!isRecord(entry)) return []
    if (typeof entry.id !== "string" || typeof entry.text !== "string" || typeof entry.createdAt !== "number") return []
    if (!entry.id.startsWith("msg_") || !entry.text.trim()) return []
    const raw = entry.command
    const command =
      isRecord(raw) && typeof raw.name === "string" && raw.name.trim() && typeof raw.args === "string"
        ? { name: raw.name, args: raw.args }
        : undefined
    const files = decodeList(entry.files, (value) => {
      if (!isRecord(value) || typeof value.uri !== "string" || !value.uri) return undefined
      const rawSource = value.source
      const sourceType: "inline" | "uri" | undefined =
        isRecord(rawSource) && (rawSource.type === "inline" || rawSource.type === "uri")
          ? (rawSource.type as "inline" | "uri")
          : undefined
      return {
        uri: value.uri,
        ...(sourceType === undefined ? {} : { source: { type: sourceType } }),
        ...(typeof value.name === "string" ? { name: value.name } : {}),
        ...(typeof value.description === "string" ? { description: value.description } : {}),
        ...decodeMention(value.mention),
      }
    })
    const agents = decodeList(entry.agents, (value) => {
      if (!isRecord(value) || typeof value.name !== "string" || !value.name) return undefined
      return { name: value.name, ...decodeMention(value.mention) }
    })
    const skills = decodeList(entry.skills, (value) => {
      if (!isRecord(value) || typeof value.id !== "string" || !value.id) return undefined
      return { id: value.id, ...decodeMention(value.mention) }
    })
    return [
      {
        id: entry.id,
        text: entry.text,
        createdAt: entry.createdAt,
        ...(command === undefined ? {} : { command }),
        ...(files === undefined ? {} : { files }),
        ...(agents === undefined ? {} : { agents }),
        ...(skills === undefined ? {} : { skills }),
      },
    ]
  })
  return {
    version: 1,
    boot: value.boot,
    paused: value.paused === true,
    ...(isPauseReason(value.pauseReason) ? { pauseReason: value.pauseReason } : {}),
    items,
    updatedAt: value.updatedAt,
  }
}

function isPauseReason(value: unknown): value is PersistedDelayedQueue["pauseReason"] {
  return value === "interrupted" || value === "failed" || value === "restart" || value === "manual" || value === "delivery"
}

async function watchEvents(
  context: PluginContext,
  controller: DelayedQueueController,
  signal: AbortSignal,
): Promise<void> {
  try {
    for await (const event of context.event.subscribe({ signal })) {
      const data = (isRecord(event.data) ? event.data : {}) as Record<string, unknown>
      const type = event.type as string
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
      if (type === "experimental.job.updated") {
        const info = isRecord(data.info) ? data.info : undefined
        const job = info ? toJob(info) : undefined
        if (job) controller.onJob(job)
        continue
      }
      if (!sessionID) continue
      if (type === "session.inbox.delivered") {
        // Promotion is the point where an admitted delayed prompt becomes a turn, so a poll that
        // lands before it can no longer admit the next message in the same boundary.
        if (typeof data.inboxID === "string") controller.onInboxDelivered(sessionID, data.inboxID)
        continue
      }
      if (type === "session.execution.started") {
        void controller.onExecutionStarted(sessionID)
        continue
      }
      if (type === "session.execution.failed") {
        void controller.onExecutionFailed(sessionID)
        continue
      }
      if (type === "session.execution.interrupted") {
        void controller.onExecutionInterrupted(sessionID, typeof data.reason === "string" ? data.reason : "")
        continue
      }
      if (type === "session.moved") {
        const location = isRecord(data.location) ? data.location : undefined
        const directory =
          typeof location?.directory === "string" ? location.directory : event.location?.directory
        void handleMoved(context, controller, sessionID, directory)
        continue
      }
      if (type === "session.deleted") {
        void controller
          .onSessionDeleted(sessionID)
          .then(() => context.storage.remove(storageKey(sessionID)))
          .catch((error) => console.warn(`Delayed queue could not clear ${sessionID}: ${describe(error)}`))
      }
    }
  } catch (error) {
    if (!signal.aborted) console.warn(`Delayed queue event stream failed: ${describe(error)}`)
  }
}

/**
 * A moved session keeps its queue. The old location drops its in-memory copy without deleting the
 * stored queue; the new location hydrates that queue and runs the normal idle kick.
 */
async function handleMoved(
  context: PluginContext,
  controller: DelayedQueueController,
  sessionID: string,
  directory: string | undefined,
) {
  if (directory !== undefined && directory !== context.location.directory) {
    await controller.detach(sessionID)
    return
  }
  if (directory === undefined) {
    let owned = false
    try {
      owned = ownsSession(context, await context.session.get({ sessionID: sessionID as never }))
    } catch {
      owned = false
    }
    if (!owned) {
      await controller.detach(sessionID)
      return
    }
  }
  if (!controller.hasState(sessionID)) {
    const stored = decodeState(await context.storage.get(storageKey(sessionID)).catch(() => undefined))
    if (stored) controller.hydrate(sessionID, stored)
  }
  await controller.wake(sessionID)
}

function toBackground(work: IdleWork): DelayedQueueBackground {
  if (work.kind === "shell") {
    return {
      kind: work.kind,
      sessionID: work.sessionID,
      shellID: work.shellID ?? "",
      command: work.command ?? "",
      label: work.command ?? "",
    }
  }
  if (work.kind === "subagent") {
    return {
      kind: work.kind,
      sessionID: work.sessionID,
      childSessionID: work.childSessionID ?? "",
      agent: work.agent ?? "",
      description: work.description ?? "",
      label: work.description ?? "",
    }
  }
  if (work.kind === "image") {
    return { kind: work.kind, sessionID: work.sessionID, path: work.path ?? "", model: work.model ?? "", label: work.path }
  }
  if (work.kind === "video") return { kind: work.kind, sessionID: work.sessionID, path: work.path ?? "", label: work.path }
  return { kind: work.kind, sessionID: work.sessionID, jobID: work.jobID ?? "", label: "Code Mode script" }
}

function toJob(info: Record<string, unknown>): DelayedQueueJob | undefined {
  if (typeof info.id !== "string" || typeof info.kind !== "string" || typeof info.sessionID !== "string") return undefined
  return {
    id: info.id,
    kind: info.kind,
    sessionID: info.sessionID,
    status: typeof info.status === "string" ? info.status : "running",
    ...(typeof info.childSessionID === "string" ? { childSessionID: info.childSessionID } : {}),
    ...(typeof info.shellID === "string" ? { shellID: info.shellID } : {}),
    ...(typeof info.command === "string" ? { command: info.command } : {}),
    ...(typeof info.description === "string" ? { description: info.description } : {}),
    ...(typeof info.title === "string" ? { title: info.title } : {}),
    ...(typeof info.path === "string" ? { path: info.path } : {}),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
