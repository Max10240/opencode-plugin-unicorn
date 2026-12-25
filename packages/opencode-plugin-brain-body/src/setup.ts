import type { Context } from "@opencode/plugin/promise/plugin"
import type { Result as ToolResult } from "@opencode/plugin/promise/tool"
import { CmuxNotifyController, type BackgroundJob, type BackgroundWork } from "@max10240/opencode-plugin-cmux-notify/controller"
import { registerSendMessageSenderResolver } from "@max10240/opencode-plugin-send-message-across-sessions/protocol"
import { realpathSync } from "node:fs"
import { readFile, realpath } from "node:fs/promises"
import { BrainBodyService, BrainBodyStore, bodyReportText, brainTaskText } from "./bindings.js"
import { BrainBodyRpc } from "./rpc.js"
import {
  ASK_BODY_DELIVERED,
  ASK_BODY_DESCRIPTION,
  ASK_BODY_EMPTY_MESSAGE,
  ASK_BODY_MESSAGE_DESCRIPTION,
  ASK_BODY_NO_DEFAULT_MODEL,
  ASK_BODY_TOOL,
  BODY_SYNC_REMINDER,
  ASK_BODY_UNAVAILABLE,
  ASK_BODY_WRONG_AGENT,
  BRAIN_AGENT_COLOR,
  BRAIN_AGENT_DESCRIPTION,
  BRAIN_AGENT_ID,
  BRAIN_AGENT_PERMISSIONS,
  BRAIN_BODY_TOOL_IDS,
  BRAIN_SYSTEM_PROMPT,
  NON_BRAIN_TOOL_DENY_PERMISSIONS,
  BODY_DISABLED_CROSS_SESSION_TOOL_IDS,
  READ_SHARED_DESCRIPTION,
  READ_SHARED_PATH_DESCRIPTION,
  READ_SHARED_TOOL,
  REPLY_TO_BRAIN_DELIVERED,
  REPLY_TO_BRAIN_DESCRIPTION,
  REPLY_TO_BRAIN_MESSAGE_DESCRIPTION,
  REPLY_TO_BRAIN_TOOL,
  REPLY_TO_BRAIN_UNBOUND,
  type ModelRef,
  formatAccessDenied,
  formatAskFailure,
  formatFileNotFound,
  formatNotAFile,
} from "./protocol.js"
import { resolveReadableSharedFile, sharedDirectoryPath } from "./shared-directory.js"
import {
  RECENT_BRAIN_MODEL_KEY,
  RECENT_BRAIN_POLL_INTERVAL_MS,
  brainAgentModel,
  isBrainAgent,
  modelRefFromSession,
  parseStoredRecentBrainModel,
  resolveRecentBrainModel,
  sameRecentBrainModel,
  type StoredRecentBrainModel,
} from "./recent-brain.js"

export type BrainBodyPluginContext = Pick<Context, "agent" | "session" | "tool" | "storage" | "location" | "model"> & {
  readonly event?: Pick<Context["event"], "subscribe">
  readonly options?: Context["options"]
  readonly rpc?: Context["rpc"]
}

type Disposable = { dispose: () => Promise<void> }
type ToolEditor = Parameters<Parameters<Context["tool"]["transform"]>[0]>[0]

function isBrain(agent: unknown): boolean {
  return String(agent) === BRAIN_AGENT_ID
}

function hideTools(tools: Record<string, unknown>, names: readonly string[]): void {
  for (const name of names) delete tools[name]
}

type PermissionRuleLike = { readonly action: string; readonly resource: string; readonly effect: "allow" | "deny" | "ask" }

type CapturedModelEditor = {
  readonly default?: { readonly get?: () => { providerID: string; modelID: string } | undefined }
  readonly get?: (providerID: string, modelID: string) => { readonly id?: string; readonly type?: string; readonly enabled?: boolean; readonly variants?: readonly unknown[] } | undefined
}

