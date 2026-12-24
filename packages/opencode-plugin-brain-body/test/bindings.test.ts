import { expect, test } from "bun:test"
import { access, mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { BrainBodyService, BrainBodyStore, configuredBodyAgent, parseBinding } from "../src/bindings.js"
import { BODY_SESSION_METADATA, BODY_SESSION_PERMISSIONS } from "../src/protocol.js"

function memoryStorage() {
  const entries = new Map<string, unknown>()
  return {
    entries,
    storage: {
      get: async (key: string) => entries.get(key),
      set: async (key: string, value: unknown) => { entries.set(key, value) },
      remove: async (key: string) => { entries.delete(key) },
      scan: async ({ prefix, after, limit }: { prefix: string; after?: string; limit?: number }) => {
        const keys = [...entries.keys()].filter((key) => key.startsWith(prefix)).sort()
        const start = after === undefined ? 0 : keys.indexOf(after) + 1
        const slice = keys.slice(start, start + (limit ?? 100))
        const next = start + slice.length < keys.length ? slice.at(-1) : undefined
        return {
          entries: slice.map((key) => ({ key, value: entries.get(key) })),
          ...(next === undefined ? {} : { next }),
        }
      },
    },
  }
}

test("binding parsing rejects incomplete persisted records", () => {
  expect(parseBinding(null)).toBeUndefined()
  expect(parseBinding({})).toBeUndefined()
  expect(parseBinding({
    brainSessionID: "brain",
    bodySessionID: "body",
    directory: "/repo",
    shareKey: "share",
    sharedDirectory: "/repo/.opencode-plugin-brain/share",
  })).toEqual({
    brainSessionID: "brain",
    bodySessionID: "body",
    directory: "/repo",
    shareKey: "share",
    sharedDirectory: "/repo/.opencode-plugin-brain/share",
  })
})

test("lazy binding is persisted, reused by both sides, and hydrated after restart", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "brain-body-binding-"))
  try {
    const memory = memoryStorage()
    let createInput: any
    const session = {
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        location: { directory: workspace, workspaceID: "ws_1" },
      }),
      create: async (input: any) => { createInput = input; return { id: "ses_body" } },
    }
    const context = {
      storage: memory.storage,
      session,
      location: { directory: workspace },
    } as any
    const store = new BrainBodyStore(context)
    const service = new BrainBodyService(context, store, () => ({ providerID: "global-prov", modelID: "global-model" }))
    const binding = await service.ensureBody("ses_brain")

    expect(binding.bodySessionID).toBe("ses_body")
    expect(createInput).toEqual({
      title: "Body For ses_brain",
      agent: "build",
      location: { directory: workspace, workspaceID: "ws_1" },
      permissions: BODY_SESSION_PERMISSIONS,
      metadata: BODY_SESSION_METADATA,
      model: { providerID: "global-prov", id: "global-model" },
    })
    expect(binding.directory).toBe(workspace)
    expect(binding.workspaceID).toBe("ws_1")
    expect(binding.shareKey).not.toContain("ses_brain")
    expect(binding.sharedDirectory.startsWith(path.join(workspace, ".opencode-plugin-brain"))).toBe(true)
    expect(store.getByBrain("ses_brain")).toEqual(binding)
    expect(store.getByBody("ses_body")).toEqual(binding)
    expect(memory.entries.get("brain-body/binding/brain/ses_brain")).toEqual(binding)
    expect(memory.entries.get("brain-body/binding/body/ses_body")).toEqual(binding)

    const restartedStore = new BrainBodyStore(context)
    await restartedStore.hydrate()
    expect(restartedStore.getByBrain("ses_brain")).toEqual(binding)
    expect(restartedStore.getByBody("ses_body")).toEqual(binding)

    const restartedService = new BrainBodyService(context, restartedStore, () => ({ providerID: "global-prov", modelID: "global-model" }))
    let creates = 0
    context.session.create = async () => { creates += 1; return { id: "ses_other" } }
    expect(await restartedService.ensureBody("ses_brain")).toEqual(binding)
    expect(creates).toBe(0)

    await restartedService.cleanupDeletedSession("ses_body")
    expect(restartedStore.getByBrain("ses_brain")).toBeUndefined()
    expect(restartedStore.getByBody("ses_body")).toBeUndefined()
    expect(memory.entries.size).toBe(0)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test("Body agent uses the plugin defaultAgent option and falls back to build", async () => {
  expect(configuredBodyAgent(undefined)).toBe("build")
  expect(configuredBodyAgent({})).toBe("build")
  expect(configuredBodyAgent({ defaultAgent: "" })).toBe("build")
  expect(configuredBodyAgent({ defaultAgent: "   " })).toBe("build")
  expect(configuredBodyAgent({ defaultAgent: 42 })).toBe("build")
  expect(configuredBodyAgent({ defaultAgent: " plan " })).toBe("plan")

  const workspace = await mkdtemp(path.join(os.tmpdir(), "brain-body-agent-"))
  try {
    const createdAgents: string[] = []
    const makeService = (options?: Record<string, unknown>) => {
      const memory = memoryStorage()
      const context = {
        storage: memory.storage,
        options,
        session: {
          get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, location: { directory: workspace } }),
          create: async (input: any) => { createdAgents.push(input.agent); return { id: "ses_body_" + createdAgents.length } },
        },
        location: { directory: workspace },
      } as any
      return new BrainBodyService(context, new BrainBodyStore(context), () => ({ providerID: "global-prov", modelID: "global-model" }))
    }

    await makeService({ defaultAgent: "plan" }).ensureBody("ses_plan")
    await makeService().ensureBody("ses_default")
    expect(createdAgents).toEqual(["plan", "build"])
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test("concurrent asks share a single lazy Body creation", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "brain-body-concurrent-"))
  try {
    const memory = memoryStorage()
    let creates = 0
    const context = {
      storage: memory.storage,
      session: {
        get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, location: { directory: workspace } }),
        create: async () => {
          creates += 1
          await new Promise((resolve) => setTimeout(resolve, 10))
          return { id: "ses_body_once" }
        },
      },
      location: { directory: workspace },
    } as any
    const store = new BrainBodyStore(context)
    const service = new BrainBodyService(context, store, () => ({ providerID: "global-prov", modelID: "global-model" }))
    const [left, right] = await Promise.all([service.ensureBody("ses_brain"), service.ensureBody("ses_brain")])
    expect(creates).toBe(1)
    expect(left).toEqual(right)
    expect(left.bodySessionID).toBe("ses_body_once")
    expect((await readFile(left.sharedDirectory).catch(() => "directory"))).toBe("directory")
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test("creation model prefers saved choice, blocks without any default, and switching updates existing Body", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "brain-body-model-"))
  try {
    const memory = memoryStorage()
    const createInputs: any[] = []
    const switchCalls: any[] = []
    let counter = 0
    const context = {
      storage: memory.storage,
      session: {
        get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, location: { directory: workspace } }),
        create: async (input: any) => { createInputs.push(input); counter += 1; return { id: "ses_body_" + counter } },
        switchModel: async (input: any) => { switchCalls.push(input) },
      },
      model: {
        list: async () => ({
          data: [
            { providerID: "choice-prov", id: "choice-model", variants: [] },
            { providerID: "next-prov", id: "next-model", variants: [{ id: "high" }] },
          ],
        }),
      },
      location: { directory: workspace },
    } as any
    const store = new BrainBodyStore(context)
    const service = new BrainBodyService(context, store)

    await expect(service.ensureBody("ses_brain")).rejects.toThrow("no default model is configured")
    expect(createInputs).toHaveLength(0)

    await service.setBodyModel("ses_brain", { providerID: "choice-prov", modelID: "choice-model" })
    expect(store.getModelChoice("ses_brain")).toEqual({ providerID: "choice-prov", modelID: "choice-model" })
    expect(memory.entries.get("brain-body/model-choice/ses_brain")).toEqual({ providerID: "choice-prov", modelID: "choice-model" })
    expect(switchCalls).toHaveLength(0)

    const binding = await service.ensureBody("ses_brain")
    expect(createInputs).toHaveLength(1)
    expect(createInputs[0].model).toEqual({ providerID: "choice-prov", id: "choice-model" })

    await expect(
      service.setBodyModel("ses_brain", { providerID: "next-prov", modelID: "next-model", variant: "bogus" }),
    ).rejects.toThrow("Unknown variant")
    expect(store.getModelChoice("ses_brain")).toEqual({ providerID: "choice-prov", modelID: "choice-model" })

    await service.setBodyModel("ses_brain", { providerID: "next-prov", modelID: "next-model", variant: "high" })
    expect(switchCalls).toEqual([{ sessionID: binding.bodySessionID, model: { providerID: "next-prov", id: "next-model", variant: "high" } }])
    expect(store.getModelChoice("ses_brain")).toEqual({ providerID: "next-prov", modelID: "next-model", variant: "high" })

    const restarted = new BrainBodyStore(context)
    await restarted.hydrate()
    expect(restarted.getModelChoice("ses_brain")).toEqual({ providerID: "next-prov", modelID: "next-model", variant: "high" })
    expect(await service.modelState("ses_brain")).toEqual({
      choice: { providerID: "next-prov", modelID: "next-model", variant: "high" },
      lastChoice: { providerID: "next-prov", modelID: "next-model", variant: "high" },
      bodyModel: null,
      defaultModel: null,
      staleRecoveredAt: null,
    })

    // A different Brain with no choice of its own inherits the globally remembered one.
    const second = await service.ensureBody("ses_brain2")
    expect(second.bodySessionID).toBe("ses_body_2")
    expect(createInputs.at(-1).title).toBe("Body For ses_brain2")
    expect(createInputs.at(-1).model).toEqual({ providerID: "next-prov", id: "next-model", variant: "high" })

    await service.cleanupDeletedSession("ses_brain")
    expect(store.getModelChoice("ses_brain")).toBeUndefined()
    expect(memory.entries.has("brain-body/model-choice/ses_brain")).toBe(false)
    expect(store.getLastModelChoice()).toEqual({ providerID: "next-prov", modelID: "next-model", variant: "high" })
    expect(memory.entries.get("brain-body/model-choice-last")).toEqual({ providerID: "next-prov", modelID: "next-model", variant: "high" })
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test("a different location inherits the latest persisted variant without reloading", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "brain-body-cross-location-"))
  try {
    const memory = memoryStorage()
    const createInputs: any[] = []
    const makeContext = () => ({
      storage: memory.storage,
      session: {
        get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, location: { directory: workspace } }),
        create: async (input: any) => { createInputs.push(input); return { id: "ses_body_" + createInputs.length } },
        switchModel: async () => {},
      },
      model: {
        list: async () => ({ data: [{ providerID: "opencode-go", id: "deepseek-v4.1-flash", variants: [{ id: "high" }] }] }),
      },
      location: { directory: workspace },
    }) as any
    const firstContext = makeContext()
    const secondContext = makeContext()
    const firstStore = new BrainBodyStore(firstContext)
    const secondStore = new BrainBodyStore(secondContext)
    await firstStore.hydrate()
    await secondStore.hydrate()
    const first = new BrainBodyService(firstContext, firstStore, () => ({ providerID: "opencode-go", modelID: "deepseek-v4.1-flash" }))
    const second = new BrainBodyService(secondContext, secondStore, () => ({ providerID: "opencode-go", modelID: "deepseek-v4.1-flash" }))

    await first.setBodyModel("ses_first", { providerID: "opencode-go", modelID: "deepseek-v4.1-flash", variant: "high" })
    await second.ensureBody("ses_second")

    expect(createInputs[0].model).toEqual({ providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "high" })
    expect((await second.modelState("ses_second")).lastChoice).toEqual({ providerID: "opencode-go", modelID: "deepseek-v4.1-flash", variant: "high" })
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test("cross-instance model reads refresh replacement/deletion and fall back on storage failure", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "brain-body-model-refresh-"))
  try {
    const memory = memoryStorage()
    const createInputs: any[] = []
    const makeContext = () => ({
      storage: memory.storage,
      session: {
        get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, location: { directory: workspace } }),
        create: async (input: any) => { createInputs.push(input); return { id: "ses_body_" + createInputs.length } },
        switchModel: async () => {},
      },
      model: {
        list: async () => ({ data: [{ providerID: "opencode-go", id: "deepseek-v4.1-flash", variants: [{ id: "high" }] }] }),
      },
      location: { directory: workspace },
    }) as any
    const firstContext = makeContext()
    const secondContext = makeContext()
    const firstStore = new BrainBodyStore(firstContext)
    const secondStore = new BrainBodyStore(secondContext)
    await firstStore.hydrate()
    await secondStore.hydrate()
    const fallback = () => ({ providerID: "fallback-prov", modelID: "fallback-model" })
    const first = new BrainBodyService(firstContext, firstStore, fallback)
    const second = new BrainBodyService(secondContext, secondStore, fallback)
    const high = { providerID: "opencode-go", modelID: "deepseek-v4.1-flash", variant: "high" }
    const plain = { providerID: "opencode-go", modelID: "deepseek-v4.1-flash" }

    await first.setBodyModel("ses_first", high)
    await second.ensureBody("ses_second_1")
    expect(createInputs.at(-1).model).toEqual({ providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "high" })

    // The latest shared value wins over a previously cached variant.
    await first.setBodyModel("ses_first", plain)
    await second.ensureBody("ses_second_2")
    expect(createInputs.at(-1).model).toEqual({ providerID: "opencode-go", id: "deepseek-v4.1-flash" })

    // A deleted shared choice clears the stale cache and falls back to the configured default.
    memory.entries.delete("brain-body/model-choice-last")
    await second.ensureBody("ses_second_3")
    expect(createInputs.at(-1).model).toEqual({ providerID: "fallback-prov", id: "fallback-model" })

    await first.setBodyModel("ses_first", high)
    await second.ensureBody("ses_second_4")
    expect(createInputs.at(-1).model).toEqual({ providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "high" })

    // A storage read failure uses this instance's cached value, or the default when it has none.
    const originalGet = memory.storage.get
    memory.storage.get = async (key: string) => {
      if (key === "brain-body/model-choice-last") throw new Error("storage offline")
      return originalGet(key)
    }
    try {
      await second.ensureBody("ses_second_5")
      expect(createInputs.at(-1).model).toEqual({ providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "high" })

      const thirdContext = makeContext()
      const third = new BrainBodyService(thirdContext, new BrainBodyStore(thirdContext), fallback)
      await third.ensureBody("ses_third")
      expect(createInputs.at(-1).model).toEqual({ providerID: "fallback-prov", id: "fallback-model" })
    } finally {
      memory.storage.get = originalGet
    }
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test("startup title migration only touches auto ID titles while real Brain renames override custom titles", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "brain-body-title-migrate-"))
  try {
    const titles = new Map<string, string | undefined>([["ses_brain", "Current Brain Title"]])
    const updates: any[] = []
    const context = {
      storage: memoryStorage().storage,
      session: {
        get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, title: titles.get(sessionID), location: { directory: workspace } }),
        create: async (input: any) => { titles.set("ses_body_1", input.title); return { id: "ses_body_1" } },
        update: async (input: any) => { updates.push(input); titles.set(input.sessionID, input.title) },
      },
      location: { directory: workspace },
    } as any
    const service = new BrainBodyService(context, new BrainBodyStore(context), () => ({ providerID: "fallback-prov", modelID: "fallback-model" }))
    await service.ensureBody("ses_brain")
    expect(titles.get("ses_body_1")).toBe("Body For Current Brain Title")
    expect(updates).toEqual([])

    titles.set("ses_body_1", "My Custom Body")
    await service.migrateLegacyBodyTitle("ses_brain")
    expect(titles.get("ses_body_1")).toBe("My Custom Body")
    expect(updates).toEqual([])

    // A creation-time refresh must not overwrite a title the user changed meanwhile.
    await service.refreshCreatedBodyTitle("ses_brain", "Body For Current Brain Title")
    expect(titles.get("ses_body_1")).toBe("My Custom Body")
    expect(updates).toEqual([])

    for (const legacy of ["Body for ses_brain", "Body For ses_brain"]) {
      titles.set("ses_body_1", legacy)
      await service.migrateLegacyBodyTitle("ses_brain")
      expect(titles.get("ses_body_1")).toBe("Body For Current Brain Title")
    }
    expect(updates).toEqual([
      { sessionID: "ses_body_1", title: "Body For Current Brain Title" },
      { sessionID: "ses_body_1", title: "Body For Current Brain Title" },
    ])

    titles.set("ses_brain", "   ")
    titles.set("ses_body_1", "Body for ses_brain")
    await service.migrateLegacyBodyTitle("ses_brain")
    expect(titles.get("ses_body_1")).toBe("Body For ses_brain")

    // Only an actual Brain rename event overrides an existing custom Body title.
    titles.set("ses_body_1", "My Custom Body")
    await service.syncBodyTitle("ses_brain", "Renamed Brain")
    expect(titles.get("ses_body_1")).toBe("Body For Renamed Brain")
    expect(updates.at(-1)).toEqual({ sessionID: "ses_body_1", title: "Body For Renamed Brain" })
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test("title sync from one location never writes a binding owned by another location", async () => {
  const firstDir = await mkdtemp(path.join(os.tmpdir(), "brain-body-title-loc-a-"))
  const secondDir = await mkdtemp(path.join(os.tmpdir(), "brain-body-title-loc-b-"))
  try {
    const memory = memoryStorage()
    const titles = new Map<string, string | undefined>()
    const updates: any[] = []
    const makeContext = (directory: string) => ({
      storage: memory.storage,
      session: {
        get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, title: titles.get(sessionID), location: { directory } }),
        create: async (input: any) => { titles.set("ses_body_1", input.title); return { id: "ses_body_1" } },
        update: async (input: any) => { updates.push(input); titles.set(input.sessionID, input.title) },
      },
      location: { directory },
    }) as any
    const firstContext = makeContext(firstDir)
    const secondContext = makeContext(secondDir)
    const first = new BrainBodyService(firstContext, new BrainBodyStore(firstContext), () => ({ providerID: "fallback-prov", modelID: "fallback-model" }))
    await first.ensureBody("ses_brain_a")

    // The second location's plugin instance hydrates all shared bindings during startup.
    const secondStore = new BrainBodyStore(secondContext)
    await secondStore.hydrate()
    const second = new BrainBodyService(secondContext, secondStore, () => ({ providerID: "fallback-prov", modelID: "fallback-model" }))
    titles.set("ses_brain_a", "Brain A Title")
    titles.set("ses_body_1", "Body for ses_brain_a")

    await second.migrateLegacyBodyTitle("ses_brain_a")
    await second.syncBodyTitle("ses_brain_a", "Injected Rename")
    await second.refreshCreatedBodyTitle("ses_brain_a", "Body for ses_brain_a")
    expect(titles.get("ses_body_1")).toBe("Body for ses_brain_a")
    expect(updates).toEqual([])

    await first.migrateLegacyBodyTitle("ses_brain_a")
    expect(titles.get("ses_body_1")).toBe("Body For Brain A Title")
    expect(updates).toEqual([{ sessionID: "ses_body_1", title: "Body For Brain A Title" }])
  } finally {
    await rm(firstDir, { recursive: true, force: true })
    await rm(secondDir, { recursive: true, force: true })
  }
})

