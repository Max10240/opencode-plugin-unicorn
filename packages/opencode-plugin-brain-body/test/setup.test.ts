import { expect, test } from "bun:test"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  ASK_BODY_TOOL as ASK_TOOL_NAME,
  ASK_BODY_DELIVERED,
  ASK_BODY_DESCRIPTION,
  ASK_BODY_TOOL,
  BODY_SYNC_REMINDER,
  BRAIN_AGENT_COLOR,
  BRAIN_AGENT_DESCRIPTION,
  BRAIN_SYSTEM_PROMPT,
  READ_SHARED_TOOL,
  REPLY_TO_BRAIN_DELIVERED,
  REPLY_TO_BRAIN_TOOL,
  REPLY_TO_BRAIN_UNBOUND,
  formatAccessDenied,
  formatAskFailure,
  formatBrainTask,
  formatFileNotFound,
  formatNotAFile,
} from "../src/protocol.js"
import { setupBrainBody } from "../src/setup.js"

async function harness(
  configuredDefault: { providerID: string; modelID: string } | false = { providerID: "prov", modelID: "global-model" },
  initialAgents: Record<string, any> = {},
) {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "brain-body-setup-"))
  const agents = new Map<string, any>([["build", {
    id: "build",
    name: "build",
    mode: "primary",
    hidden: false,
    permissions: [{ action: "*", resource: "*", effect: "allow" }],
  }], ...Object.entries(initialAgents)])
  const tools = new Map<string, any>()
  const hooks = new Map<string, (input: any) => Promise<void>>()
  const prompts: any[] = []
  const storageEntries = new Map<string, unknown>()
  const readerCalls: any[] = []
  const createInputs: any[] = []
  const switchCalls: any[] = []
  const updateCalls: any[] = []
  const sessionTitles = new Map<string, string | undefined>()
  const events: any[] = []
  const eventWaiters = new Set<() => void>()
  const pushEvent = (event: any) => {
    events.push(event)
    for (const wake of eventWaiters) wake()
    eventWaiters.clear()
  }
  let rpcHandlers: any
  let brainBusy = false
  let creates = 0
  const storage = {
    get: async (key: string) => storageEntries.get(key),
    set: async (key: string, value: unknown) => { storageEntries.set(key, value) },
    remove: async (key: string) => { storageEntries.delete(key) },
    scan: async ({ prefix }: { prefix: string }) => ({
      entries: [...storageEntries.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
    }),
  }
  const session = {
    hook: async (name: string, callback: (input: any) => Promise<void>) => {
      hooks.set(name, callback)
      return { dispose: async () => { hooks.delete(name) } }
    },
    get: async ({ sessionID }: { sessionID: string }) => ({
      id: sessionID,
      title: sessionTitles.get(sessionID),
      location: { directory: workspace },
      time: sessionID === "ses_brain" && brainBusy ? { busy: 200, idle: 100 } : { busy: 100, idle: 200 },
    }),
    create: async (input: any) => {
      creates += 1
      const id = "ses_body_" + creates
      createInputs.push(input)
      sessionTitles.set(id, input.title)
      return { id }
    },
    update: async (input: any) => {
      updateCalls.push(input)
      sessionTitles.set(input.sessionID, input.title)
      pushEvent({ type: "session.renamed", data: { sessionID: input.sessionID, title: input.title } })
    },
    switchModel: async (input: any) => { switchCalls.push(input) },
    prompt: async (input: any) => { prompts.push(input) },
    remove: async () => {},
  }
  const context = {
    agent: {
      transform: async (callback: (editor: any) => void) => {
        callback({
          get: (id: string) => agents.get(id),
          list: () => [...agents.values()],
          update: (id: string, update: (agent: any) => void) => {
            const agent = agents.get(id) ?? { id, permissions: [] }
            update(agent)
            agents.set(id, agent)
          },
        })
        return { dispose: async () => {} }
      },
    },
    tool: {
      transform: async (callback: (editor: any) => void) => {
        callback({
          add: (tool: any) => tools.set(tool.name, tool),
          remove: () => {},
          get: (id: string) => tools.get(id),
          list: () => [...tools.values()],
          namespace: () => {},
        })
        return { dispose: async () => {} }
      },
      list: async () => [{
        id: "read",
        name: "read",
        execute: async (input: any) => {
          readerCalls.push(input)
          return { content: "READ:" + input.path, metadata: {} }
        },
      }],
    },
    session,
    storage,
    location: { directory: workspace },
    model: {
      transform: async (callback: (editor: any) => void) => {
        callback({ default: { get: () => (configuredDefault === false ? undefined : { providerID: configuredDefault.providerID, modelID: configuredDefault.modelID }) } })
        return { dispose: async () => {} }
      },
      list: async () => ({
        data: [
          { providerID: "prov", id: "global-model", variants: [{ id: "high" }] },
          { providerID: "choice-prov", id: "choice-model", variants: [] },
          { providerID: "next-prov", id: "next-model", variants: [{ id: "high" }] },
        ],
      }),
    },
    rpc: {
      register: async (_definition: any, handlers: any) => {
        rpcHandlers = handlers
        return { dispose: async () => {} }
      },
    },
    event: {
      subscribe: async function* (options: { signal?: AbortSignal } = {}) {
        while (!options.signal?.aborted) {
          const next = events.shift()
          if (next !== undefined) {
            yield next
            continue
          }
          await new Promise<void>((resolve) => {
            eventWaiters.add(resolve)
            options.signal?.addEventListener("abort", () => resolve(), { once: true })
          })
        }
      },
    },
  } as any
  const cleanup = await setupBrainBody(context)
  const hook = hooks.get("context")!
  return {
    workspace,
    agents,
    tools,
    hooks,
    prompts,
    storageEntries,
    readerCalls,
    createInputs,
    switchCalls,
    updateCalls,
    sessionTitles,
    context,
    cleanup,
    hook,
    getCreates: () => creates,
    getRpcHandlers: () => rpcHandlers,
    setBrainBusy: (value: boolean) => { brainBusy = value },
    emitEvent: async (event: any) => {
      pushEvent(event)
      await new Promise<void>((resolve) => setImmediate(resolve))
    },
    flush: async () => {
      for (let i = 0; i < 8; i += 1) await new Promise<void>((resolve) => setImmediate(resolve))
    },
    setTitle: (sessionID: string, title: string | undefined) => { sessionTitles.set(sessionID, title) },
    getTitle: (sessionID: string) => sessionTitles.get(sessionID),
    waitFor: async (check: () => boolean, label: string) => {
      for (let i = 0; i < 1000; i += 1) {
        if (check()) return
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      throw new Error("Timed out waiting for " + label)
    },
  }
}

test("registers the brain agent and filters tools and system prompt by session role", async () => {
  const h = await harness()
  try {
    expect(h.agents.get("brain")).toMatchObject({ description: BRAIN_AGENT_DESCRIPTION, mode: "primary", color: BRAIN_AGENT_COLOR })
    expect(BRAIN_AGENT_COLOR).toBe("#8B5CF6")
    const brainPermissions = h.agents.get("brain")?.permissions ?? []
    expect(brainPermissions.slice(0, 3)).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: ASK_TOOL_NAME, resource: "*", effect: "allow" },
      { action: READ_SHARED_TOOL, resource: "*", effect: "allow" },
    ])
    expect(brainPermissions.slice(3).every((rule: any) => rule.action === "read" && rule.effect === "allow" && rule.resource.includes(".opencode-plugin-brain/*"))).toBe(true)
    expect(brainPermissions.some((rule: any) => rule.action === "read" && rule.resource === ".opencode-plugin-brain/*")).toBe(true)
    expect(h.agents.get("build")?.permissions.slice(-3)).toEqual([
      { action: ASK_TOOL_NAME, resource: "*", effect: "deny" },
      { action: READ_SHARED_TOOL, resource: "*", effect: "deny" },
      { action: REPLY_TO_BRAIN_TOOL, resource: "*", effect: "deny" },
    ]) 

    const brainInput = {
      agent: "brain",
      sessionID: "ses_brain",
      system: [{ type: "text", text: "default prompt" }],
      tools: {
        [ASK_BODY_TOOL]: {},
        [READ_SHARED_TOOL]: {},
        [REPLY_TO_BRAIN_TOOL]: {},
        send_message_across_sessions: {},
        list_online_sessions: {},
        read: {},
        bash: {},
      },
    }
    await h.hook(brainInput)
    expect(brainInput.system).toEqual([{ type: "text", text: BRAIN_SYSTEM_PROMPT }])
    expect(Object.keys(brainInput.tools).sort()).toEqual([ASK_BODY_TOOL, READ_SHARED_TOOL].sort())

    const normalInput = {
      agent: "build",
      sessionID: "ses_normal",
      system: [{ type: "text", text: "default prompt" }],
      tools: {
        [ASK_BODY_TOOL]: {},
        [READ_SHARED_TOOL]: {},
        [REPLY_TO_BRAIN_TOOL]: {},
        send_message_across_sessions: {},
        list_online_sessions: {},
        read: {},
      },
    }
    await h.hook(normalInput)
    expect(normalInput.system).toEqual([{ type: "text", text: "default prompt" }])
    expect(Object.keys(normalInput.tools).sort()).toEqual(["list_online_sessions", "read", "send_message_across_sessions"])

    expect(h.tools.get(ASK_BODY_TOOL)?.description).toBe(ASK_BODY_DESCRIPTION)
  } finally {
    await h.cleanup()
    await rm(h.workspace, { recursive: true, force: true })
  }
})

