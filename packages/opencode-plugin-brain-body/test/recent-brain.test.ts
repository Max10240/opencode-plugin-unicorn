import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  RECENT_BRAIN_MODEL_KEY,
  brainAgentModel,
  modelRefFromSession,
  parseStoredRecentBrainModel,
  resolveRecentBrainModel,
  sameRecentBrainModel,
} from "../src/recent-brain.js"
import { setupBrainBody } from "../src/setup.js"

const MODELS = [
  { providerID: "prov", id: "first", type: "chat", enabled: true, variants: [{ id: "low" }, { id: "high" }] },
  { providerID: "prov", id: "second", type: "chat", enabled: true, variants: [{ id: "medium" }, { id: "high" }] },
  { providerID: "prov", id: "disabled", type: "chat", enabled: false, variants: [] },
  { providerID: "prov", id: "image", type: "image", enabled: true, variants: [] },
]

async function waitFor(check: () => boolean, label: string, timeout = 3000): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (check()) return
    await Bun.sleep(10)
  }
  throw new Error("Timed out waiting for " + label)
}

type TestEvent = { type: string; data: Record<string, any> }

async function harness(input: {
  readonly stored?: unknown
  readonly entries?: Map<string, unknown>
  readonly initialBrainModel?: Record<string, unknown>
  readonly models?: readonly any[]
} = {}) {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "brain-recent-model-"))
  const entries = input.entries ?? new Map<string, unknown>()
  if (input.entries === undefined && input.stored !== undefined) entries.set(RECENT_BRAIN_MODEL_KEY, input.stored)
  const warnings: string[] = []
  const originalWarn = console.warn
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "))
  }

  const models = new Map<string, any>((input.models ?? MODELS).map((model) => [model.providerID + "/" + model.id, { ...model }]))
  let modelTransforms: Array<(editor: any) => void> = []
  const modelEditor = {
    list: (providerID?: string) => [...models.values()].filter((model) => providerID === undefined || model.providerID === providerID),
    get: (providerID: string, modelID: string) => models.get(providerID + "/" + modelID),
    update: () => {},
    remove: () => {},
    default: { get: () => ({ providerID: "prov", modelID: "first" }), set: () => {} },
    provider: { list: () => [], get: () => undefined },
  }
  const refreshModels = () => {
    for (const transform of [...modelTransforms]) transform(modelEditor)
  }

  const baseAgents = new Map<string, any>([
    ["build", { id: "build", name: "build", mode: "primary", hidden: false, permissions: [{ action: "*", resource: "*", effect: "allow" }] }],
  ])
  if (input.initialBrainModel) {
    baseAgents.set("brain", { id: "brain", name: "brain", mode: "primary", hidden: false, permissions: [], model: input.initialBrainModel })
  }
  let agents = new Map<string, any>()
  let agentTransforms: Array<(editor: any) => void> = []
  let reloads = 0
  const rebuildAgents = () => {
    agents = new Map()
    for (const [id, value] of baseAgents) agents.set(id, structuredClone(value))
    const editor = {
      list: () => [...agents.values()],
      get: (id: string) => agents.get(id),
      default: () => {},
      update: (id: string, update: (agent: any) => void) => {
        const current = agents.get(id) ?? { id, permissions: [] }
        if (!agents.has(id)) agents.set(id, current)
        update(current)
        current.id = id
      },
      remove: (id: string) => {
        agents.delete(id)
      },
    }
    for (const transform of [...agentTransforms]) transform(editor)
  }

  const sessions = new Map<string, any>()
  const setSession = (sessionID: string, agent: string, model?: Record<string, unknown>) => {
    sessions.set(sessionID, { id: sessionID, agent, ...(model === undefined ? {} : { model }), location: { directory: workspace } })
  }

  const hooks = new Map<string, (input: any) => Promise<void>>()
  const events: TestEvent[] = []
  const eventWaiters: Array<() => void> = []
  const pushEvent = (event: TestEvent) => {
    events.push(event)
    for (const wake of eventWaiters.splice(0)) wake()
  }

  const storage = {
    get: async (key: string) => entries.get(key),
    set: async (key: string, value: unknown) => {
      entries.set(key, value)
    },
    remove: async (key: string) => {
      entries.delete(key)
    },
    scan: async ({ prefix }: { prefix: string }) => ({
      entries: [...entries.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
    }),
  }

  const context: any = {
    location: { directory: workspace },
    options: {},
    storage,
    agent: {
      transform: async (callback: (editor: any) => void) => {
        agentTransforms.push(callback)
        rebuildAgents()
        return { dispose: async () => { agentTransforms = agentTransforms.filter((item) => item !== callback); rebuildAgents() } }
      },
      reload: async () => {
        reloads += 1
        rebuildAgents()
      },
    },
    model: {
      transform: async (callback: (editor: any) => void) => {
        modelTransforms.push(callback)
        callback(modelEditor)
        return { dispose: async () => { modelTransforms = modelTransforms.filter((item) => item !== callback) } }
      },
      list: async () => ({ data: [...models.values()] }),
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => sessions.get(sessionID),
      hook: async (name: string, callback: (input: any) => Promise<void>) => {
        hooks.set(name, callback)
        return { dispose: async () => { hooks.delete(name) } }
      },
    },
    tool: {
      transform: async (callback: (editor: any) => void) => {
        callback({ add: () => {}, remove: () => {}, get: () => undefined, list: () => [], namespace: () => {} })
        return { dispose: async () => {} }
      },
    },
    rpc: {
      register: async () => ({ dispose: async () => {} }),
    },
    event: {
      subscribe: async function* (options: { signal?: AbortSignal } = {}) {
        let cursor = 0
        while (!options.signal?.aborted) {
          while (cursor < events.length) {
            yield events[cursor++]!
          }
          if (options.signal?.aborted) break
          await new Promise<void>((resolve) => {
            eventWaiters.push(resolve)
            options.signal?.addEventListener("abort", () => resolve(), { once: true })
          })
        }
      },
    },
  }

  const cleanup = await setupBrainBody(context)
  return {
    workspace,
    entries,
    warnings,
    agents: () => agents,
    brainModel: () => agents.get("brain")?.model,
    reloads: () => reloads,
    setSession,
    emit: async (event: TestEvent) => {
      pushEvent(event)
      await Bun.sleep(0)
    },
    refreshModels,
    addModel: (model: any) => models.set(model.providerID + "/" + model.id, { ...model }),
    removeModel: (providerID: string, modelID: string) => models.delete(providerID + "/" + modelID),
    cleanup: async () => {
      console.warn = originalWarn
      await cleanup()
      await rm(workspace, { recursive: true, force: true })
    },
  }
}