test("session view validates existence and binding location without exposing title fields", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "brain-body-view-"))
  const otherWorkspace = await mkdtemp(path.join(os.tmpdir(), "brain-body-view-other-"))
  try {
    const memory = memoryStorage()
    const agents = new Map<string, string>([["ses_brain", "brain"], ["ses_plain", "build"], ["ses_body_1", "build"]])
    const locations = new Map<string, string>([["ses_brain", workspace], ["ses_body_1", workspace], ["ses_plain", workspace]])
    let bodyMissing = false
    let brainMissing = false
    const context = {
      storage: memory.storage,
      session: {
        get: async ({ sessionID }: { sessionID: string }) => {
          if (bodyMissing && sessionID === "ses_body_1") throw new Error("Session.NotFoundError")
          if (brainMissing && sessionID === "ses_brain") throw new Error("Session.NotFoundError")
          return { id: sessionID, agent: agents.get(sessionID), location: { directory: locations.get(sessionID) ?? workspace } }
        },
        create: async () => ({ id: "ses_body_1" }),
        update: async () => {},
      },
      location: { directory: workspace },
    } as any
    const service = new BrainBodyService(context, new BrainBodyStore(context), () => ({ providerID: "fallback-prov", modelID: "fallback-model" }))

    const before = await service.sessionView("ses_brain")
    expect(before).toMatchObject({ role: "brain", brainSessionID: "ses_brain", bodySessionID: null, hasBody: false })
    expect(Object.keys(before).sort()).toEqual(["bodySessionID", "brainSessionID", "hasBody", "modelState", "role"])
    expect(before.modelState?.defaultModel).toEqual({ providerID: "fallback-prov", modelID: "fallback-model" })
    expect(await service.sessionView("ses_plain")).toMatchObject({ role: "none", brainSessionID: null, bodySessionID: null, hasBody: false, modelState: null })
    agents.set("ses_plain", "brain")
    expect(await service.sessionView("ses_plain")).toMatchObject({ role: "brain", brainSessionID: "ses_plain", bodySessionID: null, hasBody: false })
    agents.set("ses_plain", "build")

    await service.ensureBody("ses_brain")
    const brainView = await service.sessionView("ses_brain")
    expect(brainView).toMatchObject({ role: "brain", brainSessionID: "ses_brain", bodySessionID: "ses_body_1", hasBody: true })
    expect(brainView.modelState?.bodyModel).toBeDefined()
    const bodyView = await service.sessionView("ses_body_1")
    expect(bodyView).toEqual({ role: "body", brainSessionID: "ses_brain", bodySessionID: "ses_body_1", hasBody: true, modelState: null })

    bodyMissing = true
    expect(await service.sessionView("ses_body_1")).toMatchObject({ role: "none" })
    expect(await service.sessionView("ses_brain")).toMatchObject({ role: "brain", bodySessionID: null, hasBody: false })
    bodyMissing = false
    brainMissing = true
    expect(await service.sessionView("ses_body_1")).toMatchObject({ role: "none" })
    expect(await service.sessionView("ses_brain")).toMatchObject({ role: "none" })
    brainMissing = false

    locations.set("ses_body_1", otherWorkspace)
    expect(await service.sessionView("ses_body_1")).toMatchObject({ role: "none" })
    expect(await service.sessionView("ses_brain")).toMatchObject({ role: "brain", bodySessionID: null, hasBody: false })
    locations.set("ses_body_1", workspace)
    locations.set("ses_brain", otherWorkspace)
    expect(await service.sessionView("ses_body_1")).toMatchObject({ role: "none" })
    expect(await service.sessionView("ses_brain")).toMatchObject({ role: "brain", bodySessionID: null, hasBody: false })
    locations.set("ses_brain", workspace)
    expect(await service.sessionView("ses_body_1")).toMatchObject({ role: "body", brainSessionID: "ses_brain" })
  } finally {
    await rm(workspace, { recursive: true, force: true })
    await rm(otherWorkspace, { recursive: true, force: true })
  }
})

