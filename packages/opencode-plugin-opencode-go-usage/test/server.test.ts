import { expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import { waitUntil } from "../../../test/support/wait.js"
import type { AccountRef } from "../src/usage.js"
import { setupOpencodeGoUsage } from "../src/index.js"

const work = { type: "credential" as const, id: "cred_work", label: "Work" }
const personal = { type: "credential" as const, id: "cred_personal", label: "Personal" }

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
    integration: {
      get: async () => ({ data: { connections: [work, personal] } }),
      connection: {
        active: async () => work,
        resolve: async () => ({ type: "key", key: "token" }),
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

test("registers its RPC by default and exposes all credentials", async () => {
  const harness = setup({})
  const cleanup = await setupOpencodeGoUsage(harness.context)
  const registered = harness.registered()
  expect(registered?.definition.id).toBe("max10240.opencode-go-usage")
  const result = await registered!.handlers.accounts({}) as { accounts: AccountRef[] }
  expect(result.accounts).toEqual([
    { id: "cred_work", label: "Work", active: true },
    { id: "cred_personal", label: "Personal", active: false },
  ])
  await cleanup()
  expect(harness.disposed()).toBe(true)
})

test("master disable registers nothing; usage disable keeps session cost with empty usage", async () => {
  const off = setup({ enabled: false })
  const offCleanup = await setupOpencodeGoUsage(off.context)
  expect(off.registered()).toBeUndefined()
  await offCleanup()

  const noUsage = setup({ features: { opencodeGoUsage: false } })
  const noUsageCleanup = await setupOpencodeGoUsage(noUsage.context)
  expect(noUsage.registered()).toBeDefined()
  expect(await noUsage.registered()!.handlers.accounts({})).toEqual({ accounts: [] })
  expect(await noUsage.registered()!.handlers.list({})).toEqual({ accounts: [] })
  expect(await noUsage.registered()!.handlers.sessionCost({ sessionID: "ses_none" })).toMatchObject({ count: 0, allowance: 0 })
  expect(noUsage.hooks).toHaveLength(2)
  await noUsageCleanup()

  const noCost = setup({ features: { sessionCost: false } })
  const noCostCleanup = await setupOpencodeGoUsage(noCost.context)
  expect(noCost.hooks).toHaveLength(0)
  expect(await noCost.registered()!.handlers.sessionCost({ sessionID: "ses_none" })).toMatchObject({ count: 0 })
  await noCostCleanup()
})

test("accounts returns an empty list when the integration cannot be read", async () => {
  const harness = setup({})
  harness.context.integration.get = async () => {
    throw new Error("unavailable")
  }
  const cleanup = await setupOpencodeGoUsage(harness.context)
  expect(await harness.registered()!.handlers.accounts({})).toEqual({ accounts: [] })
  await cleanup()
})

test("captures gateway allowance from http.response hooks and cleans it on session deletion", async () => {
  const harness = setup({})
  const cleanup = await setupOpencodeGoUsage(harness.context)
  try {
    expect(harness.hooks.map((hook) => hook.name)).toEqual(["http.response", "http.response"])
    expect(harness.hooks.map((hook) => hook.options?.providerID)).toEqual(["opencode-go", "opencode"])
    const usage = { prompt_tokens: 1200, completion_tokens: 300, cost: 0, opencode: { billing_source: "go", list_cost: 0.00236933, allowance: 0.0014216 } }
    const body = `data: {"choices":[]}\n\ndata: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`
    const response = new Response(body, { headers: { "content-type": "text/event-stream" } })
    harness.hooks[0]!.callback({
      sessionID: "ses_cap",
      model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
      kind: "primary",
      request: new Request("https://opencode.ai/inference/go/openai/v1/chat/completions", { method: "POST" }),
      response,
    })
    // The real transport drains the original branch; the test must do the same
    // or the cloned branch can stall on a full tee buffer.
    await response.text()
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_cap" })).count === 1, "captured allowance was not stored")
    const totals = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_cap" })
    expect(totals.allowance).toBeCloseTo(0.0014216, 12)
    expect(totals.listCost).toBeCloseTo(0.00236933, 12)
    expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_other" })).toMatchObject({ count: 0, allowance: 0 })
    harness.releaseDeleted()
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_cap" })).count === 0, "deleted session totals were not removed")
    expect(harness.storageMap.has("session-cost:ses_cap")).toBe(false)
  } finally {
    await cleanup()
  }
})

test("lists usage through every credential without returning tokens", async () => {
  const harness = setup({})
  ;(harness.context.integration.connection as any).resolve = async (connection: any) => ({
    type: "oauth",
    access: `token-${connection.id}`,
    metadata: {
      orgID: connection.id === "cred_work" ? "org_work" : "org_personal",
      orgName: connection.label,
      server: "https://opencode.ai/console",
    },
  })
  const original = globalThis.fetch
  globalThis.fetch = (async (_input: string, init?: RequestInit) => {
    const org = new Headers(init?.headers).get("x-opencode-org-id")
    if (org !== "org_work") return new Response("Forbidden", { status: 403 })
    return Response.json({
      usage: {
        rolling: { status: "ok", percent: 42, resetsAt: "2026-11-13T18:00:00.000Z" },
        weekly: { status: "ok", percent: 18, resetsAt: "2026-11-17T00:00:00.000Z" },
        monthly: { status: "rate-limited", percent: 100, resetsAt: "2026-12-01T00:00:00.000Z" },
      },
    })
  }) as typeof fetch
  const cleanup = await setupOpencodeGoUsage(harness.context)
  try {
    const result = await harness.registered()!.handlers.list({}) as any
    expect(result.accounts.map((account: any) => [account.id, account.state])).toEqual([
      ["cred_work", "ok"],
      ["cred_personal", "not_subscribed"],
    ])
    expect(result.accounts[0].usage.monthly).toEqual({ percent: 100, limited: true, resetsAt: Date.parse("2026-12-01T00:00:00.000Z") })
    expect(JSON.stringify(result)).not.toContain("token-")
  } finally {
    globalThis.fetch = original
    await cleanup()
  }
})