test("parse and resolve recent Brain selections safely", () => {
  expect(parseStoredRecentBrainModel({ providerID: "p", modelID: "m", variant: "high", updatedAt: 2 })).toEqual({ providerID: "p", modelID: "m", variant: "high", updatedAt: 2 })
  expect(parseStoredRecentBrainModel({ providerID: "p", modelID: "m" })).toEqual({ providerID: "p", modelID: "m" })
  expect(parseStoredRecentBrainModel({ providerID: "", modelID: "m" })).toBeUndefined()
  expect(parseStoredRecentBrainModel({ providerID: "p", modelID: "m", variant: "" })).toBeUndefined()
  expect(parseStoredRecentBrainModel("bad")).toBeUndefined()
  expect(modelRefFromSession({ providerID: "p", id: "m", variant: "low" })).toEqual({ providerID: "p", modelID: "m", variant: "low" })
  expect(modelRefFromSession({ providerID: "p", modelID: "m" })).toEqual({ providerID: "p", modelID: "m" })
  expect(modelRefFromSession({ providerID: "p" })).toBeUndefined()
  expect(sameRecentBrainModel({ providerID: "p", modelID: "m" }, { providerID: "p", modelID: "m", variant: undefined })).toBe(true)
  expect(sameRecentBrainModel({ providerID: "p", modelID: "m", variant: "low" }, { providerID: "p", modelID: "m", variant: "high" })).toBe(false)

  const catalog = { get: (providerID: string, modelID: string) => MODELS.find((model) => model.providerID === providerID && model.id === modelID) }
  expect(resolveRecentBrainModel({ providerID: "prov", modelID: "second", variant: "high" }, catalog)).toEqual({ providerID: "prov", modelID: "second", variant: "high" })
  expect(resolveRecentBrainModel({ providerID: "prov", modelID: "second" }, catalog)).toEqual({ providerID: "prov", modelID: "second" })
  expect(resolveRecentBrainModel({ providerID: "prov", modelID: "second", variant: "low" }, catalog)).toBeUndefined()
  expect(resolveRecentBrainModel({ providerID: "prov", modelID: "disabled" }, catalog)).toBeUndefined()
  expect(resolveRecentBrainModel({ providerID: "prov", modelID: "image" }, catalog)).toBeUndefined()
  expect(resolveRecentBrainModel({ providerID: "prov", modelID: "missing" }, catalog)).toBeUndefined()
  expect(resolveRecentBrainModel(undefined, catalog)).toBeUndefined()
  expect(brainAgentModel({ providerID: "p", modelID: "m", variant: "high" })).toEqual({ providerID: "p", id: "m", variant: "high" })
  expect(brainAgentModel({ providerID: "p", modelID: "m" })).toEqual({ providerID: "p", id: "m" })
})