test("ask lazily creates one Body, delivers the exact template without IDs, and Body filters generic messaging", async () => {
  const h = await harness()
  try {
    const ask = h.tools.get(ASK_BODY_TOOL)
    const first = await ask.execute({ message: "TASK_ONE" }, { sessionID: "ses_brain", agent: "brain", progress: async () => {} })
    expect(first.content).toBe(ASK_BODY_DELIVERED)
    expect(first.metadata).toEqual({ sent: true })
    expect(h.getCreates()).toBe(1)
    const binding = (h.storageEntries.get("brain-body/binding/brain/ses_brain") as any)
    expect(binding.bodySessionID).toBe("ses_body_1")
    expect(binding.sharedDirectory).toContain(path.join(h.workspace, ".opencode-plugin-brain"))
    expect(binding.sharedDirectory).not.toContain("ses_brain")
    expect(h.prompts).toEqual([{
      sessionID: "ses_body_1",
      text: formatBrainTask("TASK_ONE", binding.sharedDirectory),
      delivery: "steer",
    }])
    expect(h.prompts[0].text).not.toContain("ses_brain")
    expect(h.prompts[0].text).not.toContain("ses_body_1")

    const second = await ask.execute({ message: "TASK_TWO" }, { sessionID: "ses_brain", agent: "brain", progress: async () => {} })
    expect(second.content).toBe(ASK_BODY_DELIVERED)
    expect(h.getCreates()).toBe(1)
    expect(h.prompts).toHaveLength(2)
    expect(h.prompts[1].sessionID).toBe("ses_body_1")
    expect(h.prompts[1].text).toBe(formatBrainTask("TASK_TWO", binding.sharedDirectory))

    const wrong = await ask.execute({ message: "NOPE" }, { sessionID: "ses_normal", agent: "build", progress: async () => {} })
    expect(wrong.content).toBe(formatAskFailure("this tool is only available to the Brain agent."))

    const bodyInput = {
      agent: "build",
      sessionID: "ses_body_1",
      system: [{ type: "text", text: "default prompt" }],
      tools: {
        [ASK_BODY_TOOL]: {},
        [READ_SHARED_TOOL]: {},
        [REPLY_TO_BRAIN_TOOL]: {},
        send_message_across_sessions: {},
        list_online_sessions: {},
        opencode_session_create: {},
        opencode_session_prompt: {},
        question: {},
        read: {},
        bash: {},
      },
    }
    await h.hook(bodyInput)
    expect(Object.keys(bodyInput.tools).sort()).toEqual(["bash", "read", REPLY_TO_BRAIN_TOOL].sort())
    expect(bodyInput.system).toEqual([{ type: "text", text: "default prompt" }])
  } finally {
    await h.cleanup()
    await rm(h.workspace, { recursive: true, force: true })
  }
})

