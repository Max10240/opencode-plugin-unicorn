import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { CmuxNotifyController, type BackgroundJob, type BackgroundWork } from "./controller.js"
import { clean, describe, notifyCmux, resolveCmuxSessionTarget } from "./cmux.js"
import {
  cmuxNotifyEnabled,
  parseCmuxNotifyOptions,
  type CmuxNotifyOptions,
} from "./options.js"
import { cmuxBinary, isBusy, ownsSession, resolveCmuxTarget, sessionSubtitle } from "./session.js"
import { CmuxNotifyRpc } from "./rpc.js"
import { DEFAULT_TUI_TARGET_TTL_MS, TuiTargetStore } from "./targets.js"

type PluginContext = Pick<Context, "options" | "session" | "event" | "location" | "rpc">

type SessionInfo = Awaited<ReturnType<Context["session"]["get"]>>
type SessionError = { readonly type?: string; readonly message?: string }

const MAX_SEED_PAGES = 10
const SEED_PAGE_SIZE = 200

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function setupCmuxNotify(context: PluginContext) {
  let options: CmuxNotifyOptions
  try {
    options = parseCmuxNotifyOptions(context.options)
  } catch (error) {
    console.warn(`Cmux notify disabled: ${message(error)}`)
    return async () => {}
  }
  if (!options.enabled || !cmuxNotifyEnabled(context.options)) return async () => {}
  if (typeof context.session?.hook !== "function") {
    console.warn("Cmux notify disabled: the running OpenCode does not expose session hooks")
    return async () => {}
  }

  const fallback = resolveCmuxTarget(options)
  // No environment target is not an error: a TUI can register its own workspace/surface. Keep
  // the plugin alive for that case when the server exposes RPC; otherwise there is nothing to do.
  if (fallback === undefined && typeof context.rpc?.register !== "function") return async () => {}
  const binary = cmuxBinary(options.binary)
  const explicit = options.workspace !== undefined || options.surface !== undefined
  const tuiTargets = new TuiTargetStore()

  let lastWarningAt = 0
  const warn = (text: string) => {
    const now = Date.now()
    if (now - lastWarningAt < 60_000) return
    lastWarningAt = now
    console.warn(text)
  }

  const sessionInfo = async (sessionID: string): Promise<SessionInfo | undefined> => {
    try {
      return await context.session.get({ sessionID })
    } catch {
      return undefined
    }
  }

  const shouldNotify = async (sessionID: string): Promise<boolean> => {
    if (fallback === undefined && tuiTargets.get(sessionID) === undefined) return false
    const info = await sessionInfo(sessionID)
    if (info === undefined) return false
    if (!ownsSession(context.location, info)) return false
    if (!options.notifySubagents && info.parentID !== undefined) return false
    return true
  }

  /**
   * A shared OpenCode server keeps the cmux environment of the process that started it. Resolve
   * every Session through `cmux current --json` so two workspaces (or two panes) that share one
   * server still notify their own placement. Explicit workspace/surface options stay authoritative.
   */
  const resolveSessionTarget = async (sessionID: string) => {
    if (explicit) return fallback
    const tui = tuiTargets.get(sessionID)
    if (tui !== undefined) {
      return {
        workspace: tui.workspace,
        ...(options.target === "surface" && tui.surface !== undefined ? { surface: tui.surface } : {}),
      }
    }
    const mapped = await resolveCmuxSessionTarget({
      binary,
      sessionID,
      timeoutMs: options.timeoutMs,
    })
    if (mapped === undefined) return fallback
    const workspace = mapped.workspace ?? fallback?.workspace
    const surface =
      options.target === "surface"
        ? mapped.surface ??
          (mapped.workspace === undefined || mapped.workspace === fallback?.workspace ? fallback?.surface : undefined)
        : undefined
    if (workspace === undefined && surface === undefined) return undefined
    return {
      ...(workspace === undefined ? {} : { workspace }),
      ...(surface === undefined ? {} : { surface }),
    }
  }

  const send = async (sessionID: string, body: string): Promise<void> => {
    const info = await sessionInfo(sessionID)
    if (info === undefined || !ownsSession(context.location, info)) return
    const target = await resolveSessionTarget(sessionID)
    if (target === undefined) return
    const result = await notifyCmux({
      binary,
      title: options.title,
      ...(options.includeSessionTitle ? { subtitle: sessionSubtitle(info) } : {}),
      body,
      ...(target.workspace === undefined ? {} : { workspace: target.workspace }),
      ...(target.surface === undefined ? {} : { surface: target.surface }),
      desktop: options.desktop,
      timeoutMs: options.timeoutMs,
    })
    const failure = describe(result)
    if (failure) warn(`Cmux notify failed for ${sessionID}: ${failure}`)
  }

  const controller = new CmuxNotifyController({
    recheckMs: options.recheckMs,
    waitForBackground: options.waitForBackground,
    waitKinds: options.waitKinds,
    waitDescendants: options.waitDescendants,
    notifyOnSuccess: options.notifyOnSuccess,
    notifyOnFailure: options.notifyOnFailure,
    notifyOnInterrupt: options.notifyOnInterrupt,
    interruptReasons: options.interruptReasons,
    now: () => Date.now(),
    isBusy: async (sessionID) => {
      const info = await sessionInfo(sessionID)
      return info === undefined ? false : isBusy(info)
    },
    parentOf: async (sessionID) => {
      const info = await sessionInfo(sessionID)
      return info?.parentID ?? null
    },
    shouldNotify,
    notifySuccess: (sessionID) => send(sessionID, "Task completed"),
    notifyFailure: (sessionID, error) => send(sessionID, failureBody(error, options.includeError)),
    notifyInterrupt: (sessionID, reason) => send(sessionID, `Interrupted (${reason})`),
    onError: (error, sessionID) => console.warn(`Cmux notify failed for ${sessionID}: ${message(error)}`),
  })

  let rpcRegistration: { dispose: () => Promise<void> } | undefined
  if (typeof context.rpc?.register === "function") {
    try {
      rpcRegistration = await context.rpc.register(CmuxNotifyRpc, {
        register: async (input, request) => {
          const value = input as { sessionID: string; workspace: string; surface?: string; pid?: number }
          const info = await sessionInfo(value.sessionID)
          if (info === undefined || !ownsSession(context.location, info)) {
            return request.error("invalid", "Session is not in this directory", {})
          }
          const workspace = value.workspace.trim()
          if (!workspace) return request.error("invalid", "workspace must be non-empty", {})
          const surface = value.surface?.trim()
          const pid =
            value.pid !== undefined && Number.isFinite(value.pid) && value.pid > 0
              ? Math.floor(value.pid)
              : undefined
          const target = tuiTargets.register(value.sessionID, {
            workspace,
            ...(surface ? { surface } : {}),
            ...(pid === undefined ? {} : { pid }),
          })
          return { registered: true, expiresAt: target.at + DEFAULT_TUI_TARGET_TTL_MS }
        },
        clear: async (input) => {
          const value = input as { sessionID: string }
          return { cleared: tuiTargets.clear(value.sessionID) }
        },
        status: async () => ({ targets: tuiTargets.list() }),
      })
    } catch (error) {
      console.warn(`Cmux notify TUI registration unavailable: ${message(error)}`)
    }
  }

  type HookRegistration = { dispose(): Promise<void> }
  let idleHook: HookRegistration | undefined
  let promptHook: HookRegistration | undefined
  try {
    idleHook = await context.session.hook("experimental.idle", (event) => {
      try {
        void controller.onIdle(event.sessionID, event.background.map(toBackground)).catch((error) => {
          console.warn(`Cmux notify idle handling failed for ${event.sessionID}: ${message(error)}`)
        })
      } catch (error) {
        console.warn(`Cmux notify idle handling failed for ${event.sessionID}: ${message(error)}`)
      }
    })
    promptHook = await context.session.hook("prompt", async (event) => {
      try {
        // Await the turn marker so a very fast first idle boundary cannot overtake it.
        await controller.onPrompt(event.sessionID)
      } catch (error) {
        console.warn(`Cmux notify prompt handling failed for ${event.sessionID}: ${message(error)}`)
      }
    })
  } catch (error) {
    if (idleHook) await idleHook.dispose().catch(() => undefined)
    if (promptHook) await promptHook.dispose().catch(() => undefined)
    controller.dispose()
    await rpcRegistration?.dispose().catch(() => undefined)
    console.warn(`Cmux notify disabled: ${message(error)}`)
    return async () => {}
  }
  if (idleHook === undefined || promptHook === undefined) {
    await idleHook?.dispose().catch(() => undefined)
    controller.dispose()
    await rpcRegistration?.dispose().catch(() => undefined)
    return async () => {}
  }
  const idle = idleHook
  const prompt = promptHook

  const abort = new AbortController()
  void watchEvents(context, controller, tuiTargets, abort.signal)
  void seed(context, controller, options).catch((error) => {
    console.warn(`Cmux notify could not seed running sessions: ${message(error)}`)
  })

  return async () => {
    abort.abort()
    controller.dispose()
    tuiTargets.clearAll()
    await idle.dispose()
    await prompt.dispose()
    await rpcRegistration?.dispose()
  }
}

