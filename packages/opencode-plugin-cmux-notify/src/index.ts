import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { CmuxNotifyController, type BackgroundJob, type BackgroundWork } from "./controller.js"
import { clean, describe, isWorkspaceDisplayed, notifyCmux, resolveCmuxSessionTarget } from "./cmux.js"
import {
  cmuxNotifyEnabled,
  parseCmuxNotifyOptions,
  type CmuxNotifyOptions,
} from "./options.js"
import { ProjectTargetRegistry, type TargetStorage } from "./registry.js"
import { cmuxBinary, isBusy, isNotificationMuted, ownsSession, resolveCmuxTarget, sessionSubtitle } from "./session.js"
import { CmuxNotifyRpc } from "./rpc.js"
import { TuiTargetStore } from "./targets.js"

type PluginContext = Pick<Context, "options" | "session" | "event" | "location" | "rpc" | "storage">

type SessionInfo = Awaited<ReturnType<Context["session"]["get"]>>
type SessionError = { readonly type?: string; readonly message?: string }
type NotifiedPayload = { readonly sessionID: string; readonly workspace?: string; readonly surface?: string; readonly pid?: number }
type ResolvedTarget = { readonly workspace?: string; readonly surface?: string; readonly pid?: number }
type HookRegistration = { dispose(): Promise<void> }
type ActiveHooks = { readonly idle: HookRegistration; readonly prompt: HookRegistration; readonly abort: AbortController }