/** Replace rules for the managed actions, then append ours last (last match wins). Idempotent on reload. */
function withRules(
  current: readonly PermissionRuleLike[] | undefined,
  managedActions: readonly string[],
  appended: readonly PermissionRuleLike[],
): PermissionRuleLike[] {
  const managed = new Set(managedActions)
  return [
    ...(current ?? []).filter((rule) => !managed.has(rule.action)),
    ...appended,
  ]
}

export async function setupBrainBody(context: BrainBodyPluginContext): Promise<() => Promise<void>> {
  const locationDirectory = context.location.directory
  const realLocationDirectory = await realpath(locationDirectory).catch(() => locationDirectory)
  const sharedReadPatterns = [
    // Internal reads are permission-checked by their workspace-relative resource.
    ".opencode-plugin-brain/*",
    ...[...new Set([locationDirectory, realLocationDirectory])].map(
      (directory) => `${directory}/.opencode-plugin-brain/*`,
    ),
  ]
  const store = new BrainBodyStore(context)
  await store.hydrate().catch(() => undefined)
  let recentBrainModel: StoredRecentBrainModel | undefined
  try {
    recentBrainModel = parseStoredRecentBrainModel(await context.storage.get(RECENT_BRAIN_MODEL_KEY))
  } catch (error) {
    warn("could not read recent Brain model", error)
  }
  const capturedModelEditor: { editor?: CapturedModelEditor } = {}
  let agentTransformReady = false
  let modelReloadTimer: ReturnType<typeof setTimeout> | undefined
  let recentPollTimer: ReturnType<typeof setInterval> | undefined
  let recentPollInFlight = false
  let recentBrainDisposed = false
  let recentBrainQueue: Promise<void> = Promise.resolve()
  const service = new BrainBodyService(context, store, () => {
    const current = capturedModelEditor.editor?.default?.get?.()
    return current ? { providerID: current.providerID, modelID: current.modelID } : undefined
  })
  const remindedBodies = new Set<string>()
  const replySentBodies = new Set<string>()
  const recheckTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const canonicalCache = new Map<string, string>()
  const canonicalDirectory = (directory: string): string => {
    const cached = canonicalCache.get(directory)
    if (cached !== undefined) return cached
    let result = directory
    try {
      result = realpathSync(directory)
    } catch {}
    canonicalCache.set(directory, result)
    return result
  }
  const sameDirectory = (left: string, right: string): boolean =>
    left === right || canonicalDirectory(left) === canonicalDirectory(right)
  const sessionInfo = async (sessionID: string): Promise<any> => {
    try {
      return await context.session.get({ sessionID: sessionID as never })
    } catch {
      return undefined
    }
  }
  const sessionIsBusy = async (sessionID: string): Promise<boolean> => {
    const info = await sessionInfo(sessionID)
    const busy = info?.time?.busy
    if (typeof busy !== "number") return false
    const idle = info?.time?.idle
    return idle === undefined || busy > idle
  }
  const reloadBrainAgent = async (): Promise<void> => {
    if (recentBrainDisposed) return
    const reload = (context.agent as unknown as { readonly reload?: () => Promise<void> }).reload
    if (typeof reload !== "function") return
    try {
      await reload.call(context.agent)
    } catch (error) {
      warn("could not refresh Brain model default", error)
    }
  }
  const scheduleBrainAgentReload = () => {
    if (!agentTransformReady || modelReloadTimer !== undefined) return
    modelReloadTimer = setTimeout(() => {
      modelReloadTimer = undefined
      void reloadBrainAgent()
    }, 0)
    modelReloadTimer.unref?.()
  }
  const applyRecentBrainSelection = async (next: StoredRecentBrainModel | undefined) => {
    if (sameRecentBrainModel(recentBrainModel, next)) return
    recentBrainModel = next
    await reloadBrainAgent()
  }
  const persistRecentBrainSelection = async (ref: { providerID: string; modelID: string; variant?: string }) => {
    const stored: StoredRecentBrainModel = { ...ref, updatedAt: Date.now() }
    try {
      await context.storage.set(RECENT_BRAIN_MODEL_KEY, stored as never)
    } catch (error) {
      warn("could not persist recent Brain model", error)
      return
    }
    await applyRecentBrainSelection(stored)
  }
  const enqueueRecentBrain = (work: () => Promise<void>) => {
    recentBrainQueue = recentBrainQueue
      .then(() => (recentBrainDisposed ? undefined : work()))
      .catch((error) => warn("recent Brain model tracking failed", error))
  }
  const observeBrainSelection = (type: string, data: Record<string, unknown>) => {
    if (recentBrainDisposed) return
    if (type === "session.created") {
      if (!isBrainAgent(data.agent)) return
      const ref = modelRefFromSession(data.model)
      if (!ref) return
      enqueueRecentBrain(() => persistRecentBrainSelection(ref))
      return
    }
    if (type === "session.model.selected") {
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
      if (!sessionID) return
      const ref = modelRefFromSession(data.model)
      if (!ref) return
      enqueueRecentBrain(async () => {
        const info = await sessionInfo(sessionID)
        if (!isBrainAgent(info?.agent)) return
        await persistRecentBrainSelection(ref)
      })
      return
    }
    if (type === "session.agent.selected") {
      if (!isBrainAgent(data.agent)) return
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
      if (!sessionID) return
      enqueueRecentBrain(async () => {
        const info = await sessionInfo(sessionID)
        if (!isBrainAgent(info?.agent)) return
        const ref = modelRefFromSession(info?.model)
        if (ref) await persistRecentBrainSelection(ref)
      })
    }
  }
  const pollRecentBrainSelection = async () => {
    if (recentPollInFlight) return
    recentPollInFlight = true
    try {
      const stored = parseStoredRecentBrainModel(await context.storage.get(RECENT_BRAIN_MODEL_KEY))
      if (recentBrainDisposed) return
      if (!sameRecentBrainModel(recentBrainModel, stored)) {
        await applyRecentBrainSelection(stored)
      }
    } catch (error) {
      warn("could not refresh recent Brain model", error)
    } finally {
      recentPollInFlight = false
    }
  }
  const scheduleRecheck = (bodySessionID: string) => {
    if (recheckTimers.has(bodySessionID)) return
    const timer = setTimeout(() => {
      recheckTimers.delete(bodySessionID)
      void remindIfBrainIdle(bodySessionID)
    }, 250)
    timer.unref?.()
    recheckTimers.set(bodySessionID, timer)
  }
  const remindIfBrainIdle = async (bodySessionID: string) => {
    const binding = store.getByBody(bodySessionID)
    if (!binding) return
    // The reply tool records delivery synchronously (its own prompt admission), so this
    // flag is the deterministic signal; Brain busy only gates when to look again.
    if (replySentBodies.delete(bodySessionID)) return
    const brainBusy = await sessionIsBusy(binding.brainSessionID)
    if (brainBusy) {
      remindedBodies.delete(bodySessionID)
      scheduleRecheck(bodySessionID)
      return
    }
    if (remindedBodies.has(bodySessionID)) return
    remindedBodies.add(bodySessionID)
    // The controller holds this Body's lock while invoking us, and prompt admission
    // re-enters through the prompt hook's onPrompt on the same lock. Defer the send
    // until the idle handling has released it, or admission deadlocks against itself.
    const timer = setTimeout(() => {
      void context.session
        .prompt({ sessionID: bodySessionID as never, text: BODY_SYNC_REMINDER, delivery: "queue" })
        .catch((error) => warn("could not remind the Body session", error))
    }, 0)
    timer.unref?.()
  }
  let watchdog: CmuxNotifyController | undefined
  const cleanups: Disposable[] = []
  const unregisterSendMessageSender = registerSendMessageSenderResolver(async (sessionID) => {
    // Ordinary sessions are excluded synchronously without reading any session state.
    const binding = store.getByBody(sessionID)
    if (!binding || binding.bodySessionID !== sessionID || !sameDirectory(binding.directory, locationDirectory)) return undefined
    try {
      const view = await service.sessionView(sessionID)
      const current = store.getByBody(sessionID)
      if (
        view.role === "body" &&
        view.brainSessionID &&
        view.brainSessionID === binding.brainSessionID &&
        current?.bodySessionID === sessionID &&
        current.brainSessionID === view.brainSessionID &&
        sameDirectory(current.directory, locationDirectory)
      ) {
        return { status: "resolved", senderSessionID: view.brainSessionID } as const
      }
    } catch {}
    return { status: "blocked" } as const
  })
  cleanups.push({
    dispose: async () => {
      unregisterSendMessageSender()
    },
  })
  cleanups.push({
    dispose: async () => {
      recentBrainDisposed = true
      if (recentPollTimer !== undefined) {
        clearInterval(recentPollTimer)
        recentPollTimer = undefined
      }
      if (modelReloadTimer !== undefined) {
        clearTimeout(modelReloadTimer)
        modelReloadTimer = undefined
      }
    },
  })

  try {
    if (typeof context.model?.transform === "function") {
      const modelRegistration = await context.model.transform((editor) => {
        // Keep the live editor: the config plugin sets the configured default in a later
        // transform of the same replay, so read it at use time instead of registration time.
        capturedModelEditor.editor = editor
        scheduleBrainAgentReload()
      })
      cleanups.push(modelRegistration)
    }

    if (typeof context.rpc?.register === "function") {
      const rpcRegistration = await context.rpc.register(BrainBodyRpc, {
        getSessionView: async (raw, request) => {
          const sessionID = (raw as { sessionID?: unknown })?.sessionID
          if (typeof sessionID !== "string" || !sessionID) return request.error("invalid", "Invalid session ID", {})
          try {
            return await service.sessionView(sessionID)
          } catch (error) {
            return request.error("invalid", describeError(error, "Could not read the Brain Body view"), {})
          }
        },
        getBodyModelState: async (raw, request) => {
          const sessionID = (raw as { sessionID?: unknown })?.sessionID
          if (typeof sessionID !== "string" || !sessionID) return request.error("invalid", "Invalid session ID", {})
          try {
            return await service.modelState(sessionID)
          } catch (error) {
            return request.error("invalid", describeError(error, "Could not read the Body model state"), {})
          }
        },
        setBodyModel: async (raw, request) => {
          const input = raw as { sessionID?: unknown; providerID?: unknown; modelID?: unknown; variant?: unknown }
          if (
            typeof input?.sessionID !== "string" || !input.sessionID ||
            typeof input.providerID !== "string" || !input.providerID ||
            typeof input.modelID !== "string" || !input.modelID ||
            (input.variant !== undefined && typeof input.variant !== "string")
          ) return request.error("invalid", "Invalid Body model selection", {})
          const choice: ModelRef = {
            providerID: input.providerID,
            modelID: input.modelID,
            ...(typeof input.variant === "string" && input.variant ? { variant: input.variant } : {}),
          }
          try {
            await service.setBodyModel(input.sessionID, choice)
            return { choice }
          } catch (error) {
            return request.error("invalid", describeError(error, "Could not set the Body model"), {})
          }
        },
      })
      cleanups.push(rpcRegistration)
    }

    const agentRegistration = await context.agent.transform((editor) => {
      const exists = editor.get(BRAIN_AGENT_ID) !== undefined
      const others = typeof editor.list === "function"
        ? editor.list().filter((agent) => String(agent.id) !== BRAIN_AGENT_ID)
        : []
      editor.update(BRAIN_AGENT_ID, (agent) => {
        if (!exists) {
          agent.description = BRAIN_AGENT_DESCRIPTION
          agent.mode = "primary"
        }
        if (!agent.color) agent.color = BRAIN_AGENT_COLOR
        // Remembered Brain selection is only a default; explicit agent configuration wins.
        if (!agent.model) {
          const remembered = resolveRecentBrainModel(recentBrainModel, capturedModelEditor.editor)
          if (remembered) agent.model = brainAgentModel(remembered) as never
        }
        const brainPermissions = [
          ...BRAIN_AGENT_PERMISSIONS,
          // The delegated built-in reader checks the "read" action; allow only this location's shared root.
          ...sharedReadPatterns.map((resource): PermissionRuleLike => ({ action: "read", resource, effect: "allow" })),
        ]
        agent.permissions = withRules(agent.permissions, ["*", ASK_BODY_TOOL, READ_SHARED_TOOL, "read"], brainPermissions)
      })
      for (const other of others) {
        editor.update(String(other.id), (agent) => {
          agent.permissions = withRules(
            agent.permissions,
            [ASK_BODY_TOOL, READ_SHARED_TOOL, REPLY_TO_BRAIN_TOOL],
            NON_BRAIN_TOOL_DENY_PERMISSIONS,
          )
        })
      }
    })
    cleanups.push(agentRegistration)
    agentTransformReady = true

    const toolRegistration = await context.tool.transform((editor) => {
      registerTools(editor)
    })
    cleanups.push(toolRegistration)

    const contextHook = await context.session.hook("context", async (input) => {
      const tools = input.tools as Record<string, unknown>
      const sessionID = String((input as { sessionID?: unknown }).sessionID ?? "")
      if (isBrain(input.agent)) {
        for (const name of Object.keys(tools)) {
          if (name !== ASK_BODY_TOOL && name !== READ_SHARED_TOOL) delete tools[name]
        }
        input.system.splice(0, input.system.length, { type: "text", text: BRAIN_SYSTEM_PROMPT })
        return
      }
      if (sessionID && store.getByBody(sessionID)) {
        hideTools(tools, [ASK_BODY_TOOL, READ_SHARED_TOOL, "question", ...BODY_DISABLED_CROSS_SESSION_TOOL_IDS])
        return
      }
      hideTools(tools, BRAIN_BODY_TOOL_IDS)
    })
    cleanups.push(contextHook)

    try {
      const controller = new CmuxNotifyController({
        recheckMs: 5000,
        waitForBackground: true,
        waitKinds: ["shell", "subagent", "image", "video", "codemode"],
        waitDescendants: true,
        notifyOnSuccess: true,
        notifyOnFailure: true,
        notifyOnInterrupt: true,
        notifyOnQuestion: false,
        interruptReasons: ["user", "superseded", "inactivity"],
        now: () => Date.now(),
        isBusy: (sessionID) => sessionIsBusy(sessionID),
        parentOf: async (sessionID) => {
          const info = await sessionInfo(sessionID)
          return typeof info?.parentID === "string" ? info.parentID : null
        },
        shouldNotify: async (sessionID) => {
          const binding = store.getByBody(sessionID)
          return binding !== undefined && sameDirectory(binding.directory, context.location.directory)
        },
        notifySuccess: (sessionID) => remindIfBrainIdle(sessionID),
        notifyFailure: (sessionID) => remindIfBrainIdle(sessionID),
        notifyInterrupt: (sessionID) => remindIfBrainIdle(sessionID),
        notifyQuestion: async () => {},
        onError: (error, sessionID) => warn("end-of-turn watchdog failed for " + sessionID, error),
      })
      const idleHook = await context.session.hook("experimental.idle", async (event) => {
        try {
          await controller.onIdle(event.sessionID, event.background.map(toBackgroundWork))
        } catch (error) {
          warn("idle handling failed", error)
        }
      }).catch((error) => {
        controller.dispose()
        throw error
      })
      const promptHook = await context.session.hook("prompt", async (event) => {
        await controller.onPrompt(event.sessionID)
      }).catch(async (error) => {
        controller.dispose()
        await idleHook?.dispose().catch(() => undefined)
        throw error
      })
      if (!idleHook || !promptHook) {
        controller.dispose()
        await idleHook?.dispose().catch(() => undefined)
        await promptHook?.dispose().catch(() => undefined)
        throw new Error("session hooks are unavailable")
      }
      watchdog = controller
      cleanups.push(idleHook, promptHook, {
        dispose: async () => {
          for (const timer of recheckTimers.values()) clearTimeout(timer)
          recheckTimers.clear()
          watchdog?.dispose()
        },
      })
      for (const binding of store.listBindings()) {
        if (await sessionIsBusy(binding.bodySessionID)) void controller.seed(binding.bodySessionID)
      }
    } catch (error) {
      warn("end-of-turn watchdog disabled", error)
    }

    // Migrate only this location's legacy auto-ID titles and exact legacy Body permissions.
    for (const binding of store.listBindings()) {
      if (!sameDirectory(binding.directory, locationDirectory)) continue
      void service.migrateLegacyBodyTitle(binding.brainSessionID).catch((error) => warn("could not migrate Body title", error))
      void service.migrateLegacyBodyPermissions(binding.bodySessionID).catch((error) => warn("could not migrate Body permissions", error))
    }

    recentPollTimer = setInterval(() => {
      void pollRecentBrainSelection()
    }, RECENT_BRAIN_POLL_INTERVAL_MS)
    recentPollTimer.unref?.()

    const abort = new AbortController()
    if (typeof context.event?.subscribe === "function") {
      void watchSessionEvents(context, service, () => watchdog, abort.signal, (sessionID) => {
        remindedBodies.delete(sessionID)
        replySentBodies.delete(sessionID)
        const timer = recheckTimers.get(sessionID)
        if (timer !== undefined) {
          clearTimeout(timer)
          recheckTimers.delete(sessionID)
        }
      }, observeBrainSelection)
    }

    return async () => {
      abort.abort()
      for (const item of [...cleanups].reverse()) await item.dispose().catch(() => undefined)
    }
  } catch (error) {
    for (const item of [...cleanups].reverse()) await item.dispose().catch(() => undefined)
    throw error
  }

  function registerTools(editor: ToolEditor): void {
    editor.add({
      name: ASK_BODY_TOOL,
      options: { codemode: false },
      description: ASK_BODY_DESCRIPTION,
      input: {
        type: "object",
        properties: {
          message: { type: "string", description: ASK_BODY_MESSAGE_DESCRIPTION, minLength: 1 },
        },
        required: ["message"],
        additionalProperties: false,
      },
      execute: async (rawInput, tool) => {
        if (!isBrain(tool.agent)) {
          return { content: formatAskFailure(ASK_BODY_WRONG_AGENT), metadata: { sent: false } }
        }
        const message = typeof (rawInput as { message?: unknown })?.message === "string"
          ? (rawInput as { message: string }).message
          : ""
        if (!message) {
          return { content: formatAskFailure(ASK_BODY_EMPTY_MESSAGE), metadata: { sent: false } }
        }
        let binding
        try {
          binding = await service.ensureBody(tool.sessionID)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (message.includes(ASK_BODY_NO_DEFAULT_MODEL)) {
            return { content: formatAskFailure(ASK_BODY_NO_DEFAULT_MODEL), metadata: { sent: false } }
          }
          warn("could not create the Body session", error)
          return { content: formatAskFailure(ASK_BODY_UNAVAILABLE), metadata: { sent: false } }
        }
        try {
          await context.session.prompt({
            sessionID: binding.bodySessionID as never,
            text: brainTaskText(binding, message),
            delivery: "steer",
          })
        } catch (error) {
          warn("could not deliver to the Body session", error)
          return { content: formatAskFailure(ASK_BODY_UNAVAILABLE), metadata: { sent: false } }
        }
        return { content: ASK_BODY_DELIVERED, metadata: { sent: true } }
      },
    })

    editor.add({
      name: READ_SHARED_TOOL,
      options: { codemode: false },
      description: READ_SHARED_DESCRIPTION,
      input: {
        type: "object",
        properties: {
          path: { type: "string", description: READ_SHARED_PATH_DESCRIPTION },
        },
        required: ["path"],
        additionalProperties: false,
      },
      execute: async (rawInput, tool) => {
        const requested = typeof (rawInput as { path?: unknown })?.path === "string"
          ? (rawInput as { path: string }).path
          : ""
        if (!isBrain(tool.agent)) {
          const known =
            store.getByBrain(tool.sessionID)?.sharedDirectory ?? store.getByBody(tool.sessionID)?.sharedDirectory
          const fallbackDirectory = known ?? sharedDirectoryPath(context.location.directory, "")
          return { content: formatAccessDenied(fallbackDirectory), metadata: { read: false } }
        }
        const binding = store.getByBrain(tool.sessionID)
        if (!binding) {
          return { content: formatFileNotFound(requested), metadata: { read: false } }
        }
        const resolved = await resolveReadableSharedFile(binding.sharedDirectory, requested)
        if (!resolved.ok) {
          const content = resolved.error === "access"
            ? formatAccessDenied(binding.sharedDirectory)
            : resolved.error === "not-file"
              ? formatNotAFile(requested)
              : formatFileNotFound(requested)
          return { content, metadata: { read: false } }
        }
        const reader = await findBuiltinReader(context)
        if (reader) {
          const result = await (reader as { execute: (input: unknown, tool: unknown) => Promise<ToolResult> }).execute({ path: resolved.path }, tool)
          // The built-in reader may return its own structured `output`; this tool has no output schema.
          return {
            ...(result.content === undefined ? {} : { content: result.content }),
            ...(result.metadata === undefined ? {} : { metadata: result.metadata }),
          }
        }
        const text = await readFile(resolved.path, "utf8")
        return { content: text, metadata: { read: true } }
      },
    })

    editor.add({
      name: REPLY_TO_BRAIN_TOOL,
      options: { codemode: false },
      description: REPLY_TO_BRAIN_DESCRIPTION,
      input: {
        type: "object",
        properties: {
          message: { type: "string", description: REPLY_TO_BRAIN_MESSAGE_DESCRIPTION, minLength: 1 },
        },
        required: ["message"],
        additionalProperties: false,
      },
      execute: async (rawInput, tool) => {
        const binding = store.getByBody(tool.sessionID)
        if (!binding) return { content: REPLY_TO_BRAIN_UNBOUND, metadata: { sent: false } }
        const message = typeof (rawInput as { message?: unknown })?.message === "string"
          ? (rawInput as { message: string }).message
          : ""
        if (!message) return { content: REPLY_TO_BRAIN_UNBOUND, metadata: { sent: false } }
        try {
          await context.session.prompt({
            sessionID: binding.brainSessionID as never,
            text: bodyReportText(message),
            delivery: "steer",
          })
        } catch (error) {
          warn("could not deliver to the Brain session", error)
          return { content: REPLY_TO_BRAIN_UNBOUND, metadata: { sent: false } }
        }
        replySentBodies.add(tool.sessionID)
        remindedBodies.delete(tool.sessionID)
        return { content: REPLY_TO_BRAIN_DELIVERED, metadata: { sent: true } }
      },
    })
  }
}