function failureBody(error: SessionError | undefined, includeError: boolean): string {
  if (!includeError) return "Execution failed"
  const detail = error?.message?.trim()
  if (!detail) return "Execution failed"
  return `Execution failed: ${clean(detail, 600)}`
}

function toBackground(work: {
  readonly kind: string
  readonly sessionID: string
  readonly jobID?: string
  readonly shellID?: string
  readonly childSessionID?: string
}): BackgroundWork {
  return {
    kind: work.kind,
    sessionID: work.sessionID,
    ...(work.jobID === undefined ? {} : { jobID: work.jobID }),
    ...(work.shellID === undefined ? {} : { shellID: work.shellID }),
    ...(work.childSessionID === undefined ? {} : { childSessionID: work.childSessionID }),
  }
}

function toJob(info: unknown): BackgroundJob | undefined {
  if (!isRecord(info)) return undefined
  if (typeof info.id !== "string" || !info.id) return undefined
  if (typeof info.sessionID !== "string" || !info.sessionID) return undefined
  if (typeof info.kind !== "string" || !info.kind) return undefined
  if (typeof info.status !== "string" || !info.status) return undefined
  return {
    id: info.id,
    sessionID: info.sessionID,
    kind: info.kind,
    status: info.status,
    ...(typeof info.childSessionID === "string" ? { childSessionID: info.childSessionID } : {}),
  }
}

