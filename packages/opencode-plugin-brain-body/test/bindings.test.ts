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
      title: "Body for ses_brain",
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
    expect(createInputs.at(-1).title).toBe("Body for ses_brain2")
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