test("reply_to_brain delivers only for a bound Body and read_shared_files_for_brain stays inside the shared dir", async () => {
  const h = await harness()
  try {
    const ask = h.tools.get(ASK_BODY_TOOL)
    const reply = h.tools.get(REPLY_TO_BRAIN_TOOL)
    const readTool = h.tools.get(READ_SHARED_TOOL)
    const unbound = await reply.execute({ message: "hello" }, { sessionID: "ses_other", agent: "build", progress: async () => {} })
    expect(unbound.content).toBe(REPLY_TO_BRAIN_UNBOUND)

    await ask.execute({ message: "TASK" }, { sessionID: "ses_brain", agent: "brain", progress: async () => {} })
    const binding = (h.storageEntries.get("brain-body/binding/brain/ses_brain") as any)
    const sent = await reply.execute({ message: "REPORT" }, { sessionID: "ses_body_1", agent: "build", progress: async () => {} })
    expect(sent.content).toBe(REPLY_TO_BRAIN_DELIVERED)
    expect(h.prompts.at(-1)).toEqual({
      sessionID: "ses_brain",
      text: "Message from your Body:\nREPORT",
      delivery: "steer",
    })
    expect(h.prompts.at(-1).text).not.toContain("ses_body_1")

    await writeFile(path.join(binding.sharedDirectory, "note.txt"), "SHARED_NOTE")
    const inside = await readTool.execute({ path: "note.txt" }, { sessionID: "ses_brain", agent: "brain", progress: async () => {} })
    expect(inside.content).toBe("READ:" + path.join(binding.sharedDirectory, "note.txt"))
    expect(h.readerCalls.at(-1).path).toBe(path.join(binding.sharedDirectory, "note.txt"))

    const outside = await readTool.execute({ path: "../outside.txt" }, { sessionID: "ses_brain", agent: "brain", progress: async () => {} })
    expect(outside.content).toBe(formatAccessDenied(binding.sharedDirectory))
    const missing = await readTool.execute({ path: "missing.txt" }, { sessionID: "ses_brain", agent: "brain", progress: async () => {} })
    expect(missing.content).toBe(formatFileNotFound("missing.txt"))
    const directory = await readTool.execute({ path: "." }, { sessionID: "ses_brain", agent: "brain", progress: async () => {} })
    expect(directory.content).toBe(formatNotAFile("."))
    const beforeAsk = await readTool.execute({ path: "note.txt" }, { sessionID: "ses_brain_unbound", agent: "brain", progress: async () => {} })
    expect(beforeAsk.content).toBe(formatFileNotFound("note.txt"))
  } finally {
    await h.cleanup()
    await rm(h.workspace, { recursive: true, force: true })
  }
})