const MAX_SEED_PAGES = 10
const SEED_PAGE_SIZE = 200
const QUESTION_BODY = "Waiting for your answer"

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

  const fallback = resolveCmuxTarget(options)
  const rpcAvailable = typeof context.rpc?.register === "function"
  // Without cmux and without RPC there is nothing to notify and nothing to register.
  if (fallback === undefined && !rpcAvailable) return async () => {}
  // With RPC but no cmux environment the plugin stays inert and only listens for a TUI that
  // registers its own placement; hooks and events are installed on that first registration.
  const lazy = fallback === undefined
  if (!lazy && typeof context.session?.hook !== "function") {
    console.warn("Cmux notify disabled: the running OpenCode does not expose session hooks")
    return async () => {}
  }

  const binary = cmuxBinary(options.binary)
  const tuiTargets = new TuiTargetStore()
  // Storage is shared by every location of a project and survives a location unloading, so a
  // Session can fall back to another worktree's cmux tab instead of the service environment.
  const projectTargets = new ProjectTargetRegistry(context.storage as TargetStorage | undefined)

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

  const resolved = (target: { readonly workspace: string; readonly surface?: string; readonly pid?: number }): ResolvedTarget => ({
    workspace: target.workspace,
    ...(options.target === "surface" && target.surface !== undefined ? { surface: target.surface } : {}),
    ...(target.pid === undefined ? {} : { pid: target.pid }),
  })

  const hasTarget = async (sessionID: string, info: SessionInfo): Promise<boolean> => {
    if ((await projectTargets.get(sessionID)) !== undefined) return true
    if (tuiTargets.get(sessionID) !== undefined) return true
    return (
      (await projectTargets.sibling({
        projectID: info.projectID,
        exclude: sessionID,
        directory: info.location.directory,
      })) !== undefined
    )
  }

  const shouldNotify = async (sessionID: string): Promise<boolean> => {
    const info = await sessionInfo(sessionID)
    if (info === undefined) return false
    if (!ownsSession(context.location, info)) return false
    // Subagent (child) sessions never notify for their own turns; the parent's notification
    // still waits for them to drain.
    if (info.parentID != null) return false
    if (isNotificationMuted(info)) return false
    if (fallback === undefined && !(await hasTarget(sessionID, info))) return false
    return true
  }

  /**
   * Resolution order: the Session's own TUI target, another cmux tab of the same project
   * (preferring this worktree), `cmux current`, then the server environment. The same-project step
   * keeps a notification inside the project instead of the service pane.
   */
  const resolveSessionTarget = async (sessionID: string, info: SessionInfo): Promise<ResolvedTarget | undefined> => {
    const own = (await projectTargets.get(sessionID)) ?? tuiTargets.get(sessionID)
    if (own !== undefined) return resolved(own)
    const sibling = await projectTargets.sibling({
      projectID: info.projectID,
      exclude: sessionID,
      directory: info.location.directory,
    })
    if (sibling !== undefined) return resolved(sibling)
    const mapped = await resolveCmuxSessionTarget({
      binary,
      sessionID,
      timeoutMs: options.timeoutMs,
    })
    if (mapped === undefined) return fallback === undefined ? undefined : { ...fallback }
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

  let emitNotified: ((payload: NotifiedPayload) => void) | undefined
  const send = async (sessionID: string, body: string): Promise<void> => {
    const info = await sessionInfo(sessionID)
    if (info === undefined || !ownsSession(context.location, info)) return
    // Final choke point: a subagent session must never reach cmux, however it got here.
    if (info.parentID != null) return
    if (isNotificationMuted(info)) return
    const target = await resolveSessionTarget(sessionID, info)
    if (target === undefined) return
    // Check whether the target workspace is already displayed before posting so the TUI jump
    // event cannot race a user who focuses immediately after the notification appears. Only a
    // background workspace gets a pending jump; displayed workspaces stay where the user is,
    // even if macOS focus is in another app or another pane. Failed/unknown checks never jump.
    let shouldNotifyTui = false
    if (options.jumpOnNotify && emitNotified !== undefined && target.workspace !== undefined) {
      const displayed = await isWorkspaceDisplayed({
        binary,
        workspace: target.workspace,
        timeoutMs: options.timeoutMs,
      })
      shouldNotifyTui = displayed === false
    }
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
    if (result?.code === 0 && shouldNotifyTui) {
      emitNotified?.({
        sessionID,
        ...(target.workspace === undefined ? {} : { workspace: target.workspace }),
        ...(target.surface === undefined ? {} : { surface: target.surface }),
        ...(target.pid === undefined ? {} : { pid: target.pid }),
      })
    }
  }

  const controller = new CmuxNotifyController({
    recheckMs: options.recheckMs,
    waitForBackground: options.waitForBackground,
    waitKinds: options.waitKinds,
    waitDescendants: options.waitDescendants,
    notifyOnSuccess: options.notifyOnSuccess,
    notifyOnFailure: options.notifyOnFailure,
    notifyOnInterrupt: options.notifyOnInterrupt,
    notifyOnQuestion: options.notifyOnQuestion,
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
    notifyQuestion: (sessionID) => send(sessionID, QUESTION_BODY),
    onError: (error, sessionID) => console.warn(`Cmux notify failed for ${sessionID}: ${message(error)}`),
  })

  let active: ActiveHooks | undefined
  let starting: Promise<void> | undefined
  let disposed = false

  const install = async (): Promise<void> => {
    let idleHook: HookRegistration | undefined
    let promptHook: HookRegistration | undefined
    try {
      idleHook = await context.session.hook("experimental.idle", async (event) => {
        try {
          // Record background waiting before the runner can publish execution.succeeded.
          await controller.onIdle(event.sessionID, event.background.map(toBackground))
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
      if (idleHook === undefined || promptHook === undefined) throw new Error("session hooks are unavailable")
      const abort = new AbortController()
      active = { idle: idleHook, prompt: promptHook, abort }
      void watchEvents(context, controller, tuiTargets, projectTargets, abort.signal)
      void seed(context, controller, options).catch((error) => {
        console.warn(`Cmux notify could not seed running sessions: ${message(error)}`)
      })
    } catch (error) {
      await idleHook?.dispose().catch(() => undefined)
      await promptHook?.dispose().catch(() => undefined)
      throw error
    }
  }

  const activate = (): Promise<void> => {
    if (disposed) return Promise.resolve()
    if (active !== undefined) return Promise.resolve()
    if (starting !== undefined) return starting
    starting = install().finally(() => {
      starting = undefined
    })
    return starting
  }

  let rpcRegistration: { dispose: () => Promise<void> } | undefined
  if (rpcAvailable) {
    try {
      const registration = await context.rpc.register(CmuxNotifyRpc, {
        register: async (input, request) => {
          const value = input as {
            sessionID: string
            workspace: string
            surface?: string
            pid?: number
            current?: boolean
          }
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
          const current = value.current !== false
          // Subagent sessions are never notification targets, so do not store them either;
          // otherwise they could occupy the slot or serve as same-project fallbacks.
          if (info.parentID != null) {
            tuiTargets.clear(value.sessionID)
            await projectTargets.clear(value.sessionID)
            return { registered: false }
          }
          const existing = (await projectTargets.get(value.sessionID)) ?? tuiTargets.get(value.sessionID)
          // A TUI that only showed this Session earlier must not steal it back from the TUI that
          // displays it now; its own refreshes still update its target.
          if (!current && existing !== undefined && existing.current && existing.pid !== pid) {
            return { registered: false }
          }
          const target = tuiTargets.register(value.sessionID, {
            workspace,
            ...(surface ? { surface } : {}),
            ...(pid === undefined ? {} : { pid }),
            current,
          })
          await projectTargets.set({
            sessionID: value.sessionID,
            projectID: info.projectID,
            directory: info.location.directory,
            ...target,
          })
          try {
            await activate()
          } catch (error) {
            console.warn(`Cmux notify could not activate: ${message(error)}`)
          }
          return { registered: true }
        },
        clear: async (input) => {
          const value = input as { sessionID: string }
          await projectTargets.clear(value.sessionID)
          return { cleared: tuiTargets.clear(value.sessionID) }
        },
        status: async () => ({ targets: tuiTargets.list() }),
      })
      rpcRegistration = registration
      emitNotified = (payload) => {
        try {
          const emitted = registration.events?.emit?.("notified", payload)
          void emitted?.catch((error) => {
            warn(`Cmux notify could not publish the TUI jump event: ${message(error)}`)
          })
        } catch (error) {
          warn(`Cmux notify could not publish the TUI jump event: ${message(error)}`)
        }
      }
    } catch (error) {
      console.warn(`Cmux notify TUI registration unavailable: ${message(error)}`)
    }
  }

  if (!lazy) {
    await activate().catch((error) => {
      console.warn(`Cmux notify disabled: ${message(error)}`)
    })
  }

  return async () => {
    disposed = true
    controller.dispose()
    // An activation that started just before disposal may still finish; wait for it before
    // disposing the hooks it installed.
    await starting?.catch(() => undefined)
    if (active !== undefined) {
      active.abort.abort()
      await active.idle.dispose().catch(() => undefined)
      await active.prompt.dispose().catch(() => undefined)
      active = undefined
    }
    // A location can unload while its TUI is still running; the registry entry stays valid and
    // is removed by the TUI's clear, a session event, or the pid check.
    tuiTargets.clearAll()
    emitNotified = undefined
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
  projectTargets: ProjectTargetRegistry,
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
        if (type === "form.created") {
          const form = isRecord(data.form) ? data.form : undefined
          const formID = typeof form?.id === "string" ? form.id : undefined
          const formSessionID = typeof form?.sessionID === "string" ? form.sessionID : undefined
          const metadata = isRecord(form?.metadata) ? form.metadata : undefined
          if (formID !== undefined && formSessionID !== undefined && metadata?.kind === "question") {
            void controller.onQuestion(formSessionID, formID).catch((error) => {
              console.warn(`Cmux notify question handling failed for ${formSessionID}: ${message(error)}`)
            })
          }
          continue
        }
        if (type === "form.replied" || type === "form.cancelled") {
          const formID = typeof data.id === "string" ? data.id : undefined
          const formSessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
          if (formID !== undefined && formSessionID !== undefined) {
            void controller.onQuestionSettled(formSessionID, formID).catch((error) => {
              console.warn(`Cmux notify question cleanup failed for ${formSessionID}: ${message(error)}`)
            })
          }
          continue
        }
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
        if (!sessionID) continue
        if (type === "session.execution.started") {
          void controller.onExecutionStarted(sessionID)
          continue
        }
        if (type === "session.execution.succeeded") {
          void controller.onExecutionSucceeded(sessionID).catch((error) => {
            console.warn(`Cmux notify execution success handling failed for ${sessionID}: ${message(error)}`)
          })
          continue
        }
        if (type === "session.inbox.enqueued") {
          const inboxID = typeof data.inboxID === "string" ? data.inboxID : undefined
          const item = isRecord(data.item) ? data.item : undefined
          if (inboxID !== undefined) {
            void controller
              .onInboxEnqueued(sessionID, inboxID, {
                ...(typeof item?.type === "string" ? { type: item.type } : {}),
                ...(typeof item?.delivery === "string" ? { delivery: item.delivery } : {}),
              })
              .catch((error) => {
                console.warn(`Cmux notify inbox enqueue handling failed for ${sessionID}: ${message(error)}`)
              })
          }
          continue
        }
        if (type === "session.inbox.delivered" || type === "session.inbox.cancelled") {
          const inboxID = typeof data.inboxID === "string" ? data.inboxID : undefined
          if (inboxID !== undefined) {
            void controller.onInboxRemoved(sessionID, inboxID).catch((error) => {
              console.warn(`Cmux notify inbox removal handling failed for ${sessionID}: ${message(error)}`)
            })
          }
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
          void projectTargets.clear(sessionID)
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
            void projectTargets.clear(sessionID)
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
      if (info.parentID != null) continue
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
  setup: (context) => setupCmuxNotify(context),
})
