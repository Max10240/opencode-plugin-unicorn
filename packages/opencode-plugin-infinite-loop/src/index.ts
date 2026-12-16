import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { Error as ToolError } from "@opencode/plugin/promise/tool"
import {
  InfiniteLoopController,
  isSessionBusy,
  type InfiniteLoopAbort,
  type InfiniteLoopStatus,
  type PersistedInfiniteLoop,
} from "./controller.js"
import { MAX_COOLDOWN_MS, infiniteLoopEnabled, parseInfiniteLoopOptions, type InfiniteLoopOptions } from "./options.js"
import { QUESTION_TOOL, blocksQuestion } from "./question.js"
import { InfiniteLoopRpc, toListItem, toStatusPayload } from "./rpc.js"
import { SessionTracker } from "./tracker.js"

type PluginContext = Pick<Context, "options" | "rpc" | "session" | "event" | "location" | "tool" | "storage">

type Runtime = {
  readonly controller: InfiniteLoopController
  readonly tracker: SessionTracker
  refs: number
  context: PluginContext
  contexts: PluginContext[]
  options: InfiniteLoopOptions
  readonly persistChains: Map<string, Promise<void>>
  storageWarned: boolean
}

const STORAGE_PREFIX = "task:"
const MAX_SCAN_PAGES = 100
const SESSION_PAGE_SIZE = 200
const MAX_SESSION_PAGES = 100

// OpenCode can load the same plugin module once per location. Keep the runtime on
// globalThis so every location instance observes the same tasks and session tree.
const RUNTIME_KEY = Symbol.for("max10240.infinite-loop.runtime")
const registry = globalThis as typeof globalThis & { [RUNTIME_KEY]?: Runtime }
let shared: Runtime | undefined = registry[RUNTIME_KEY]

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

function createRuntime(context: PluginContext, options: InfiniteLoopOptions): Runtime {
  const tracker = new SessionTracker()
  const runtime = {} as Runtime
  const controller = new InfiniteLoopController({
    delayMs: options.delayMs,
    recheckMs: options.recheckMs,
    cooldownMs: options.cooldownMs,
    now: () => Date.now(),
    timers: { setTimeout, clearTimeout },
    isBusy: async (sessionID) => {
      const known = tracker.statusOf(sessionID)
      if (known !== undefined) return known === "running"
      try {
        // The tracker normally answers from memory. The fallback is bounded so a
        // stalled session read cannot leave a task without a timer.
        const info = await withTimeout(runtime.context.session.get({ sessionID }), 5_000)
        if (info === undefined) return true
        tracker.remember(info)
        return isSessionBusy(info)
      } catch {
        return true
      }
    },
    hasRunningWork: async (sessionID) => tracker.hasRunningWork(sessionID),
    send: async (sessionID) => {
      await runtime.context.session.prompt({
        sessionID,
        text: runtime.options.message,
        metadata: { infiniteLoop: true },
      })
    },
    onError: (error, sessionID) => {
      console.warn(`Infinite loop nudge failed for ${sessionID}: ${describe(error)}`)
    },
    onState: (sessionID, status) => {
      void persistStatus(runtime, sessionID, status)
    },
  })
  Object.assign(runtime, {
    controller,
    tracker,
    refs: 0,
    context,
    contexts: [],
    options,
    persistChains: new Map<string, Promise<void>>(),
    storageWarned: false,
  })
  shared = runtime
  registry[RUNTIME_KEY] = runtime
  return runtime
}

