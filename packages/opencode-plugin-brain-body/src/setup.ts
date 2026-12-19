import type { Context } from "@opencode/plugin/promise/plugin"
import type { Result as ToolResult } from "@opencode/plugin/promise/tool"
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
  ASK_BODY_UNAVAILABLE,
  ASK_BODY_WRONG_AGENT,
  BRAIN_AGENT_DESCRIPTION,
  BRAIN_AGENT_ID,
  BRAIN_AGENT_PERMISSIONS,
  BRAIN_BODY_TOOL_IDS,
  BRAIN_SYSTEM_PROMPT,
  NON_BRAIN_TOOL_DENY_PERMISSIONS,
  CROSS_SESSION_TOOL_IDS,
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
  const capturedModelEditor: { editor?: { default?: { get?: () => { providerID: string; modelID: string } | undefined } } } = {}
  const service = new BrainBodyService(context, store, () => {
    const current = capturedModelEditor.editor?.default?.get?.()
    return current ? { providerID: current.providerID, modelID: current.modelID } : undefined
  })
  const cleanups: Disposable[] = []

  try {
    if (typeof context.model?.transform === "function") {
      const modelRegistration = await context.model.transform((editor) => {
        // Keep the live editor: the config plugin sets the configured default in a later
        // transform of the same replay, so read it at use time instead of registration time.
        capturedModelEditor.editor = editor
      })
      cleanups.push(modelRegistration)
    }

    if (typeof context.rpc?.register === "function") {
      const rpcRegistration = await context.rpc.register(BrainBodyRpc, {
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
          const input = raw as { sessionID?: unknown; providerID?: unknown; modelID?: unknown }
          if (
            typeof input?.sessionID !== "string" || !input.sessionID ||
            typeof input.providerID !== "string" || !input.providerID ||
            typeof input.modelID !== "string" || !input.modelID
          ) return request.error("invalid", "Invalid Body model selection", {})
          const choice: ModelRef = { providerID: input.providerID, modelID: input.modelID }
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
        hideTools(tools, [ASK_BODY_TOOL, READ_SHARED_TOOL, ...CROSS_SESSION_TOOL_IDS])
        return
      }
      hideTools(tools, BRAIN_BODY_TOOL_IDS)
    })
    cleanups.push(contextHook)

    const abort = new AbortController()
    if (typeof context.event?.subscribe === "function") {
      void watchDeletedSessions(context, service, abort.signal)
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

async function watchDeletedSessions(context: BrainBodyPluginContext, service: BrainBodyService, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      for await (const event of context.event!.subscribe({
        signal,
        types: ["session.deleted"],
      })) {
        if (signal.aborted) break
        const sessionID = (event as { data?: { sessionID?: string } }).data?.sessionID
        if (typeof sessionID !== "string" || !sessionID) continue
        await service.cleanupDeletedSession(sessionID).catch(() => undefined)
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
