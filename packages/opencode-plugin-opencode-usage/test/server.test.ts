import { expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import { waitUntil } from "../../../test/support/wait.js"
import { setupOpencodeUsage } from "../src/index.js"

function setup(options: Record<string, unknown>) {
  let registered: { definition: any; handlers: any } | undefined
  let disposed = false
  const hooks: Array<{ name: string; callback: any; options: any }> = []
  const storageMap = new Map<string, unknown>()
  let releaseDeleted: (() => void) | undefined
  const deletedPromise = new Promise<void>((resolve) => {
    releaseDeleted = resolve
  })
  const context = {
    options,
    rpc: {
      register: async (definition: unknown, handlers: unknown) => {
        registered = { definition, handlers }
        return { dispose: async () => { disposed = true } }
      },
    },
    storage: {
      get: async (key: string) => storageMap.get(key),
      set: async (key: string, value: unknown) => {
        storageMap.set(key, value)
      },
      remove: async (key: string) => {
        storageMap.delete(key)
      },
    },
    session: {
      hook: async (name: string, callback: unknown, options?: unknown) => {
        hooks.push({ name, callback, options })
        return { dispose: async () => {} }
      },
    },
    event: {
      subscribe: () => ({
        [Symbol.asyncIterator]: () => {
          let yielded = false
          return {
            next: async () => {
              if (yielded) return { done: true, value: undefined }
              await deletedPromise
              yielded = true
              return { done: false, value: { type: "session.deleted", data: { sessionID: "ses_cap" } } }
            },
          }
        },
      }),
    },
  } as unknown as Context
  return { context, registered: () => registered, disposed: () => disposed, hooks, storageMap, releaseDeleted: () => releaseDeleted?.() }
}

test("registers the session cost RPC by default and returns zeros for unknown sessions", async () => {
  const harness = setup({})
  const cleanup = await setupOpencodeUsage(harness.context)
  expect(harness.registered()?.definition.id).toBe("max10240.opencode-usage")
  expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_none" })).toEqual({
    allowance: 0,
    listCost: 0,
    cost: 0,
    count: 0,
    firstCapturedAt: 0,
  })
  await cleanup()
  expect(harness.disposed()).toBe(true)
})

test("registers nothing when disabled by the master or session-cost switches", async () => {
  for (const options of [{ enabled: false }, { sessionCost: false }, { features: { sessionCost: false } }]) {
    const harness = setup(options)
    const cleanup = await setupOpencodeUsage(harness.context)
    expect(harness.registered()).toBeUndefined()
    expect(harness.hooks).toHaveLength(0)
    await cleanup()
  }
})

test("captures gateway allowance from http.response hooks and cleans it on session deletion", async () => {
  const harness = setup({})
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    expect(harness.hooks.map((hook) => hook.name)).toEqual(["http.response"])
    expect(harness.hooks[0]!.options?.providerID).toBeUndefined()
    const usage = { prompt_tokens: 1200, completion_tokens: 300, cost: 0, opencode: { billing_source: "go", list_cost: 0.00236933, allowance: 0.0014216 } }
    const body = "data: " + JSON.stringify({ choices: [], usage }) + "\n\ndata: [DONE]\n\n"
    const response = new Response(body, { headers: { "content-type": "text/event-stream" } })
    harness.hooks[0]!.callback({
      sessionID: "ses_cap",
      model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
      kind: "primary",
      request: new Request("https://opencode.ai/inference/go/openai/v1/chat/completions", { method: "POST" }),
      response,
    })
    await response.text()
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_cap" })).count === 1, "captured allowance was not stored")
    const totals = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_cap" })
    expect(totals.allowance).toBeCloseTo(0.0014216, 12)
    expect(totals.listCost).toBeCloseTo(0.00236933, 12)
    expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_other" })).toMatchObject({ count: 0, allowance: 0 })
    // A custom Console server URL still captures via the provider ref, while a
    // non-gateway request (canonical maker provider, direct endpoint) is ignored.
    const invoke = (url: string, providerID: string, allowance: number) => {
      const usage = { cost: 0, opencode: { billing_source: "go", list_cost: allowance, allowance } }
      const res = new Response("data: " + JSON.stringify({ choices: [], usage }) + "\n\n", { headers: { "content-type": "text/event-stream" } })
      harness.hooks[0]!.callback({
        sessionID: "ses_cap",
        model: { providerID, id: "deepseek-v4.1-flash" },
        kind: "primary",
        request: new Request(url, { method: "POST" }),
        response: res,
      })
      return res.text()
    }
    await invoke("https://console.example.com/inference/go/openai/v1/chat/completions", "opencode-go", 0.001)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_cap" })).count === 2, "custom-server capture was not stored")
    await invoke("https://api.deepseek.com/v1/chat/completions", "deepseek", 0.007)
    await invoke("https://opencode.ai/inference/go/openai/v1/chat/completions", "deepseek", 0.002)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_cap" })).count === 3, "gateway capture after the ignored request was not stored")
    expect((await harness.registered()!.handlers.sessionCost({ sessionID: "ses_cap" })).allowance).toBeCloseTo(0.0044216, 12)
    harness.releaseDeleted()
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_cap" })).count === 0, "deleted session totals were not removed")
    expect(harness.storageMap.has("session-cost:ses_cap")).toBe(false)
  } finally {
    await cleanup()
  }
})