export async function setupInfiniteLoop(context: PluginContext) {
  let options: InfiniteLoopOptions
  try {
    options = parseInfiniteLoopOptions(context.options)
  } catch (error) {
    console.warn(`Infinite loop disabled: ${describe(error)}`)
    return async () => {}
  }
  if (!options.enabled || !infiniteLoopEnabled(context.options) || !context.rpc) return async () => {}
  if (typeof context.session?.hook !== "function") {
    console.warn("Infinite loop disabled: the running OpenCode does not expose the experimental.idle session hook")
    return async () => {}
  }

  const runtime = shared ?? registry[RUNTIME_KEY] ?? createRuntime(context, options)
  shared = runtime
  registry[RUNTIME_KEY] = runtime
  runtime.context = context
  if (!runtime.contexts.includes(context)) runtime.contexts.push(context)
  runtime.options = options
  runtime.refs += 1
  const tracker = runtime.tracker
  const controller = runtime.controller

  // Restore tasks persisted before a restart. Each location setup only hydrates its own
  // sessions; the shared controller already holds the rest.
  const loaded = await loadStored(context, controller, tracker).catch((error) => {
    console.warn(`Infinite loop could not restore persisted tasks: ${describe(error)}`)
    return 0
  })
  if (loaded > 0) console.info(`Infinite loop restored ${loaded} task(s)`)

  const idleHook = await context.session.hook("experimental.idle", (event) => {
    try {
      tracker.onIdle(event.sessionID, event.background)
      controller.onIdle(event.sessionID, event.background)
    } catch (error) {
      console.warn(`Infinite loop idle handling failed for ${event.sessionID}: ${describe(error)}`)
    }
  })
  const promptHook = await context.session.hook("prompt", (event) => {
    const own = isRecord(event.metadata) && event.metadata.infiniteLoop === true
    try {
      tracker.onPrompt(event.sessionID, own)
      controller.onPrompt(event.sessionID, own)
    } catch (error) {
      console.warn(`Infinite loop prompt handling failed for ${event.sessionID}: ${describe(error)}`)
    }
  })
  // A question stops the agent until a human answers. While a task is active, the call is rejected
  // with the configured text instead, so the model keeps working and the loop never waits on the user.
  let questionHook: { dispose(): Promise<void> } | undefined
  if (typeof context.tool?.hook === "function") {
    try {
      questionHook = await context.tool.hook("execute.before", (event) => {
        if (event.tool !== QUESTION_TOOL) return
        if (!runtime.options.blockQuestions) return
        let blocked = false
        try {
          blocked = blocksQuestion(event.sessionID, {
            hasLoop: (sessionID) => controller.hasTask(sessionID),
            parentOf: (sessionID) => tracker.parentOf(sessionID),
          })
        } catch (error) {
          console.warn(`Infinite loop question check failed for ${event.sessionID}: ${describe(error)}`)
          return
        }
        if (blocked) throw new ToolError({ message: runtime.options.questionMessage })
      })
    } catch (error) {
      console.warn(`Infinite loop question blocking unavailable: ${describe(error)}`)
    }
  }

  const aborts = new AbortController()
  if (typeof context.event?.subscribe === "function") {
    void watchEvents(context, aborts.signal, controller, tracker)
  }
  // The seed runs once at server startup. Later attaches reuse the live directory.
  void tracker.seed({ session: context.session })

  let registration: { dispose(): Promise<void> } | undefined
  try {
    registration = await context.rpc.register(InfiniteLoopRpc, {
      status: async (raw) => {
        const input = raw as { sessionID: string }
        return toStatusPayload(controller.status(input.sessionID))
      },
      list: async () => {
        const items = controller.activeStatuses().map(({ sessionID, status }) =>
          toListItem(sessionID, status, tracker.info(sessionID)),
        )
        items.sort((left, right) => {
          const directory = (left.directory ?? "").localeCompare(right.directory ?? "")
          if (directory !== 0) return directory
          return (left.title ?? left.sessionID).localeCompare(right.title ?? right.sessionID)
        })
        return items
      },
      start: async (raw, request) => {
        const input = raw as { sessionID: string; durationMs: number; cooldownMs?: number }
        if (typeof input.durationMs !== "number" || !Number.isFinite(input.durationMs) || input.durationMs <= 0) {
          return request.error("invalid", "durationMs must be a positive number of milliseconds", {})
        }
        if (
          input.cooldownMs !== undefined &&
          (typeof input.cooldownMs !== "number" || !Number.isFinite(input.cooldownMs) || input.cooldownMs < 0)
        ) {
          return request.error("invalid", "cooldownMs must be a non-negative number of milliseconds", {})
        }
        const cooldownMs = Math.min(
          Math.max(Math.round(input.cooldownMs ?? options.cooldownMs), 0),
          MAX_COOLDOWN_MS,
        )
        const durationMs = Math.min(
          Math.max(Math.round(input.durationMs), options.minDurationMs),
          options.maxDurationMs,
        )
        const known = tracker.statusOf(input.sessionID)
        let alreadyIdle: boolean
        if (known !== undefined) {
          alreadyIdle = known === "idle"
        } else {
          try {
            const info = await withTimeout(context.session.get({ sessionID: input.sessionID }), 5_000)
            if (info) tracker.remember(info)
            alreadyIdle = info !== undefined && !isSessionBusy(info)
          } catch {
            alreadyIdle = false
          }
        }
        const status = controller.start(input.sessionID, durationMs, alreadyIdle, cooldownMs)
        // Await the durable write so a restart right after this reply cannot lose the task.
        await persistStatus(runtime, input.sessionID, status)
        return toStatusPayload(status)
      },
      stop: async (raw) => {
        const input = raw as { sessionID: string }
        const status = controller.stop(input.sessionID)
        await persistStatus(runtime, input.sessionID, status)
        return toStatusPayload(status)
      },
    })
  } catch (error) {
    console.warn(`Infinite loop RPC unavailable: ${describe(error)}`)
  }

  return async () => {
    aborts.abort()
    if (questionHook) await questionHook.dispose()
    await idleHook.dispose()
    await promptHook.dispose()
    if (registration) await registration.dispose()
    runtime.contexts = runtime.contexts.filter((item) => item !== context)
    if (runtime.context === context) runtime.context = runtime.contexts[0] ?? context
    runtime.refs -= 1
    if (runtime.refs <= 0) {
      controller.dispose()
      if (shared === runtime) shared = undefined
      if (registry[RUNTIME_KEY] === runtime) delete registry[RUNTIME_KEY]
    }
  }
}