async function watchEvents(
  context: PluginContext,
  controller: CmuxNotifyController,
  tuiTargets: TuiTargetStore,
  signal: AbortSignal,
) {
  try {
    for await (const event of context.event.subscribe({ signal })) {
      try {
        const data = payload(event)
        const type = event.type as string
        if (type === "experimental.job.updated") {
          const job = toJob(data.info)
          if (job) {
            void controller.onJob(job).catch((error) => console.warn(`Cmux notify job handling failed: ${message(error)}`))
          }
          continue
        }
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
        if (!sessionID) continue
        if (type === "session.execution.started") {
          void controller.onExecutionStarted(sessionID)
          continue
        }
        if (type === "session.execution.failed") {
          const error = isRecord(data.error) ? (data.error as SessionError) : undefined
          void controller.onExecutionFailed(sessionID, error)
          continue
        }
        if (type === "session.execution.interrupted") {
          const reason = typeof data.reason === "string" ? data.reason : "shutdown"
          void controller.onExecutionInterrupted(sessionID, reason)
          continue
        }
        if (type === "session.deleted") {
          tuiTargets.clear(sessionID)
          void controller.onSessionDeleted(sessionID)
          continue
        }
        if (type === "session.moved") {
          const location = isRecord(data.location) ? data.location : undefined
          const directory = typeof location?.directory === "string" ? location.directory : undefined
          const workspaceID = typeof location?.workspaceID === "string" ? location.workspaceID : undefined
          const movedAway =
            typeof directory !== "string" ||
            directory !== context.location.directory ||
            (workspaceID !== undefined &&
              context.location.workspaceID !== undefined &&
              workspaceID !== context.location.workspaceID)
          if (movedAway) {
            tuiTargets.clear(sessionID)
            void controller.onSessionMoved(sessionID)
          }
        }
      } catch (error) {
        console.warn(`Cmux notify event handling failed: ${message(error)}`)
      }
    }
  } catch (error) {
    if (!signal.aborted) console.warn(`Cmux notify event stream failed: ${message(error)}`)
  }
}

async function seed(context: PluginContext, controller: CmuxNotifyController, options: CmuxNotifyOptions) {
  if (typeof context.session.list !== "function") return
  let cursor: string | undefined
  for (let pageIndex = 0; pageIndex < MAX_SEED_PAGES; pageIndex++) {
    const page = await context.session.list({
      limit: SEED_PAGE_SIZE,
      order: "desc",
      ...(cursor === undefined ? {} : { cursor }),
    })
    for (const info of page.data) {
      if (!ownsSession(context.location, info)) continue
      if (!options.notifySubagents && info.parentID !== undefined) continue
      if (!isBusy(info)) continue
      void controller.seed(info.id)
    }
    const next = page.cursor?.next
    if (typeof next !== "string" || !next || page.data.length === 0) return
    cursor = next
  }
}

function payload(event: { readonly data?: unknown; readonly properties?: unknown }): Record<string, unknown> {
  if (isRecord(event.data)) return event.data
  if (isRecord(event.properties)) return event.properties
  return {}
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export default Plugin.define({
  id: "max10240.cmux-notify",
  async setup(context) {
    return setupCmuxNotify(context)
  },
})