test("stored Brain default applies only when valid and respects an explicit agent model", async () => {
  const valid = { providerID: "prov", modelID: "second", variant: "high", updatedAt: 1 }
  const h = await harness({ stored: valid })
  try {
    expect(h.brainModel()).toEqual({ providerID: "prov", id: "second", variant: "high" })
  } finally {
    await h.cleanup()
  }

  const explicit = await harness({ stored: valid, initialBrainModel: { providerID: "prov", id: "first", variant: "low" } })
  try {
    expect(explicit.brainModel()).toEqual({ providerID: "prov", id: "first", variant: "low" })
  } finally {
    await explicit.cleanup()
  }

  const noMemory = await harness()
  try {
    expect(noMemory.brainModel()).toBeUndefined()
  } finally {
    await noMemory.cleanup()
  }

  for (const invalid of [
    { providerID: "prov", modelID: "missing" },
    { providerID: "prov", modelID: "second", variant: "low" },
    { providerID: "prov", modelID: "disabled" },
    { providerID: "prov", modelID: "image" },
    { providerID: "prov" },
    "corrupt",
  ]) {
    const bad = await harness({ stored: invalid })
    try {
      expect(bad.brainModel()).toBeUndefined()
    } finally {
      await bad.cleanup()
    }
  }
})

test("submitted Brain creation, agent switch, and model switch update the remembered default", async () => {
  const h = await harness()
  try {
    await h.emit({ type: "session.created", data: { sessionID: "b1", agent: "brain", model: { providerID: "prov", id: "second", variant: "high" } } })
    await waitFor(() => h.entries.has(RECENT_BRAIN_MODEL_KEY), "stored creation memory")
    expect(parseStoredRecentBrainModel(h.entries.get(RECENT_BRAIN_MODEL_KEY))).toMatchObject({ providerID: "prov", modelID: "second", variant: "high" })
    expect(h.brainModel()).toEqual({ providerID: "prov", id: "second", variant: "high" })
    const afterCreate = h.reloads()

    await h.emit({ type: "session.created", data: { sessionID: "n1", agent: "build", model: { providerID: "prov", id: "first", variant: "low" } } })
    await Bun.sleep(10)
    expect(parseStoredRecentBrainModel(h.entries.get(RECENT_BRAIN_MODEL_KEY))).toMatchObject({ modelID: "second", variant: "high" })
    expect(h.reloads()).toBe(afterCreate)

    h.setSession("b2", "brain", { providerID: "prov", id: "first", variant: "low" })
    await h.emit({ type: "session.model.selected", data: { sessionID: "b2", model: { providerID: "prov", id: "first", variant: "low" } } })
    await waitFor(() => h.brainModel()?.id === "first", "model switch default")
    expect(h.brainModel()).toEqual({ providerID: "prov", id: "first", variant: "low" })

    h.setSession("n2", "build", { providerID: "prov", id: "second", variant: "high" })
    await h.emit({ type: "session.model.selected", data: { sessionID: "n2", model: { providerID: "prov", id: "second", variant: "high" } } })
    await Bun.sleep(10)
    expect(h.brainModel()).toEqual({ providerID: "prov", id: "first", variant: "low" })

    h.setSession("b3", "brain", { providerID: "prov", id: "second", variant: "medium" })
    await h.emit({ type: "session.agent.selected", data: { sessionID: "b3", agent: "brain" } })
    await waitFor(() => h.brainModel()?.id === "second", "agent switch default")
    expect(h.brainModel()).toEqual({ providerID: "prov", id: "second", variant: "medium" })

    // Old-session / Body activity events must not overwrite the remembered selection.
    const remembered = JSON.stringify(h.entries.get(RECENT_BRAIN_MODEL_KEY))
    await h.emit({ type: "session.execution.succeeded", data: { sessionID: "b3" } })
    await h.emit({ type: "session.inbox.delivered", data: { sessionID: "b3", inboxID: "i1" } })
    await Bun.sleep(20)
    expect(JSON.stringify(h.entries.get(RECENT_BRAIN_MODEL_KEY))).toBe(remembered)
  } finally {
    await h.cleanup()
  }
})