function storageKey(sessionID: string): string {
  return STORAGE_PREFIX + sessionID
}

function storageOf(context: PluginContext): PluginContext["storage"] | undefined {
  const storage = context.storage
  if (!storage) return undefined
  if (
    typeof storage.set !== "function" ||
    typeof storage.remove !== "function" ||
    typeof storage.scan !== "function"
  ) {
    return undefined
  }
  return storage
}

/**
 * Persists the durable snapshot of one task after every state change. Writes for a session
 * are chained so a slow older write cannot overwrite a newer snapshot. Inactive statuses
 * (stopped, expired, deleted) remove the entry, so only live tasks survive a restart.
 */
function persistStatus(runtime: Runtime, sessionID: string, status: InfiniteLoopStatus): Promise<void> {
  const storage = storageOf(runtime.context)
  if (storage === undefined) {
    if (!runtime.storageWarned) {
      runtime.storageWarned = true
      console.warn("Infinite loop persistence unavailable: storage is missing, tasks will not survive a restart")
    }
    return Promise.resolve()
  }
  const value =
    status.active && status.startedAt !== undefined && status.deadline !== undefined
      ? {
          version: 1 as const,
          sessionID,
          startedAt: status.startedAt,
          deadline: status.deadline,
          cooldownMs: status.cooldownMs ?? runtime.options.cooldownMs,
          sentCount: status.sentCount ?? 0,
          ...(status.lastSentAt === undefined ? {} : { lastSentAt: status.lastSentAt }),
          ...(status.lastInputAt === undefined ? {} : { lastInputAt: status.lastInputAt }),
          ...(status.phase === "paused" ? { paused: true } : {}),
          updatedAt: Date.now(),
        }
      : undefined
  const chains = runtime.persistChains
  const previous = chains.get(sessionID) ?? Promise.resolve()
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      if (value === undefined) await storage.remove(storageKey(sessionID))
      else await storage.set(storageKey(sessionID), value as never)
    })
    .catch((error) => {
      console.warn(`Infinite loop could not persist ${sessionID}: ${describe(error)}`)
    })
  chains.set(sessionID, next)
  void next.finally(() => {
    if (chains.get(sessionID) === next) chains.delete(sessionID)
  })
  return next
}