test("ask creates the Body with the configured global default model", async () => {
  const h = await harness()
  try {
    const ask = h.tools.get(ASK_BODY_TOOL)
    const result = await ask.execute({ message: "TASK" }, { sessionID: "ses_brain", agent: "brain", progress: async () => {} })
    expect(result.content).toBe(ASK_BODY_DELIVERED)
    expect(h.createInputs).toHaveLength(1)
    expect(h.createInputs[0].title).toBe("Body For ses_brain")
    expect(h.createInputs[0].model).toEqual({ providerID: "prov", id: "global-model" })
  } finally {
    await h.cleanup()
    await rm(h.workspace, { recursive: true, force: true })
  }
})

test("ask blocks without a configured default and without a saved choice", async () => {
  const h = await harness(false)
  try {
    const ask = h.tools.get(ASK_BODY_TOOL)
    const result = await ask.execute({ message: "TASK" }, { sessionID: "ses_brain", agent: "brain", progress: async () => {} })
    expect(result.content).toBe(formatAskFailure("no default model is configured."))
    expect(result.metadata).toEqual({ sent: false })
    expect(h.getCreates()).toBe(0)
    expect(h.prompts).toHaveLength(0)
  } finally {
    await h.cleanup()
    await rm(h.workspace, { recursive: true, force: true })
  }
})