async function findBuiltinReader(context: BrainBodyPluginContext): Promise<unknown> {
  const list = (context.tool as unknown as { list?: () => Promise<readonly { id?: string; name?: string }[]> }).list
  if (typeof list !== "function") return undefined
  try {
    const tools = await list.call(context.tool)
    return tools.find((tool) => tool.id === "read" || tool.name === "read")
  } catch {
    return undefined
  }
}

function toBackgroundWork(work: any): BackgroundWork {
  return {
    kind: work.kind,
    sessionID: work.sessionID,
    ...(work.jobID === undefined ? {} : { jobID: work.jobID }),
    ...(work.shellID === undefined ? {} : { shellID: work.shellID }),
    ...(work.childSessionID === undefined ? {} : { childSessionID: work.childSessionID }),
  }
}

function toBackgroundJob(info: unknown): BackgroundJob | undefined {
  if (typeof info !== "object" || info === null) return undefined
  const record = info as Record<string, unknown>
  if (typeof record.id !== "string" || !record.id) return undefined
  if (typeof record.sessionID !== "string" || !record.sessionID) return undefined
  if (typeof record.kind !== "string" || !record.kind) return undefined
  if (typeof record.status !== "string" || !record.status) return undefined
  return {
    id: record.id,
    sessionID: record.sessionID,
    kind: record.kind,
    status: record.status,
    ...(typeof record.childSessionID === "string" ? { childSessionID: record.childSessionID } : {}),
  }
}