test("catalog changes and corrupt/removed memory fall back safely and recover", async () => {
  const h = await harness({ stored: { providerID: "prov", modelID: "second", variant: "high" }, models: MODELS.filter((model) => model.id !== "second") })
  try {
    expect(h.brainModel()).toBeUndefined()
    h.addModel({ providerID: "prov", id: "second", type: "chat", enabled: true, variants: [{ id: "high" }] })
    h.refreshModels()
    await waitFor(() => h.brainModel()?.id === "second", "model catalog becoming valid")
    expect(h.brainModel()).toEqual({ providerID: "prov", id: "second", variant: "high" })
    h.removeModel("prov", "second")
    h.refreshModels()
    await waitFor(() => h.brainModel() === undefined, "model catalog removal fallback")

    h.addModel({ providerID: "prov", id: "second", type: "chat", enabled: true, variants: [{ id: "high" }] })
    h.refreshModels()
    await waitFor(() => h.brainModel()?.id === "second", "model catalog recovery")
    h.entries.set(RECENT_BRAIN_MODEL_KEY, { providerID: "prov", modelID: "second", variant: "missing" })
    await waitFor(() => h.brainModel() === undefined, "invalid stored variant fallback", 2500)
  } finally {
    await h.cleanup()
  }
})

test("storage write failure is reported and never poisons the Brain default", async () => {
  const h = await harness()
  try {
    const original = (h as any).entries.set
    const failedEntries = new Map<string, unknown>([["brain-body/model-choice/old", { providerID: "prov", modelID: "first" }]])
    // Replace the storage backing map with a setter that rejects only the recent key.
    Object.defineProperty(h.entries, "set", {
      configurable: true,
      value: (key: string, value: unknown) => {
        if (key === RECENT_BRAIN_MODEL_KEY) throw new Error("storage offline")
        return Map.prototype.set.call(failedEntries, key, value)
      },
    })
    await h.emit({ type: "session.created", data: { sessionID: "b1", agent: "brain", model: { providerID: "prov", id: "second", variant: "high" } } })
    await waitFor(() => h.warnings.some((line) => line.includes("could not persist recent Brain model")), "write warning")
    expect(h.brainModel()).toBeUndefined()
    expect(h.entries.get(RECENT_BRAIN_MODEL_KEY)).toBeUndefined()
    Object.defineProperty(h.entries, "set", { configurable: true, value: original })
  } finally {
    await h.cleanup()
  }
})

test("two locations sharing plugin storage converge through polling", async () => {
  const shared = new Map<string, unknown>()
  const first = await harness({ entries: shared })
  const second = await harness({ entries: shared })
  try {
    expect(first.brainModel()).toBeUndefined()
    expect(second.brainModel()).toBeUndefined()
    await first.emit({ type: "session.created", data: { sessionID: "fb1", agent: "brain", model: { providerID: "prov", id: "second", variant: "high" } } })
    await waitFor(() => first.brainModel()?.id === "second", "local first location")
    expect(second.brainModel()).toBeUndefined()
    await waitFor(() => second.brainModel()?.id === "second" && second.brainModel()?.variant === "high", "polled second location", 2500)
    expect(second.reloads()).toBeGreaterThan(0)

    second.setSession("sb1", "brain", { providerID: "prov", id: "first", variant: "low" })
    await second.emit({ type: "session.model.selected", data: { sessionID: "sb1", model: { providerID: "prov", id: "first", variant: "low" } } })
    await waitFor(() => second.brainModel()?.id === "first", "local second location")
    await waitFor(() => first.brainModel()?.id === "first" && first.brainModel()?.variant === "low", "polled first location", 2500)
  } finally {
    await first.cleanup()
    await second.cleanup()
  }
})