test("stale binding whose Body disappeared while stopped is recreated", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "brain-body-stale-"))
  try {
    const memory = memoryStorage()
    let counter = 0
    let missing = false
    const context = {
      storage: memory.storage,
      session: {
        get: async ({ sessionID }: { sessionID: string }) => {
          if (missing && sessionID.startsWith("ses_body")) throw new Error("Session.NotFoundError: " + sessionID)
          return { id: sessionID, location: { directory: workspace } }
        },
        create: async () => { counter += 1; return { id: "ses_body_" + counter } },
      },
      location: { directory: workspace },
    } as any
    const store = new BrainBodyStore(context)
    const service = new BrainBodyService(context, store, () => ({ providerID: "global-prov", modelID: "global-model" }))
    const first = await service.ensureBody("ses_brain")
    expect(first.bodySessionID).toBe("ses_body_1")
    missing = true
    const second = await service.ensureBody("ses_brain")
    expect(second.bodySessionID).toBe("ses_body_2")
    expect(store.getByBrain("ses_brain")).toEqual(second)
    expect(store.getStaleRecovery("ses_brain")).toBeGreaterThan(0)
    expect(memory.entries.get("brain-body/stale-recovery/ses_brain")).toMatchObject({ recoveredAt: expect.any(Number) })
    await expect(access(first.sharedDirectory)).rejects.toThrow()
    expect(await access(second.sharedDirectory).then(() => true).catch(() => false)).toBe(true)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})