async function watchSessionEvents(
  context: BrainBodyPluginContext,
  service: BrainBodyService,
  getController: () => CmuxNotifyController | undefined,
  signal: AbortSignal,
  forgetSessionState: (sessionID: string) => void,
  observeBrainSelection?: (type: string, data: Record<string, unknown>) => void,
): Promise<void> {
  while (!signal.aborted) {
    try {
      for await (const event of context.event!.subscribe({
        signal,
        types: [
          "session.created",
          "session.model.selected",
          "session.agent.selected",
          "session.deleted",
          "session.renamed",
          "session.moved",
          "session.execution.started",
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.inbox.enqueued",
          "session.inbox.delivered",
          "session.inbox.cancelled",
          "experimental.job.updated",
        ],
      })) {
        if (signal.aborted) break
        const typed = event as { type?: string; data?: Record<string, any> }
        const data = typed.data ?? {}
        const controller = getController()
        if (typed.type === "experimental.job.updated") {
          const job = toBackgroundJob(data.info)
          if (job) void controller?.onJob(job).catch((error) => warn("job handling failed", error))
          continue
        }
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
        if (!sessionID) continue
        if (typed.type === "session.deleted") {
          forgetSessionState(sessionID)
          await service.cleanupDeletedSession(sessionID).catch(() => undefined)
          void controller?.onSessionDeleted(sessionID)
          continue
        }
        if (typed.type === "session.renamed") {
          // Per-Brain title updates are serialized in the service; never block unrelated session events.
          void service.syncBodyTitle(sessionID, data.title).catch((error) => warn("could not sync Body title", error))
          continue
        }
        if (typed.type === "session.created" || typed.type === "session.model.selected" || typed.type === "session.agent.selected") {
          observeBrainSelection?.(typed.type, data)
          continue
        }
        if (!controller) continue
        if (typed.type === "session.moved") {
          const directory = typeof data.location?.directory === "string" ? data.location.directory : undefined
          const workspaceID = typeof data.location?.workspaceID === "string" ? data.location.workspaceID : undefined
          const movedAway =
            directory !== context.location.directory ||
            (workspaceID !== undefined && context.location.workspaceID !== undefined && workspaceID !== context.location.workspaceID)
          if (movedAway) void controller.onSessionMoved(sessionID)
          continue
        }
        if (typed.type === "session.execution.started") {
          void controller.onExecutionStarted(sessionID)
          continue
        }
        if (typed.type === "session.execution.succeeded") {
          void controller.onExecutionSucceeded(sessionID).catch((error) => warn("execution success handling failed", error))
          continue
        }
        if (typed.type === "session.inbox.enqueued") {
          const inboxID = typeof data.inboxID === "string" ? data.inboxID : undefined
          const item = typeof data.item === "object" && data.item !== null ? data.item as Record<string, unknown> : undefined
          if (inboxID !== undefined) {
            void controller
              .onInboxEnqueued(sessionID, inboxID, {
                ...(typeof item?.type === "string" ? { type: item.type } : {}),
                ...(typeof item?.delivery === "string" ? { delivery: item.delivery } : {}),
              })
              .catch((error) => warn("inbox enqueue handling failed", error))
          }
          continue
        }
        if (typed.type === "session.inbox.delivered" || typed.type === "session.inbox.cancelled") {
          const inboxID = typeof data.inboxID === "string" ? data.inboxID : undefined
          if (inboxID !== undefined) {
            void controller.onInboxRemoved(sessionID, inboxID).catch((error) => warn("inbox removal handling failed", error))
          }
          continue
        }
        if (typed.type === "session.execution.failed") {
          const error = typeof data.error === "object" && data.error !== null ? data.error : undefined
          void controller.onExecutionFailed(sessionID, error)
          continue
        }
        if (typed.type === "session.execution.interrupted") {
          const reason = typeof data.reason === "string" ? data.reason : "shutdown"
          void controller.onExecutionInterrupted(sessionID, reason)
        }
      }
      if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, 500))
    } catch {
      if (signal.aborted) break
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }
}

function describeError(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

function warn(message: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error)
  console.warn(`[brain-body] ${message}: ${detail}`)
}