test("RPC model choice applies at creation and switches an existing Body", async () => {
  const h = await harness(false)
  try {
    const handlers = h.getRpcHandlers()
    expect(handlers).toBeDefined()
    const request = { error: (kind: string, message: string) => ({ error: kind + ":" + message }) }
    const before = await handlers.getBodyModelState({ sessionID: "ses_brain" }, request)
    expect(before).toEqual({ choice: null, lastChoice: null, bodyModel: null, defaultModel: null, staleRecoveredAt: null })
    const chosen = await handlers.setBodyModel({ sessionID: "ses_brain", providerID: "choice-prov", modelID: "choice-model" }, request)
    expect(chosen).toEqual({ choice: { providerID: "choice-prov", modelID: "choice-model" } })
    expect(h.switchCalls).toHaveLength(0)

    const ask = h.tools.get(ASK_BODY_TOOL)
    const sent = await ask.execute({ message: "TASK" }, { sessionID: "ses_brain", agent: "brain", progress: async () => {} })
    expect(sent.content).toBe(ASK_BODY_DELIVERED)
    expect(h.createInputs[0].model).toEqual({ providerID: "choice-prov", id: "choice-model" })

    await handlers.setBodyModel({ sessionID: "ses_brain", providerID: "next-prov", modelID: "next-model" }, request)
    expect(h.switchCalls).toEqual([{ sessionID: "ses_body_1", model: { providerID: "next-prov", id: "next-model" } }])
    const bogus = await handlers.setBodyModel({ sessionID: "ses_brain", providerID: "next-prov", modelID: "next-model", variant: "bogus" }, request)
    expect(JSON.stringify(bogus)).toContain("Unknown variant")
    const withVariant = await handlers.setBodyModel({ sessionID: "ses_brain", providerID: "next-prov", modelID: "next-model", variant: "high" }, request)
    expect(withVariant).toEqual({ choice: { providerID: "next-prov", modelID: "next-model", variant: "high" } })
    expect(h.switchCalls.at(-1)).toEqual({ sessionID: "ses_body_1", model: { providerID: "next-prov", id: "next-model", variant: "high" } })
    const afterVariant = await handlers.getBodyModelState({ sessionID: "ses_brain" }, request)
    expect(afterVariant.lastChoice).toEqual({ providerID: "next-prov", modelID: "next-model", variant: "high" })
    const brainView = await handlers.getSessionView({ sessionID: "ses_brain" }, request)
    expect(brainView).toMatchObject({ role: "brain", brainSessionID: "ses_brain", bodySessionID: "ses_body_1", hasBody: true })
    const bodyView = await handlers.getSessionView({ sessionID: "ses_body_1" }, request)
    expect(bodyView).toMatchObject({ role: "body", brainSessionID: "ses_brain", bodySessionID: "ses_body_1", hasBody: true })
    const plainView = await handlers.getSessionView({ sessionID: "ses_plain" }, request)
    expect(plainView).toMatchObject({ role: "none", hasBody: false })
    const invalidView = await handlers.getSessionView({}, request)
    expect(JSON.stringify(invalidView)).toContain("invalid")
    const invalid = await handlers.setBodyModel({ sessionID: "ses_brain" }, request)
    expect(JSON.stringify(invalid)).toContain("invalid")
  } finally {
    await h.cleanup()
    await rm(h.workspace, { recursive: true, force: true })
  }
})