/**
 * Plugin storage is shared across folders, so a task entry found in storage may belong to a
 * session owned by a different OpenCode instance. Only the instance loaded at that session's
 * exact directory may hydrate it; other entries stay stored for their own location.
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

export async function loadStored(
  context: PluginContext,
  controller: Pick<InfiniteLoopController, "restore">,
  tracker: Pick<SessionTracker, "remember">,
): Promise<number> {
  const storage = storageOf(context)
  if (storage === undefined) return 0
  let after: string | undefined
  const seen = new Set<string>()
  const stored = new Map<string, PersistedInfiniteLoop>()
  for (let pageIndex = 0; pageIndex < MAX_SCAN_PAGES; pageIndex++) {
    const page = await storage.scan({
      prefix: STORAGE_PREFIX,
      limit: 100,
      ...(after === undefined ? {} : { after }),
    })
    for (const entry of page.entries) {
      const sessionID = entry.key.slice(STORAGE_PREFIX.length)
      const state = decodePersisted(entry.value)
      if (!sessionID || !state || state.sessionID !== sessionID) continue
      stored.set(sessionID, state)
    }
    const next = page.next === undefined || page.next === "" ? undefined : page.next
    if (!next || next === after || seen.has(next) || page.entries.length === 0) break
    seen.add(next)
    after = next
  }

  let live: Set<string> | undefined
  let liveLoaded = false
  let loaded = 0
  for (const [sessionID, state] of stored) {
    // A deadline that passed while the server was down ends the task for good.
    if (state.deadline <= Date.now()) {
      await storage.remove(storageKey(sessionID)).catch((error) => {
        console.warn(`Infinite loop could not remove expired task ${sessionID}: ${describe(error)}`)
      })
      continue
    }
    let info: Awaited<ReturnType<PluginContext["session"]["get"]>> | undefined
    try {
      info = await withTimeout(context.session.get({ sessionID }), 5_000)
    } catch (error) {
      // Only a session missing from both the read and the authoritative list is deleted. A
      // startup list can be briefly empty before the session service is ready.
      if (!liveLoaded) {
        liveLoaded = true
        live = await liveSessionIDs(context).catch(() => undefined)
      }
      if (live !== undefined && live.size > 0 && !live.has(sessionID)) {
        await storage.remove(storageKey(sessionID)).catch((removeError) => {
          console.warn(`Infinite loop could not remove deleted session ${sessionID}: ${describe(removeError)}`)
        })
        continue
      }
      console.warn(`Infinite loop skipped a missing session ${sessionID}: ${describe(error)}`)
      continue
    }
    if (info === undefined) {
      console.warn(`Infinite loop skipped a session read that timed out: ${sessionID}`)
      continue
    }
    if (!ownsSession(context, info)) continue
    tracker.remember(info)
    if (controller.restore(state)) loaded++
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
      // prove that a stored task's session is really gone.
      ...(cursor === undefined ? {} : { cursor }),
    })
    if (!page || !Array.isArray(page.data)) return undefined
    for (const info of page.data) if (typeof info.id === "string") ids.add(info.id)
    const next = page.cursor?.next
    if (typeof next !== "string" || !next) return ids
    cursor = next
  }
  // A truncated set cannot prove a session is gone, so report unknown instead.
  return undefined
}

export function decodePersisted(value: unknown): PersistedInfiniteLoop | undefined {
  if (!isRecord(value) || value.version !== 1) return undefined
  if (typeof value.sessionID !== "string" || !value.sessionID) return undefined
  const { startedAt, deadline, cooldownMs, sentCount } = value
  if (typeof startedAt !== "number" || !Number.isFinite(startedAt)) return undefined
  if (typeof deadline !== "number" || !Number.isFinite(deadline) || deadline <= startedAt) return undefined
  if (typeof cooldownMs !== "number" || !Number.isFinite(cooldownMs) || cooldownMs < 0) return undefined
  if (typeof sentCount !== "number" || !Number.isSafeInteger(sentCount) || sentCount < 0) return undefined
  return {
    version: 1,
    sessionID: value.sessionID,
    startedAt,
    deadline,
    cooldownMs,
    sentCount,
    ...(typeof value.lastSentAt === "number" && Number.isFinite(value.lastSentAt)
      ? { lastSentAt: value.lastSentAt }
      : {}),
    ...(typeof value.lastInputAt === "number" && Number.isFinite(value.lastInputAt)
      ? { lastInputAt: value.lastInputAt }
      : {}),
    ...(value.paused === true ? { paused: true } : {}),
  }
}

async function watchEvents(
  context: PluginContext,
  signal: AbortSignal,
  controller: InfiniteLoopController,
  tracker: SessionTracker,
) {
  while (!signal.aborted) {
    try {
      for await (const event of context.event.subscribe({ signal })) {
        try {
          handleEvent(event, controller, tracker)
        } catch (error) {
          console.warn(`Infinite loop event handling failed: ${describe(error)}`)
        }
      }
    } catch {
      // The stream ends with the server or a transport error; reconnect until the plugin unloads.
    }
    if (signal.aborted) return
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    // Reconcile deletions and status changes missed during the stream gap.
    void tracker.seed({ session: context.session }, 2_000, true)
  }
}

function handleEvent(
  event: { readonly type?: string; readonly created?: number; readonly location?: { readonly directory?: string }; readonly data?: unknown },
  controller: InfiniteLoopController,
  tracker: SessionTracker,
) {
  const type = event.type
  if (!type) return
  tracker.handle(event)
  const data = isRecord(event.data) ? event.data : {}
  const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
  if (!sessionID) return

  if (type === "session.deleted") {
    controller.onSessionDeleted(sessionID)
    return
  }
  if (type === "session.execution.failed") {
    controller.onAborted(sessionID, { type: "failed" })
    return
  }
  if (type === "session.execution.interrupted") {
    const reason = typeof data.reason === "string" ? data.reason : "shutdown"
    if (reason === "user") {
      // Pause the task if the interrupted session is the task or one of its descendants.
      let current: string | undefined = sessionID
      const seen = new Set<string>()
      while (current !== undefined && !seen.has(current)) {
        seen.add(current)
        if (controller.hasTask(current)) controller.onAborted(current, { type: "interrupted", reason: "user" })
        current = tracker.parentOf(current)
      }
      return
    }
    controller.onAborted(sessionID, { type: "interrupted", reason })
    return
  }
  if (type === "session.inbox.enqueued") {
    const own = ownInbox(event.data)
    tracker.onInboxEnqueued(sessionID, own)
    controller.onInboxEnqueued(sessionID, own)
    return
  }
  if (type === "session.inbox.cancelled") {
    tracker.onInboxCancelled(sessionID)
    controller.onInputCancelled(sessionID)
  }
}

function ownInbox(data: unknown): boolean {
  if (!isRecord(data)) return false
  const item = isRecord(data.item) ? data.item : undefined
  const payload = isRecord(item?.payload) ? item.payload : undefined
  const metadata = isRecord(payload?.metadata) ? payload.metadata : undefined
  return metadata?.infiniteLoop === true
}

export default Plugin.define({
  id: "max10240.infinite-loop",
  async setup(context) {
    return setupInfiniteLoop(context)
  },
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