test("Brain title changes rename only its bound Body and fall back to the Brain ID", async () => {
  const h = await harness()
  try {
    const ask = h.tools.get(ASK_BODY_TOOL)
    h.setTitle("ses_brain", "Initial Research")
    h.setTitle("ses_other_brain", "Other Brain")
    await ask.execute({ message: "TASK_ONE" }, { sessionID: "ses_brain", agent: "brain", progress: async () => {} })
    await ask.execute({ message: "TASK_TWO" }, { sessionID: "ses_other_brain", agent: "brain", progress: async () => {} })
    expect(h.createInputs.map((input: any) => input.title)).toEqual(["Body For Initial Research", "Body For Other Brain"])
    await h.flush()
    expect(h.updateCalls).toEqual([])

    // Existing non-default Body titles and titles from any source follow the Brain event.
    h.setTitle("ses_body_1", "Hand-written Body title")
    await h.emitEvent({ type: "session.renamed", data: { sessionID: "ses_brain", title: "  Manual Rename  " } })
    await h.waitFor(() => h.getTitle("ses_body_1") === "Body For Manual Rename", "manual Brain title to reach Body")
    expect(h.updateCalls).toEqual([{ sessionID: "ses_body_1", title: "Body For Manual Rename" }])
    expect(h.getTitle("ses_body_2")).toBe("Body For Other Brain")
    await h.flush()
    expect(h.updateCalls).toHaveLength(1)

    // Unbound sessions and Body events are ignored and cannot recurse or leak across Brains.
    await h.emitEvent({ type: "session.renamed", data: { sessionID: "ses_unbound", title: "Ignored" } })
    h.setTitle("ses_body_1", "Body renamed elsewhere")
    await h.emitEvent({ type: "session.renamed", data: { sessionID: "ses_body_1", title: "Body renamed elsewhere" } })
    await h.flush()
    expect(h.updateCalls).toHaveLength(1)
    expect(h.getTitle("ses_body_2")).toBe("Body For Other Brain")

    // Blank and placeholder titles keep the Brain ID as the stable fallback.
    await h.emitEvent({ type: "session.renamed", data: { sessionID: "ses_brain", title: "   " } })
    await h.waitFor(() => h.updateCalls.length === 2, "blank title fallback")
    expect(h.updateCalls.at(-1)).toEqual({ sessionID: "ses_body_1", title: "Body For ses_brain" })
    await h.emitEvent({ type: "session.renamed", data: { sessionID: "ses_other_brain", title: "New session - 2026-12-23T12:00:00.000Z" } })
    await h.waitFor(() => h.updateCalls.length === 3, "placeholder title fallback")
    expect(h.updateCalls.at(-1)).toEqual({ sessionID: "ses_body_2", title: "Body For ses_other_brain" })
    await h.flush()
    expect(h.updateCalls).toHaveLength(3)
  } finally {
    await h.cleanup()
    await rm(h.workspace, { recursive: true, force: true })
  }
})

test("a pending Body title update does not block unrelated session deletion events", async () => {
  const h = await harness()
  let release = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  try {
    const ask = h.tools.get(ASK_BODY_TOOL)
    await ask.execute({ message: "TASK_ONE" }, { sessionID: "ses_brain", agent: "brain", progress: async () => {} })
    await ask.execute({ message: "TASK_TWO" }, { sessionID: "ses_brain_2", agent: "brain", progress: async () => {} })
    expect(h.storageEntries.has("brain-body/binding/brain/ses_brain_2")).toBe(true)

    const session = (h.context as any).session
    const realUpdate = session.update.bind(session)
    let markStarted = () => {}
    const updateStarted = new Promise<void>((resolve) => { markStarted = resolve })
    session.update = async (input: any) => {
      if (input.sessionID === "ses_body_1") {
        markStarted()
        await gate
      }
      return realUpdate(input)
    }
    h.setTitle("ses_body_1", "Body For Original Title")
    await h.emitEvent({ type: "session.renamed", data: { sessionID: "ses_brain", title: "Slow Rename" } })
    await updateStarted

    // Deletion of another Brain must be processed while the first Brain's title update is pending.
    await h.emitEvent({ type: "session.deleted", data: { sessionID: "ses_brain_2" } })
    await h.waitFor(
      () => !h.storageEntries.has("brain-body/binding/brain/ses_brain_2") &&
        !h.storageEntries.has("brain-body/binding/body/ses_body_2"),
      "deletion processed while title update is pending",
    )
    expect(h.storageEntries.has("brain-body/binding/brain/ses_brain")).toBe(true)

    release()
    await h.flush()
    expect(h.getTitle("ses_body_1")).toBe("Body For Slow Rename")
  } finally {
    release()
    await h.cleanup()
    await rm(h.workspace, { recursive: true, force: true })
  }
})

async function flushPrompts(prompts: any[], count: number) {
  for (let attempt = 0; attempt < 200 && prompts.length < count; attempt += 1) await Bun.sleep(1)
}

async function executionSucceeded(h: Awaited<ReturnType<typeof harness>>, sessionID: string) {
  await h.emitEvent({ type: "session.execution.succeeded", data: { sessionID } })
}

async function yieldEventLoop() {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

test("idle Body without a reply gets one reminder; busy Brain gets none until it clears", async () => {
  const h = await harness()
  try {
    const ask = h.tools.get(ASK_BODY_TOOL)
    await ask.execute({ message: "TASK" }, { sessionID: "ses_brain", agent: "brain", progress: async () => {} })
    expect(h.prompts).toHaveLength(1)
    const promptHook = h.hooks.get("prompt")!
    const idleHook = h.hooks.get("experimental.idle")!
    expect(promptHook).toBeDefined()
    expect(idleHook).toBeDefined()

    await promptHook({ sessionID: "ses_body_1" })
    await idleHook({ sessionID: "ses_body_1", background: [] })
    // Idle alone is not enough: the watchdog waits for the execution to actually settle.
    expect(h.prompts).toHaveLength(1)
    await executionSucceeded(h, "ses_body_1")
    await flushPrompts(h.prompts, 2)
    expect(h.prompts).toHaveLength(2)
    expect(h.prompts[1]).toEqual({ sessionID: "ses_body_1", text: BODY_SYNC_REMINDER, delivery: "queue" })

    // A second idle without Brain ever becoming busy must not loop reminders.
    await promptHook({ sessionID: "ses_body_1" })
    await idleHook({ sessionID: "ses_body_1", background: [] })
    await executionSucceeded(h, "ses_body_1")
    await Bun.sleep(20)
    expect(h.prompts).toHaveLength(2)

    // Brain busy clears the reminder guard; the next idle Brain reminds exactly once more.
    h.setBrainBusy(true)
    await promptHook({ sessionID: "ses_body_1" })
    await idleHook({ sessionID: "ses_body_1", background: [] })
    await executionSucceeded(h, "ses_body_1")
    await Bun.sleep(20)
    expect(h.prompts).toHaveLength(2)
    h.setBrainBusy(false)
    await promptHook({ sessionID: "ses_body_1" })
    await idleHook({ sessionID: "ses_body_1", background: [] })
    await executionSucceeded(h, "ses_body_1")
    await flushPrompts(h.prompts, 3)
    expect(h.prompts).toHaveLength(3)
    expect(h.prompts[2].text).toBe(BODY_SYNC_REMINDER)
  } finally {
    await h.cleanup()
    await rm(h.workspace, { recursive: true, force: true })
  }
})

test("uses the default Brain color unless one is already configured", async () => {
  const configured = await harness(
    { providerID: "prov", modelID: "global-model" },
    { brain: { id: "brain", name: "brain", mode: "primary", color: "#123456", permissions: [] } },
  )
  try {
    expect(configured.agents.get("brain")?.color).toBe("#123456")
  } finally {
    await configured.cleanup()
    await rm(configured.workspace, { recursive: true, force: true })
  }
  const defaults = await harness()
  try {
    expect(defaults.agents.get("brain")?.color).toBe(BRAIN_AGENT_COLOR)
    expect(defaults.agents.get("build")?.color).toBeUndefined()
  } finally {
    await defaults.cleanup()
    await rm(defaults.workspace, { recursive: true, force: true })
  }
})

test("Body watchdog waits for pending inbox input before reminding", async () => {
  const h = await harness()
  try {
    const ask = h.tools.get(ASK_BODY_TOOL)
    await ask.execute({ message: "TASK" }, { sessionID: "ses_brain", agent: "brain", progress: async () => {} })
    const promptHook = h.hooks.get("prompt")!
    const idleHook = h.hooks.get("experimental.idle")!

    await promptHook({ sessionID: "ses_body_1" })
    await idleHook({ sessionID: "ses_body_1", background: [] })
    await h.emitEvent({
      type: "session.inbox.enqueued",
      data: { sessionID: "ses_body_1", inboxID: "inbox-1", item: { type: "user", delivery: "queue" } },
    })
    await executionSucceeded(h, "ses_body_1")
    await yieldEventLoop()
    expect(h.prompts).toHaveLength(1)

    await h.emitEvent({ type: "session.inbox.delivered", data: { sessionID: "ses_body_1", inboxID: "inbox-1" } })
    await promptHook({ sessionID: "ses_body_1" })
    await idleHook({ sessionID: "ses_body_1", background: [] })
    await executionSucceeded(h, "ses_body_1")
    await flushPrompts(h.prompts, 2)
    expect(h.prompts).toHaveLength(2)
    expect(h.prompts[1].text).toBe(BODY_SYNC_REMINDER)
  } finally {
    await h.cleanup()
    await rm(h.workspace, { recursive: true, force: true })
  }
})
