import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { gzipSync } from "node:zlib"
import type { Context } from "@opencode/plugin/promise/plugin"
import { waitUntil } from "../../../test/support/wait.js"
import { SessionCostStore } from "../src/cost-store.js"
import { resetHistoryReadStats, historyReadStats } from "../src/history.js"
import { setupOpencodeUsage } from "../src/index.js"

const GPT_PRICE = { input: 2, output: 8, cache: { read: 0.5, write: 2 } }
const GO_PRICE = { input: 0.15, output: 0.6, cache: { read: 0.003, write: 0 } }
const ZERO_EMPTY = {
  allowance: 0,
  allowanceCount: 0,
  listCost: 0,
  listCostCount: 0,
  liveCost: 0,
  liveCount: 0,
  estimated: 0,
  pendingCount: 0,
  firstCapturedAt: 0,
}

type Model = {
  id: string
  providerID: string
  cost: unknown[]
  name?: string
  family?: string
  modelID?: string
  type?: string
  limit?: { context?: number; output?: number }
}

function setup(
  options: Record<string, unknown>,
  shared?: { storageMap: Map<string, unknown>; state: ReturnType<typeof initial>["state"] },
) {
  const defaults = initial()
  const state = shared?.state ?? defaults.state
  const storageMap = shared?.storageMap ?? defaults.storageMap
  const counters = shared ? undefined : { gets: 0, sets: 0, removes: 0, scans: 0 }
  let registered:
    | {
        definition: any
        handlers: any
        events: Array<{ name: string; data: unknown }>
      }
    | undefined
  let disposed = false
  const hooks: Array<{ name: string; callback: any; options: any }> = []
  let transform: ((editor: unknown) => void) | undefined
  let modelListCalls = 0
  let transformRuns = 0
  type Queue = { items: unknown[]; wake?: (result: IteratorResult<unknown>) => void }
  const queues: Queue[] = []
  const emitEvent = (type: string, data: unknown, created = Date.now()) => {
    const event = { type, data, created }
    for (const queue of queues) {
      if (queue.wake) {
        const wake = queue.wake
        queue.wake = undefined
        wake({ done: false, value: event })
      } else queue.items.push(event)
    }
  }
  let releasedDeleted = false

  const editor = () => ({
    list: () => state.editorLiveModels ?? state.liveModels,
    provider: {
      list: () => [
        {
          provider: { id: "providers" },
          models: new Map(state.rawModels.map((model) => [model.id, model])),
        },
      ],
    },
  })
  const context = {
    options,
    rpc: {
      register: async (definition: any, handlers: unknown) => {
        registered = { definition, handlers, events: [] }
        return {
          dispose: async () => {
            disposed = true
          },
          events: {
            emit: async (name: string, data: unknown) => {
              registered?.events.push({ name, data })
            },
          },
        }
      },
    },
    storage: {
      get: async (key: string) => {
        if (counters) counters.gets++
        return storageMap.get(key)
      },
      set: async (key: string, value: unknown) => {
        if (counters) counters.sets++
        storageMap.set(key, value)
      },
      remove: async (key: string) => {
        if (counters) counters.removes++
        storageMap.delete(key)
      },
      scan: async (options: { prefix: string; after?: string; limit?: number }) => {
        if (counters) counters.scans++
        const keys = [...storageMap.keys()]
          .filter((key) => key.startsWith(options.prefix) && (options.after === undefined || key > options.after))
          .sort()
        const limit = options.limit ?? 1000
        const page = keys.slice(0, limit)
        return {
          entries: page.map((key) => ({ key, value: storageMap.get(key) })),
          ...(keys.length > limit ? { next: page.at(-1) } : {}),
        }
      },
    },
    session: {
      hook: async (name: string, callback: unknown, options?: unknown) => {
        hooks.push({ name, callback, options })
        return { dispose: async () => {} }
      },
      get: async () => state.sessionInfo,
    },
    model: {
      list: async () => {
        modelListCalls++
        return { data: state.liveModels }
      },
      reload: async () => {
        transformRuns++
        transform?.(editor())
      },
      transform: async (callback: (editor: unknown) => void) => {
        transform = callback
        transformRuns++
        callback(editor())
        return { dispose: async () => {} }
      },
    },
    event: {
      subscribe: () => ({
        [Symbol.asyncIterator]: () => {
          const queue: Queue = { items: [] }
          queues.push(queue)
          return {
            next: () =>
              queue.items.length > 0
                ? Promise.resolve({ done: false as const, value: queue.items.shift() })
                : new Promise((resolve) => { queue.wake = resolve }),
            return: async () => {
              const index = queues.indexOf(queue)
              if (index >= 0) queues.splice(index, 1)
              return { done: true as const, value: undefined }
            },
          }
        },
      }),
    },
  } as unknown as Context
  return {
    context,
    registered: () => registered,
    disposed: () => disposed,
    hooks,
    storageMap,
    state,
    counters: () => ({ ...counters! }),
    resetScans: () => {
      if (counters) counters.scans = 0
    },
    modelListCalls: () => modelListCalls,
    transformRuns: () => transformRuns,
    rerunTransform: () => {
      transformRuns++
      transform?.(editor())
    },
    emitEvent,
    queues: () => queues.length,
    releaseDeleted: () => {
      if (releasedDeleted) return
      releasedDeleted = true
      emitEvent("session.deleted", { sessionID: "ses_cap" })
    },
  }
}

function initial() {
  const state = {
    rawModels: [
      { id: "gpt", providerID: "openai", cost: [GPT_PRICE] },
      { id: "go-model", providerID: "opencode-go", cost: [GO_PRICE] },
    ] as Model[],
    liveModels: [
      { id: "gpt", providerID: "openai", cost: [] },
      { id: "go-model", providerID: "opencode-go", cost: [GO_PRICE] },
    ] as Model[],
    sessionInfo: {} as Record<string, unknown>,
    editorLiveModels: undefined as Model[] | undefined,
  }
  return { state, storageMap: new Map<string, unknown>() }
}

const liveUsage = { input: 750, output: 60, reasoning: 40, cache: { read: 200, write: 50 } }
const secondLiveUsage = { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } }

function startStep(harness: ReturnType<typeof setup>, sessionID: string, messageID: string, created: number, model = { providerID: "openai", id: "gpt" }) {
  harness.emitEvent("session.step.started", { sessionID, assistantMessageID: messageID, agent: "build", model, started: created }, created)
}

function endStep(
  harness: ReturnType<typeof setup>,
  sessionID: string,
  messageID: string,
  created: number,
  usage: typeof liveUsage | typeof secondLiveUsage = liveUsage,
  type: "session.step.ended" | "session.step.failed" = "session.step.ended",
) {
  harness.emitEvent(type, { sessionID, assistantMessageID: messageID, cost: 0, tokens: usage }, created)
}

async function schema() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opencode-usage-sql-"))
  const dbPath = path.join(dir, "test.db")
  const db = new Database(dbPath, { create: true })
  db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL)")
  db.run("CREATE TABLE kv (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, time_updated INTEGER NOT NULL)")
  return { dir, dbPath, db }
}

const tokens = { input: 5_000, output: 500, reasoning: 0, cache: { read: 0, write: 0 } }

test("registers RPC and changed event by default; unknown sessions return isolated zeros", async () => {
  const harness = setup({})
  const cleanup = await setupOpencodeUsage(harness.context)
  expect(harness.registered()?.definition.id).toBe("max10240.opencode-usage")
  expect(harness.registered()?.definition.events.changed).toBeDefined()
  expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_none" })).toEqual(ZERO_EMPTY)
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

test("Go captures keep quota from allowance, never turn list_cost into quota, and notify completion", async () => {
  const harness = setup({})
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    expect(harness.hooks.map((hook) => hook.name)).toEqual(["http.response", "experimental.ws.receive"])
    expect(harness.hooks[0]!.options?.providerID).toBeUndefined()
    const usage = { prompt_tokens: 1200, completion_tokens: 300, cost: 0, opencode: { billing_source: "go", list_cost: 0.00236933, allowance: 0.0014216 } }
    const response = new Response("data: " + JSON.stringify({ choices: [], usage }) + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
    harness.hooks[0]!.callback({
      sessionID: "ses_cap",
      model: { providerID: "opencode-go", id: "go-model" },
      kind: "primary",
      request: new Request("https://opencode.ai/inference/go/openai/v1/chat/completions", { method: "POST" }),
      response,
    })
    await response.text()
    await waitUntil(async () => harness.registered()!.events.some((event) => event.name === "changed"), "Go capture did not emit changed")
    expect(harness.registered()!.events.at(-1)).toEqual({ name: "changed", data: { sessionID: "ses_cap" } })
    expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_cap" })).toMatchObject({
      allowance: 0.0014216,
      allowanceCount: 1,
      listCost: 0,
      listCostCount: 0,
      liveCost: 0,
      estimated: 0,
    })
    expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_other" })).toEqual(ZERO_EMPTY)
    // A legacy/custom Console endpoint with provider ref opencode-go still captures quota.
    const customUsage = { cost: 0, opencode: { billing_source: "go", list_cost: 0.007, allowance: 0.001 } }
    const custom = new Response("data: " + JSON.stringify({ usage: customUsage }) + "\n\n", { headers: { "content-type": "text/event-stream" } })
    harness.hooks[0]!.callback({ sessionID: "ses_cap", model: { providerID: "opencode-go", id: "go-model" }, kind: "title", request: new Request("https://console.example.com/inference/go/openai/v1/chat/completions"), response: custom })
    await custom.text()
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_cap" })).allowanceCount === 2, "custom Console capture missing")
    // Direct non-gateway canonical request is ignored.
    const direct = new Response("data: " + JSON.stringify({ usage: customUsage }) + "\n\n", { headers: { "content-type": "text/event-stream" } })
    harness.hooks[0]!.callback({ sessionID: "ses_cap", model: { providerID: "deepseek", id: "go-model" }, kind: "primary", request: new Request("https://api.deepseek.com/v1/chat/completions"), response: direct })
    await direct.text()
    // Missing allowance is a separately labelled list-price fallback, never added to quota.
    const listOnly = new Response("data: " + JSON.stringify({ usage: { cost: 0, opencode: { billing_source: "go", list_cost: 0.02 } } }) + "\n\n", { headers: { "content-type": "text/event-stream" } })
    harness.hooks[0]!.callback({ sessionID: "ses_cap", model: { providerID: "opencode-go", id: "go-model" }, kind: "primary", request: new Request("https://opencode.ai/zen/go/v1/chat/completions"), response: listOnly })
    await listOnly.text()
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_cap" })).listCostCount === 1, "list-only fallback missing")
    const capturedHttp = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_cap" })
    expect(capturedHttp.allowance).toBeCloseTo(0.0024216, 12)
    expect(capturedHttp).toMatchObject({ allowanceCount: 2, listCost: 0.02, listCostCount: 1 })
    // WebSocket transport bypasses http.response; the inbound frame carries the same Go block.
    const wsHook = harness.hooks.find((hook) => hook.name === "experimental.ws.receive")!
    const wsFrame = JSON.stringify({
      type: "response.completed",
      response: {
        usage: {
          input_tokens: 733,
          output_tokens: 3,
          cost: 0,
          opencode: { billing_source: "go", list_cost: 0.00011175, allowance: 0.00006705 },
        },
      },
    })
    wsHook.callback({ sessionID: "ses_cap", model: { providerID: "opencode-go", id: "go-model" }, kind: "primary", frame: wsFrame })
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_cap" })).allowanceCount === 3, "WebSocket Go capture missing")
    expect(wsFrame).toContain("response.completed")
    expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_cap" })).toMatchObject({ allowanceCount: 3, listCost: 0.02, listCostCount: 1 })
    expect((await harness.registered()!.handlers.sessionCost({ sessionID: "ses_cap" })).allowance).toBeCloseTo(0.00248865, 12)
    // Non-gateway providers, malformed frames and non-Go billing sources never add quota.
    wsHook.callback({ sessionID: "ses_cap", model: { providerID: "openai", id: "gpt" }, kind: "primary", frame: wsFrame })
    wsHook.callback({ sessionID: "ses_cap", model: { providerID: "opencode-go", id: "go-model" }, kind: "primary", frame: "not json" })
    wsHook.callback({
      sessionID: "ses_cap",
      model: { providerID: "opencode-go", id: "go-model" },
      kind: "primary",
      frame: JSON.stringify({ response: { usage: { cost: 0, opencode: { billing_source: "balance", allowance: 0.5 } } } }),
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_cap" })).toMatchObject({ allowanceCount: 3, listCost: 0.02, listCostCount: 1 })
    const captured = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_cap" })
    harness.releaseDeleted()
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_cap" })).allowanceCount === 0, "deleted session totals were not removed")
    expect(harness.storageMap.has("session-cost:ses_cap")).toBe(false)
  } finally {
    await cleanup()
  }
})

test("historical ChatGPT backfill is incremental, unchanged refresh writes nothing, and unknown rows do not block", async () => {
  const sql = await schema()
  const insert = (id: string, seq: number, providerID: string, modelID: string, created: number, completed: number) =>
    sql.db.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", [id, "ses_hist", seq, "assistant", created, JSON.stringify({ model: { providerID, id: modelID }, cost: 0, tokens, time: { created, completed } })])
  try {
    insert("m1", 1, "openai", "gpt", 1_000, 1_010)
    insert("m2", 2, "openai", "gpt", 2_000, 2_010)
    insert("unknown", 3, "custom", "gone", 3_000, 3_010)
    sql.db.close()
    const harness = setup({ dbPath: sql.dbPath })
    const cleanup = await setupOpencodeUsage(harness.context)
    try {
      await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
      const first = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_hist" })
      expect(first.estimated).toBeCloseTo(0.028, 12)
      expect(first.liveCost).toBe(0)
      // Baseline: immutable history detail chunk + bounded totals.
      expect(harness.counters().sets).toBe(2)
      const again = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_hist" })
      expect(again.estimated).toBeCloseTo(0.028, 12)
      expect(harness.counters().sets).toBe(2)
      const db2 = new Database(sql.dbPath, { create: true })
      db2.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", ["m4", "ses_hist", 4, "assistant", 4_000, JSON.stringify({ model: { providerID: "openai", id: "gpt" }, cost: 0, tokens, time: { created: 4_000, completed: 4_010 } })])
      db2.close()
      // Official lifecycle event marks history dirty and establishes the live boundary after old rows.
      startStep(harness, "ses_hist", "future-live", Date.now())
      await waitUntil(async () => (((await harness.storageMap.get("session-cost:ses_hist")) as { liveSince?: number } | undefined)?.liveSince ?? 0) > 4_010, "live boundary was not persisted")
      const second = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_hist" })
      expect(second.estimated).toBeCloseTo(0.042, 12)
      expect(second.liveCost).toBe(0)
      expect(harness.counters().sets).toBe(5) // baseline + boundary + appended detail chunk + totals
      // A later official refresh with no new terminal rows never rewrites KV.
      await harness.registered()!.handlers.sessionCost({ sessionID: "ses_hist" })
      expect(harness.counters().sets).toBe(5)
    } finally {
      await cleanup()
    }
  } finally {
    await rm(sql.dir, { recursive: true, force: true })
  }
})

test("API-priced/free rows are never backfilled; only an explicit zeroed live subscription is priced from host raw catalog", async () => {
  const sql = await schema()
  sql.db.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", ["api", "ses_sub", 1, "assistant", 1_000, JSON.stringify({ model: { providerID: "openai", id: "gpt" }, cost: 0, tokens, time: { created: 1_000, completed: 1_010 } })])
  sql.db.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", ["free", "ses_sub", 2, "assistant", 2_000, JSON.stringify({ model: { providerID: "opencode", id: "free" }, cost: 0, tokens, time: { created: 2_000, completed: 2_010 } })])
  sql.db.close()
  const api = setup({ dbPath: sql.dbPath })
  api.state.liveModels[0]!.cost = [GPT_PRICE]
  const cleanup = await setupOpencodeUsage(api.context)
  const subscription = setup({ dbPath: sql.dbPath })
  const cleanupSub = await setupOpencodeUsage(subscription.context)
  try {
    expect(await api.registered()!.handlers.sessionCost({ sessionID: "ses_sub" })).toMatchObject({ estimated: 0, liveCost: 0 })
    // Fresh store, same persisted rows: only the explicitly zeroed live subscription model is eligible.
    expect(await subscription.registered()!.handlers.sessionCost({ sessionID: "ses_sub" })).toMatchObject({ estimated: 0.014, liveCost: 0 })
  } finally {
    await cleanupSub()
    await cleanup()
    await rm(sql.dir, { recursive: true, force: true })
  }
})

test("mid-session install: HTTP hook bypassed by official events, HTTP subscription hook is not double counted, boundary/restart persist", async () => {
  const sql = await schema()
  sql.db.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", ["old", "ses_mix", 1, "assistant", 1_000, JSON.stringify({ model: { providerID: "openai", id: "gpt" }, cost: 0, tokens, time: { created: 1_000, completed: 1_010 } })])
  sql.db.close()
  const sharedStorage = { storageMap: new Map<string, unknown>(), state: initial().state }
  const first = setup({ dbPath: sql.dbPath }, sharedStorage)
  const cleanup = await setupOpencodeUsage(first.context)
  let cleanup2: (() => Promise<void>) | undefined
  try {
    await waitUntil(async () => first.queues() > 0, "server event subscriber did not start")
    // Footer opened before any new request: only historical row exists.
    expect(await first.registered()!.handlers.sessionCost({ sessionID: "ses_mix" })).toMatchObject({ estimated: 0.014, liveCost: 0 })
    // A subscription-shaped HTTP response still goes through the HTTP hook, but the hook only
    // owns Go quota. Pricing comes from official step events, so HTTP/WS cannot double count.
    const raw = new Response("data: " + JSON.stringify({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100 } }) + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
    first.hooks[0]!.callback({ sessionID: "ses_mix", model: { providerID: "openai", id: "gpt" }, kind: "primary", request: new Request("https://chatgpt.com/backend-api/codex/responses"), response: raw })
    await raw.text()

    // Official event path works identically over HTTP and WS. Boundary is at step.started.
    startStep(first, "ses_mix", "live-row", 50_000)
    await waitUntil(async () => ((await first.storageMap.get("session-cost:ses_mix")) as { liveSince?: number } | undefined)?.liveSince === 50_000, "step.started did not persist live boundary")
    // Official persisted the assistant row before step.ended is delivered; no HTTP/Ws details are needed.
    const db2 = new Database(sql.dbPath, { create: true })
    db2.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", ["live-row", "ses_mix", 2, "assistant", 50_000, JSON.stringify({ model: { providerID: "openai", id: "gpt" }, cost: 0, tokens: liveUsage, time: { created: 50_000, completed: 50_100 } })])
    db2.close()
    endStep(first, "ses_mix", "live-row", 50_100)
    await waitUntil(async () => (await first.registered()!.handlers.sessionCost({ sessionID: "ses_mix" })).liveCount === 1, "live official step cost was not stored")
    const mixed = await first.registered()!.handlers.sessionCost({ sessionID: "ses_mix" })
    // Catalog price GPT_PRICE on official normalized billed tokens: ((750*2)+(60+40)*8+(200*0.5)+(50*2))/1e6 = 0.0025.
    expect(mixed.liveCost).toBeCloseTo(0.0025, 12)
    expect(mixed.liveCount).toBe(1)
    expect(mixed.estimated).toBeCloseTo(0.014, 12) // only historical row; live row is not estimated again
    expect(mixed.allowance).toBe(0)
    expect(mixed.listCost).toBe(0)
    expect(first.registered()!.events.filter((event) => event.name === "changed").at(-1)).toEqual({ name: "changed", data: { sessionID: "ses_mix" } })
    await cleanup()

    // Restart with a new server store reading the same durable KV and DB.
    const second = setup({ dbPath: sql.dbPath }, sharedStorage)
    cleanup2 = await setupOpencodeUsage(second.context)
    await waitUntil(async () => second.queues() > 0, "restarted server event subscriber did not start")
    const afterRestart = await second.registered()!.handlers.sessionCost({ sessionID: "ses_mix" })
    expect(afterRestart.liveCost).toBeCloseTo(0.0025, 12)
    expect(afterRestart.estimated).toBeCloseTo(0.014, 12)
    expect((await second.storageMap.get("session-cost:ses_mix") as { liveSince: number }).liveSince).toBe(50_000)

    // Duplicate terminal report after restart is deduplicated by persisted assistant message ID.
    endStep(second, "ses_mix", "live-row", 50_101)
    // A second new live step with original event shape adds only itself.
    startStep(second, "ses_mix", "second-row", 60_000)
    endStep(second, "ses_mix", "second-row", 60_100, secondLiveUsage)
    await waitUntil(async () => (await second.registered()!.handlers.sessionCost({ sessionID: "ses_mix" })).liveCount === 2, "second live step was not counted")
    const final = await second.registered()!.handlers.sessionCost({ sessionID: "ses_mix" })
    expect(final.liveCost).toBeCloseTo(0.0025 + (100 * 2 + 10 * 8) / 1_000_000, 12)
    expect(final.liveCount).toBe(2)
    expect(final.estimated).toBeCloseTo(0.014, 12)
    expect(second.registered()!.events.filter((event) => event.name === "changed")).toHaveLength(1)
  } finally {
    await cleanup2?.()
    await rm(sql.dir, { recursive: true, force: true })
  }
})

test("official events during no TUI and restart-without-started fallback price once without EST", async () => {
  const sql = await schema()
  sql.db.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", ["old", "ses_cold", 1, "assistant", 1_000, JSON.stringify({ model: { providerID: "openai", id: "gpt" }, cost: 0, tokens, time: { created: 1_000, completed: 1_010 } })])
  sql.db.close()
  const sharedStorage = { storageMap: new Map<string, unknown>(), state: initial().state }
  const first = setup({ dbPath: sql.dbPath }, sharedStorage)
  const cleanup = await setupOpencodeUsage(first.context)
  let cleanup2: (() => Promise<void>) | undefined
  try {
    await waitUntil(async () => first.queues() > 0, "event subscriber did not start")
    startStep(first, "ses_cold", "live-row", 70_000)
    const db2 = new Database(sql.dbPath, { create: true })
    db2.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", ["live-row", "ses_cold", 2, "assistant", 70_000, JSON.stringify({ model: { providerID: "openai", id: "gpt" }, cost: 0, tokens: liveUsage, time: { created: 70_000, completed: 70_100 } })])
    db2.close()
    endStep(first, "ses_cold", "live-row", 70_100)
    await waitUntil(async () => ((await first.storageMap.get("session-cost:ses_cold")) as { liveCount?: number } | undefined)?.liveCount === 1, "live cost not persisted without RPC")
    // Cold first RPC happens only after the live step and never treats the new row as history.
    const firstOpen = await first.registered()!.handlers.sessionCost({ sessionID: "ses_cold" })
    expect(firstOpen.liveCost).toBeCloseTo(0.0025, 12)
    expect(firstOpen).toMatchObject({ liveCount: 1 })
    expect(firstOpen.estimated).toBeCloseTo(0.014, 12)
    await cleanup()

    // Restart loses the in-memory started map. A failed/ended event with usage recovers the model from the durable row.
    const second = setup({ dbPath: sql.dbPath }, sharedStorage)
    cleanup2 = await setupOpencodeUsage(second.context)
    await waitUntil(async () => second.queues() > 0, "restarted event subscriber did not start")
    const db3 = new Database(sql.dbPath, { create: true })
    db3.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", ["recovered-row", "ses_cold", 3, "assistant", 71_000, JSON.stringify({ model: { providerID: "openai", id: "gpt" }, cost: 0, tokens: secondLiveUsage, time: { created: 71_000, completed: 71_100 } })])
    db3.close()
    endStep(second, "ses_cold", "recovered-row", 71_100, secondLiveUsage, "session.step.failed")
    await waitUntil(async () => (await second.registered()!.handlers.sessionCost({ sessionID: "ses_cold" })).liveCount === 2, "restart terminal fallback did not price from durable row")
    const final = await second.registered()!.handlers.sessionCost({ sessionID: "ses_cold" })
    expect(final.liveCost).toBeCloseTo(0.0025 + (100 * 2 + 10 * 8) / 1_000_000, 12)
    expect(final.liveCount).toBe(2)
    expect(final.estimated).toBeCloseTo(0.014, 12)
  } finally {
    await cleanup2?.()
    await rm(sql.dir, { recursive: true, force: true })
  }
})

test("Go sessions are never duplicated by history estimates and steady RPCs avoid KV writes", async () => {
  const sql = await schema()
  sql.db.close()
  const harness = setup({ dbPath: sql.dbPath })
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_go" })).toEqual(ZERO_EMPTY)
    expect(harness.counters().sets).toBe(0) // no history rows estimated, no empty write
    for (let index = 0; index < 2; index++) {
      const res = new Response("data: " + JSON.stringify({ usage: { prompt_tokens: 1200, completion_tokens: 300, cost: 0, opencode: { billing_source: "go", list_cost: 0.02, allowance: 0.01 } } }) + "\n\n", { headers: { "content-type": "text/event-stream" } })
      harness.hooks[0]!.callback({ sessionID: "ses_go", model: { providerID: "opencode-go", id: "go-model" }, kind: "primary", request: new Request("https://opencode.ai/inference/go/openai/v1/chat/completions"), response: res })
      await res.text()
      await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_go" })).allowanceCount === index + 1, "Go capture missing")
    }
    const writes = harness.counters().sets
    expect(writes).toBe(2)
    for (let index = 0; index < 3; index++) {
      const totals = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_go" })
      expect(totals).toMatchObject({ allowance: 0.02, allowanceCount: 2, listCost: 0, liveCost: 0, estimated: 0 })
    }
    expect(harness.counters().sets).toBe(writes)
  } finally {
    await cleanup()
    await rm(sql.dir, { recursive: true, force: true })
  }
})

test("fork child excludes copied history by official creation time and includes only its own new rows/children", async () => {
  const sql = await schema()
  const insert = (sessionID: string, id: string, seq: number, completed: number) =>
    sql.db.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", [id, sessionID, seq, "assistant", completed - 10, JSON.stringify({ model: { providerID: "openai", id: "gpt" }, cost: 0, tokens, time: { created: completed - 10, completed } })])
  insert("ses_child", "copied", 1, 1_010)
  insert("ses_child", "own", 2, 5_010)
  sql.db.close()
  const harness = setup({ dbPath: sql.dbPath })
  harness.state.sessionInfo = { id: "ses_child", fork: { sessionID: "ses_parent", boundary: { type: "through", messageID: "parent-message-id" } }, time: { created: 5_000 } }
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    const child = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_child" })
    expect(child.estimated).toBeCloseTo(0.014, 12) // own row only, copied older row excluded
    expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_parent" })).toEqual(ZERO_EMPTY)
    const rootHarness = setup({ dbPath: sql.dbPath })
    const rootCleanup = await setupOpencodeUsage(rootHarness.context)
    try {
      expect((await rootHarness.registered()!.handlers.sessionCost({ sessionID: "ses_child" })).estimated).toBeCloseTo(0.028, 12)
    } finally {
      await rootCleanup()
    }
  } finally {
    await cleanup()
    await rm(sql.dir, { recursive: true, force: true })
  }
})

test("same-seq running assistant and compaction rows are not marked done; completion at that seq is priced once", async () => {
  const sql = await schema()
  try {
    const db = sql.db
    db.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", ["running", "ses_seq", 1, "assistant", 1_000, JSON.stringify({ model: { providerID: "openai", id: "gpt" }, tokens: { input: 0, output: 0 }, time: { created: 1_000 } })])
    db.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", ["comp", "ses_seq", 2, "compaction", 2_000, JSON.stringify({ status: "running", model: { providerID: "openai", id: "gpt" }, tokens })])
    const harness = setup({ dbPath: sql.dbPath })
    harness.state.sessionInfo = {}
    const cleanup = await setupOpencodeUsage(harness.context)
    try {
      expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_seq" })).toMatchObject({ estimated: 0, liveCost: 0 })
      const completedData = JSON.stringify({ model: { providerID: "openai", id: "gpt" }, cost: 0, tokens, time: { created: 1_000, completed: 1_500 } })
      db.run("UPDATE session_message SET data = ? WHERE id = ?", [completedData, "running"])
      harness.emitEvent("session.step.failed", { sessionID: "ses_seq", assistantMessageID: "dirty-1" }, Date.now())
      await new Promise<void>((resolve) => setImmediate(resolve))
      const afterAssistant = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_seq" })
      expect(afterAssistant.estimated).toBeCloseTo(0.014, 12)
      const compactionData = JSON.stringify({ type: "compaction", status: "completed", model: { providerID: "openai", id: "gpt" }, cost: 0, tokens, time: { created: 2_000, completed: 2_500 } })
      db.run("UPDATE session_message SET data = ? WHERE id = ?", [compactionData, "comp"])
      harness.emitEvent("session.step.failed", { sessionID: "ses_seq", assistantMessageID: "dirty-2" }, Date.now())
      await new Promise<void>((resolve) => setImmediate(resolve))
      const afterCompaction = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_seq" })
      expect(afterCompaction.estimated).toBeCloseTo(0.028, 12)
    } finally {
      await cleanup()
      db.close()
    }
  } finally {
    await rm(sql.dir, { recursive: true, force: true })
  }
})


test("10000-row Go history: repeated RPC does not re-query, one new step reads only the delta", async () => {
  const sql = await schema()
  const insert = sql.db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)")
  sql.db.run("BEGIN")
  for (let seq = 1; seq <= 10_000; seq++) {
    insert.run("go_" + seq, "ses_long", seq, "assistant", seq * 1_000, JSON.stringify({ model: { providerID: "opencode-go", id: "go-model" }, cost: 0, tokens, time: { created: seq * 1_000, completed: seq * 1_000 + 10 } }))
  }
  sql.db.run("COMMIT")
  const harness = setup({ dbPath: sql.dbPath })
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
    resetHistoryReadStats()
    const first = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_long" })
    expect(first).toMatchObject({ allowance: 0, liveCost: 0, estimated: 0 })
    expect(historyReadStats).toMatchObject({ rowsQueries: 1, rowsReturned: 10_000, modelQueries: 0 })
    expect(harness.counters().sets).toBe(1)
    for (let index = 0; index < 50; index++) {
      expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_long" })).toMatchObject({ allowance: 0, liveCost: 0, estimated: 0 })
    }
    expect(historyReadStats).toMatchObject({ rowsQueries: 1, rowsReturned: 10_000 })
    expect(harness.counters().sets).toBe(1)

    // One new Go step: official started event dirties history; only the single new terminal row is read.
    sql.db.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", ["go_10001", "ses_long", 10_001, "assistant", 10_001_000, JSON.stringify({ model: { providerID: "opencode-go", id: "go-model" }, cost: 0, tokens, time: { created: 10_001_000, completed: 10_001_010 } })])
    startStep(harness, "ses_long", "go_10001", 10_001_000, { providerID: "opencode-go", id: "go-model" })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_long" })).toMatchObject({ allowance: 0, liveCost: 0, estimated: 0 })
    expect(historyReadStats).toMatchObject({ rowsQueries: 2, rowsReturned: 10_001, modelQueries: 0 })
    expect(harness.counters().sets).toBe(2)
    for (let index = 0; index < 10; index++) await harness.registered()!.handlers.sessionCost({ sessionID: "ses_long" })
    expect(historyReadStats).toMatchObject({ rowsQueries: 2, rowsReturned: 10_001 })
    expect(harness.counters().sets).toBe(2)
  } finally {
    await cleanup()
    sql.db.close()
    await rm(sql.dir, { recursive: true, force: true })
  }
})


test("subscription catalog model.list is lazy per transform generation and shared across steps", async () => {
  const harness = setup({})
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
    // Transform registration + initial reload only prepare raw inputs; no full catalog list yet.
    expect(harness.transformRuns()).toBeGreaterThanOrEqual(2)
    expect(harness.modelListCalls()).toBe(0)

    startStep(harness, "ses_catalog", "m1", 1_000)
    endStep(harness, "ses_catalog", "m1", 1_010)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_catalog" })).liveCount === 1, "first live step was not priced")
    expect(harness.modelListCalls()).toBe(1)

    // Further started/ended events and RPC reads reuse the current generation snapshot.
    for (let index = 2; index <= 4; index++) {
      startStep(harness, "ses_catalog", "m" + index, index * 1_000)
      endStep(harness, "ses_catalog", "m" + index, index * 1_000 + 10)
      await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_catalog" })).liveCount === index, "live step " + index + " was not priced")
    }
    await harness.registered()!.handlers.sessionCost({ sessionID: "ses_catalog" })
    expect(harness.modelListCalls()).toBe(1)

    // A transform rebuild/reload invalidates the cached final catalog; the next pricing read loads it lazily once.
    harness.rerunTransform()
    expect(harness.modelListCalls()).toBe(1)
    startStep(harness, "ses_catalog", "m5", 5_000)
    await waitUntil(() => harness.modelListCalls() === 2, "transform invalidation did not reload final catalog")
    endStep(harness, "ses_catalog", "m5", 5_010)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_catalog" })).liveCount === 5, "step after reload was not priced")
    expect(harness.modelListCalls()).toBe(2)

    await harness.context.model.reload?.()
    startStep(harness, "ses_catalog", "m6", 6_000)
    endStep(harness, "ses_catalog", "m6", 6_010)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_catalog" })).liveCount === 6, "step after model.reload was not priced")
    expect(harness.modelListCalls()).toBe(3)
  } finally {
    await cleanup()
  }
})

test("concurrent catalog reads share one in-flight model.list call", async () => {
  const sql = await schema()
  sql.db.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", ["old", "ses_overlap", 1, "assistant", 1_000, JSON.stringify({ model: { providerID: "openai", id: "gpt" }, cost: 0, tokens, time: { created: 1_000, completed: 1_010 } })])
  sql.db.close()
  const harness = setup({ dbPath: sql.dbPath })
  const originalList = harness.context.model.list.bind(harness.context.model)
  const gate = Promise.withResolvers<void>()
  let listAttempts = 0
  let rpcEntered = false
  harness.context.model.list = async () => {
    listAttempts++
    await gate.promise
    return originalList()
  }
  const originalSessionGet = harness.context.session.get.bind(harness.context.session)
  harness.context.session.get = async (input: unknown) => {
    rpcEntered = true
    return originalSessionGet(input as Parameters<typeof originalSessionGet>[0])
  }
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
    startStep(harness, "ses_catalog", "overlap-step", 1_000)
    await waitUntil(() => listAttempts === 1, "live started step did not request catalog")
    const rpcPromise = harness.registered()!.handlers.sessionCost({ sessionID: "ses_overlap" })
    await waitUntil(() => rpcEntered, "historical RPC did not reach catalog pricing")
    await Promise.resolve()
    expect(listAttempts).toBe(1)
    expect(harness.modelListCalls()).toBe(0)
    gate.resolve()
    await rpcPromise
    endStep(harness, "ses_catalog", "overlap-step", 1_010)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_catalog" })).liveCount === 1, "overlap step was not priced")
    expect(listAttempts).toBe(1)
    expect(harness.modelListCalls()).toBe(1)
  } finally {
    await cleanup()
    await rm(sql.dir, { recursive: true, force: true })
  }
})

test("a single event's store failure does not stop the official event loop", async () => {
  const harness = setup({})
  const originalAddLive = SessionCostStore.prototype.addLive
  let failures = 0
  SessionCostStore.prototype.addLive = async function (...args: Parameters<typeof originalAddLive>) {
    if (failures === 0) {
      failures++
      throw new Error("simulated storage failure")
    }
    return originalAddLive.apply(this, args)
  }
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
    startStep(harness, "ses_fail", "failed-step", 1_000)
    endStep(harness, "ses_fail", "failed-step", 1_010)
    await waitUntil(() => failures === 1, "injected store failure was not triggered")
    startStep(harness, "ses_fail", "next-step", 2_000)
    endStep(harness, "ses_fail", "next-step", 2_010)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_fail" })).liveCount === 1, "event loop stopped after a single event error")
    const after = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_fail" })
    expect(after.liveCost).toBeCloseTo(0.0025, 12)
    expect(harness.registered()!.events.filter((event) => event.name === "changed")).toHaveLength(1)
  } finally {
    SessionCostStore.prototype.addLive = originalAddLive
    await cleanup()
  }
})


function googleCatalogV2(input = 2, output = 8, read = 0.2, write = 0.5) {
  return {
    google: {
      id: "google",
      name: "Google",
      env: ["GEMINI_API_KEY"],
      models: {
        "gemini-helium": {
          id: "gemini-helium",
          type: "chat",
          name: "Gemini Helium",
          family: "gemini",
          release_date: "2026-01-01",
          modalities: { input: ["text"], output: ["text"] },
          capabilities: { tools: { supported: true }, reasoning: { supported: false } },
          limit: { context: 1_000_000, output: 65_536 },
          cost: { text: { input: { price: input, cache: { read, write } }, output: { price: output } } },
          api: {},
        },
      },
    },
  }
}

test("Google AI Plan missing price persists pending, settles when the local catalog file appears, freezes detail, and stays idempotent across restart", async () => {
  const sql = await schema()
  sql.db.close()
  const dir = await mkdtemp(path.join(os.tmpdir(), "opencode-models-late-"))
  const file = path.join(dir, "models.json")
  const previous = process.env.OPENCODE_MODELS_PATH
  process.env.OPENCODE_MODELS_PATH = file
  let cleanup: (() => Promise<void>) | undefined
  let cleanup2: (() => Promise<void>) | undefined
  try {
    const harness = setup({ dbPath: sql.dbPath })
    harness.state.rawModels.push({
      id: "gemini-helium",
      providerID: "google",
      cost: [],
      name: "Gemini Helium",
      family: "gemini",
      limit: { context: 1_000_000, output: 65_536 },
    })
    harness.state.liveModels.push({
      id: "gemini-helium",
      providerID: "google-ai-plan",
      cost: [],
      name: "Gemini Helium",
      family: "gemini",
      limit: { context: 1_000_000, output: 65_536 },
    })
    cleanup = await setupOpencodeUsage(harness.context)
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")

    startStep(harness, "ses_plan", "plan-step-1", 1_000, { providerID: "google-ai-plan", id: "gemini-helium" })
    endStep(harness, "ses_plan", "plan-step-1", 1_010, liveUsage)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_plan" })).pendingCount === 1, "missing-price plan step did not enter pending")
    const waiting = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_plan" })
    expect(waiting).toMatchObject({ allowance: 0, liveCost: 0, liveCount: 0, estimated: 0, pendingCount: 1 })
    expect(harness.registered()!.events.some((event) => event.name === "changed" && (event.data as { sessionID: string }).sessionID === "ses_plan")).toBe(true)
    const pendingKey = [...harness.storageMap.keys()].find((key) => key.startsWith("session-pending:ses_plan:live:"))!
    expect(pendingKey).toBeDefined()
    expect(harness.storageMap.get(pendingKey)).toMatchObject({
      v: 4,
      source: "live",
      stepID: "plan-step-1",
      state: "pending",
      model: { providerID: "google-ai-plan", id: "gemini-helium" },
      tokens: { input: 750, output: 100, cacheRead: 200, cacheWrite: 50 },
    })

    // The file appears later; fs.watch triggers settlement without another RPC/message.
    await writeFile(file, JSON.stringify(googleCatalogV2()))
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_plan" })).pendingCount === 0, "file appearance did not settle pending plan step")
    const settled = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_plan" })
    expect(settled.liveCost).toBeCloseTo(0.002365, 12) // (750*2 + 100*8 + 200*0.2 + 50*0.5) / 1e6
    expect(settled).toMatchObject({ liveCount: 1, pendingCount: 0, estimated: 0 })
    const settledChanges = harness.registered()!.events.filter((event) => event.name === "changed").length
    expect(settledChanges).toBeGreaterThanOrEqual(2)
    const detail = harness.storageMap.get("session-step:ses_plan:plan-step-1") as Record<string, unknown>
    expect(detail).toMatchObject({ v: 4, source: "live", state: "settled", amount: 0.002365 })
    expect(detail.price).toMatchObject({ input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0.5 })
    await cleanup()
    cleanup = undefined

    // Restart: the snapshot is not rewritten, not double counted, and RPC performs no writes.
    const snapshot = JSON.stringify([...harness.storageMap.entries()].sort())
    const restarted = setup({ dbPath: sql.dbPath }, { storageMap: harness.storageMap, state: harness.state })
    cleanup2 = await setupOpencodeUsage(restarted.context)
    await waitUntil(async () => restarted.queues() > 0, "restarted subscriber did not start")
    const afterRestart = await restarted.registered()!.handlers.sessionCost({ sessionID: "ses_plan" })
    expect(afterRestart).toMatchObject({ liveCount: 1, pendingCount: 0, estimated: 0 })
    expect(afterRestart.liveCost).toBeCloseTo(0.002365, 12)
    expect(JSON.stringify([...harness.storageMap.entries()].sort())).toBe(snapshot)

    // Official refresh event makes the next pricing read use the new catalog, while the
    // already-settled first step keeps its frozen detail and amount.
    await writeFile(file, JSON.stringify(googleCatalogV2(4, 16, 0.4, 1)))
    restarted.emitEvent("models-dev.refreshed", {}, Date.now())
    startStep(restarted, "ses_plan", "plan-step-2", 2_000, { providerID: "google-ai-plan", id: "gemini-helium" })
    endStep(restarted, "ses_plan", "plan-step-2", 2_010, secondLiveUsage)
    await waitUntil(async () => (await restarted.registered()!.handlers.sessionCost({ sessionID: "ses_plan" })).liveCount === 2, "second plan step was not priced")
    const both = await restarted.registered()!.handlers.sessionCost({ sessionID: "ses_plan" })
    expect(both.liveCost).toBeCloseTo(0.002365 + 0.00056, 12)
    // Duplicate terminal report for an already settled step is ignored.
    endStep(restarted, "ses_plan", "plan-step-1", 2_020, liveUsage)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect((await restarted.registered()!.handlers.sessionCost({ sessionID: "ses_plan" })).liveCount).toBe(2)
    expect(both.pendingCount).toBe(0)
  } finally {
    if (cleanup) await cleanup()
    if (cleanup2) await cleanup2()
    if (previous === undefined) delete process.env.OPENCODE_MODELS_PATH
    else process.env.OPENCODE_MODELS_PATH = previous
    await rm(dir, { recursive: true, force: true })
    await rm(sql.dir, { recursive: true, force: true })
  }
})


const claudeCatalogSnapshots = [
  {
    info: { id: "anthropic", name: "Anthropic" },
    models: [
      {
        id: "claude-sonnet-5",
        type: "chat",
        name: "Claude Sonnet 5",
        family: "claude-sonnet",
        limit: { context: 1_000_000, output: 64_000 },
        cost: [{ input: 3, output: 15, cache: { read: 0.3, write: 3.75 } }],
      },
    ],
  },
]

function cacheCatalogRow(sql: Awaited<ReturnType<typeof schema>>, snapshots: unknown, version = "2.6.7") {
  sql.db.run("INSERT OR REPLACE INTO kv VALUES (?, ?, ?)", [
    "models-dev:v10:catalog",
    JSON.stringify({
      updatedAt: Date.now(),
      version,
      digest: "fixture",
      base: gzipSync(JSON.stringify(snapshots)).toString("base64"),
      dateCosts: [],
    }),
    Date.now(),
  ])
}

function anthropicFileV2(id: string, name: string, family: string, input = 5, output = 20) {
  return {
    anthropic: {
      id: "anthropic",
      name: "Anthropic",
      env: ["ANTHROPIC_API_KEY"],
      models: {
        [id]: {
          id,
          type: "chat",
          name,
          family,
          release_date: "2026-01-01",
          modalities: { input: ["text"], output: ["text"] },
          capabilities: { tools: { supported: true }, reasoning: { supported: false } },
          limit: { context: 1_000_000, output: 64_000 },
          cost: { text: { input: { price: input }, output: { price: output } } },
          api: {},
        },
      },
    },
  }
}

test("Claude Agent maps public alias metadata to an original catalog model and prices live/history equally", async () => {
  const sql = await schema()
  cacheCatalogRow(sql, claudeCatalogSnapshots)
  sql.db.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", [
    "alias-hist",
    "ses_claude_hist",
    1,
    "assistant",
    1_000,
    JSON.stringify({
      model: { providerID: "claude-agent", id: "sonnet" },
      cost: 0,
      tokens: secondLiveUsage,
      time: { created: 1_000, completed: 1_010 },
      body: "SECRET_BODY_SHOULD_NOT_BE_STORED",
    }),
  ])
  sql.db.close()
  const harness = setup({ dbPath: sql.dbPath })
  harness.state.rawModels.push(
    { id: "claude-sonnet-5", providerID: "anthropic", cost: [], name: "Claude Sonnet 5", family: "claude-sonnet", limit: { context: 1_000_000, output: 64_000 } },
    { id: "sonnet", providerID: "claude-agent", cost: [], name: "Claude Sonnet 5", family: "claude-sonnet", limit: { context: 1_000_000, output: 64_000 } },
  )
  harness.state.liveModels.push({ id: "sonnet", providerID: "claude-agent", cost: [], name: "Claude Sonnet 5", family: "claude-sonnet", limit: { context: 1_000_000, output: 64_000 } })
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
    startStep(harness, "ses_claude_live", "alias-live", 2_000, { providerID: "claude-agent", id: "sonnet" })
    endStep(harness, "ses_claude_live", "alias-live", 2_010, secondLiveUsage)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_claude_live" })).liveCount === 1, "Claude Agent live step was not priced")
    const live = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_claude_live" })
    // (100 input * 3 + (10 output + 0 reasoning) * 15) / 1e6 = 0.00045
    expect(live.liveCost).toBeCloseTo(0.00045, 12)
    expect(live).toMatchObject({ liveCount: 1, pendingCount: 0, estimated: 0 })

    const history = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_claude_hist" })
    expect(history.estimated).toBeCloseTo(0.00045, 12)
    expect(history).toMatchObject({ pendingCount: 0, liveCount: 0 })
    expect(harness.storageMap.has("session-history:ses_claude_hist:0")).toBe(true)
    const serialized = JSON.stringify([...harness.storageMap.values()])
    expect(serialized).toContain("claude-agent")
    expect(serialized).toContain("claude-sonnet-5")
    expect(serialized).not.toContain("SECRET_BODY_SHOULD_NOT_BE_STORED")
    expect(serialized).not.toContain("text-delta")
  } finally {
    await cleanup()
    await rm(sql.dir, { recursive: true, force: true })
  }
})

test("unresolved Claude Agent alias keeps pending evidence and settles only after a unique catalog mapping appears", async () => {
  const sql = await schema()
  sql.db.close()
  const dir = await mkdtemp(path.join(os.tmpdir(), "opencode-claude-alias-"))
  const file = path.join(dir, "models.json")
  const previous = process.env.OPENCODE_MODELS_PATH
  process.env.OPENCODE_MODELS_PATH = file
  let cleanup: (() => Promise<void>) | undefined
  try {
    const harness = setup({ dbPath: sql.dbPath })
    harness.state.rawModels.push({
      id: "mystery",
      providerID: "claude-agent",
      cost: [],
      name: "Mystery Model",
      family: "claude-mystery",
      limit: { context: 200_000, output: 32_000 },
    })
    harness.state.liveModels.push({
      id: "mystery",
      providerID: "claude-agent",
      cost: [],
      name: "Mystery Model",
      family: "claude-mystery",
      limit: { context: 200_000, output: 32_000 },
    })
    cleanup = await setupOpencodeUsage(harness.context)
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
    startStep(harness, "ses_unmapped", "unmapped-live", 1_000, { providerID: "claude-agent", id: "mystery" })
    endStep(harness, "ses_unmapped", "unmapped-live", 1_010, secondLiveUsage)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_unmapped" })).pendingCount === 1, "unmapped alias was not retained as pending")
    expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_unmapped" })).toMatchObject({ liveCost: 0, liveCount: 0, pendingCount: 1 })
    const pendingKey = [...harness.storageMap.keys()].find((key) => key.startsWith("session-pending:ses_unmapped:live:"))!
    expect(harness.storageMap.get(pendingKey)).toMatchObject({
      source: "live",
      model: { providerID: "claude-agent", id: "mystery" },
      tokens: { input: 100, output: 10 },
    })

    await writeFile(file, JSON.stringify(anthropicFileV2("claude-mystery-model", "Mystery Model", "claude-mystery", 5, 20)))
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_unmapped" })).pendingCount === 0, "unique catalog mapping did not settle pending alias")
    const settled = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_unmapped" })
    expect(settled.liveCost).toBeCloseTo((100 * 5 + 10 * 20) / 1_000_000, 12)
    expect(settled.liveCount).toBe(1)
  } finally {
    if (cleanup) await cleanup()
    if (previous === undefined) delete process.env.OPENCODE_MODELS_PATH
    else process.env.OPENCODE_MODELS_PATH = previous
    await rm(dir, { recursive: true, force: true })
    await rm(sql.dir, { recursive: true, force: true })
  }
})

test("free, API-priced and unidentifiable custom models never enter pending or calculating", async () => {
  const sql = await schema()
  sql.db.close()
  const harness = setup({ dbPath: sql.dbPath })
  harness.state.rawModels.push(
    { id: "free", providerID: "opencode", cost: [GO_PRICE] },
    { id: "api", providerID: "openai", cost: [GPT_PRICE] },
    { id: "mystery", providerID: "custom", cost: [], name: "Mystery", family: "mystery" },
  )
  harness.state.liveModels.push(
    { id: "free", providerID: "opencode", cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }] },
    { id: "api", providerID: "openai", cost: [GPT_PRICE] },
    { id: "mystery", providerID: "custom", cost: [], name: "Mystery", family: "mystery" },
  )
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
    for (const [sid, model] of [
      ["ses_free", { providerID: "opencode", id: "free" }],
      ["ses_api", { providerID: "openai", id: "api" }],
      ["ses_custom", { providerID: "custom", id: "mystery" }],
    ] as const) {
      startStep(harness, sid, "step", 1_000, model)
      endStep(harness, sid, "step", 1_010, secondLiveUsage)
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
    for (const sid of ["ses_free", "ses_api", "ses_custom"]) {
      expect(await harness.registered()!.handlers.sessionCost({ sessionID: sid })).toMatchObject({
        liveCost: 0,
        liveCount: 0,
        estimated: 0,
        pendingCount: 0,
      })
    }
    expect([...harness.storageMap.keys()].some((key) => key.startsWith("session-pending:"))).toBe(false)
    expect(harness.registered()!.events.filter((event) => event.name === "changed")).toHaveLength(0)
  } finally {
    await cleanup()
    await rm(sql.dir, { recursive: true, force: true })
  }
})

test("missing-price history is persisted pending, auto-settles on file appearance, and restart does not rescan history", async () => {
  const sql = await schema()
  sql.db.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", [
    "hist-pending",
    "ses_hist_pending",
    1,
    "assistant",
    1_000,
    JSON.stringify({
      model: { providerID: "google-ai-plan", id: "gemini-helium" },
      cost: 0,
      tokens: secondLiveUsage,
      time: { created: 1_000, completed: 1_010 },
      body: "HISTORY_BODY_SENTINEL",
    }),
  ])
  sql.db.close()
  const dir = await mkdtemp(path.join(os.tmpdir(), "opencode-history-late-"))
  const file = path.join(dir, "models.json")
  const previous = process.env.OPENCODE_MODELS_PATH
  process.env.OPENCODE_MODELS_PATH = file
  let cleanup: (() => Promise<void>) | undefined
  let cleanup2: (() => Promise<void>) | undefined
  try {
    const harness = setup({ dbPath: sql.dbPath })
    harness.state.liveModels.push({ id: "gemini-helium", providerID: "google-ai-plan", cost: [], name: "Gemini Helium", family: "gemini", limit: { context: 1_000_000, output: 65_536 } })
    cleanup = await setupOpencodeUsage(harness.context)
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
    resetHistoryReadStats()
    const before = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_hist_pending" })
    expect(before).toMatchObject({ estimated: 0, pendingCount: 1, liveCost: 0, liveCount: 0 })
    const pendingKey = [...harness.storageMap.keys()].find((key) => key.startsWith("session-pending:ses_hist_pending:history:"))!
    expect(harness.storageMap.get(pendingKey)).toMatchObject({
      source: "history",
      stepID: "hist-pending",
      seq: 1,
      state: "pending",
      model: { providerID: "google-ai-plan", id: "gemini-helium" },
      tokens: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 },
    })
    expect(JSON.stringify([...harness.storageMap.values()])).not.toContain("HISTORY_BODY_SENTINEL")

    await writeFile(file, JSON.stringify(googleCatalogV2()))
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_hist_pending" })).pendingCount === 0, "history pending was not settled by file appearance")
    const settled = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_hist_pending" })
    expect(settled.estimated).toBeCloseTo((100 * 2 + 10 * 8) / 1_000_000, 12)
    expect(settled).toMatchObject({ pendingCount: 0, liveCount: 0, liveCost: 0 })
    expect(harness.registered()!.events.some((event) => event.name === "changed" && (event.data as { sessionID: string }).sessionID === "ses_hist_pending")).toBe(true)
    // Pending settlement never rescans SQLite history: only the first RPC did one rows query.
    expect(historyReadStats.rowsQueries).toBe(1)
    const chunk = harness.storageMap.get("session-history:ses_hist_pending:0") as { entries: Array<Record<string, unknown>> }
    expect(chunk.entries[0]).toMatchObject({
      source: "history",
      stepID: "hist-pending",
      model: { providerID: "google-ai-plan", id: "gemini-helium" },
      tokens: { input: 100, output: 10 },
      amount: 0.00028,
      price: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0.5 },
    })
    await cleanup()
    cleanup = undefined
    // The catalog later raises prices before restart; frozen detail keeps the settled value.
    await writeFile(file, JSON.stringify(googleCatalogV2(4, 16, 0.4, 1)))

    const snapshot = JSON.stringify([...harness.storageMap.entries()].sort())
    const restarted = setup({ dbPath: sql.dbPath }, { storageMap: harness.storageMap, state: harness.state })
    cleanup2 = await setupOpencodeUsage(restarted.context)
    await waitUntil(async () => restarted.queues() > 0, "restarted subscriber did not start")
    resetHistoryReadStats()
    const afterRestart = await restarted.registered()!.handlers.sessionCost({ sessionID: "ses_hist_pending" })
    expect(afterRestart.estimated).toBeCloseTo((100 * 2 + 10 * 8) / 1_000_000, 12)
    expect(afterRestart.pendingCount).toBe(0)
    expect(historyReadStats).toMatchObject({ rowsQueries: 1, rowsReturned: 0, modelQueries: 0 })
    expect(JSON.stringify([...harness.storageMap.entries()].sort())).toBe(snapshot)
  } finally {
    if (cleanup) await cleanup()
    if (cleanup2) await cleanup2()
    if (previous === undefined) delete process.env.OPENCODE_MODELS_PATH
    else process.env.OPENCODE_MODELS_PATH = previous
    await rm(dir, { recursive: true, force: true })
    await rm(sql.dir, { recursive: true, force: true })
  }
})

test("legacy v1 wrong estimate lazily rebuilds from official SQLite rows, replaces values, preserves Go fields, and stays idempotent", async () => {
  const sql = await schema()
  const insert = sql.db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)")
  for (let seq = 1; seq <= 2; seq++) {
    insert.run(
      "old_" + seq,
      "ses_old_v1",
      seq,
      "assistant",
      1_000 + seq * 1_000,
      JSON.stringify({
        model: { providerID: "openai", id: "gpt" },
        cost: 0,
        tokens: secondLiveUsage,
        time: { created: 1_000 + seq * 1_000, completed: 1_010 + seq * 1_000 },
        body: "LEGACY_BODY_SENTINEL",
      }),
    )
  }
  sql.db.close()
  const harness = setup({ dbPath: sql.dbPath })
  harness.storageMap.set("session-cost:ses_old_v1", {
    allowance: 0.036,
    listCost: 0.06,
    cost: 0.1,
    count: 3,
    firstCapturedAt: 500,
    estimated: 9,
    estSeq: 42,
    estCapturedCount: 2,
    liveSteps: ["not-in-db"],
  })
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
    resetHistoryReadStats()
    const rebuilt = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_old_v1" })
    // Two stored historical rows: (100*2 + 10*8)/1e6 each = 0.00056 total, replacing 9 (never adding).
    expect(rebuilt.estimated).toBeCloseTo(0.00056, 12)
    expect(rebuilt).toMatchObject({
      allowance: 0.036,
      allowanceCount: 3,
      listCost: 0,
      listCostCount: 0,
      liveCost: 0,
      liveCount: 0,
      pendingCount: 0,
      firstCapturedAt: 500,
    })
    expect(historyReadStats.rowsReturned).toBeGreaterThanOrEqual(2)
    const stored = harness.storageMap.get("session-cost:ses_old_v1") as Record<string, unknown>
    expect(stored).toMatchObject({ version: 4, estimated: 0.00056, estSeq: 2, allowance: 0.036, cost: 0.1, count: 3 })
    expect(stored.migration).toBeUndefined()
    expect(stored.rebuild).toBeUndefined()
    expect(JSON.stringify([...harness.storageMap.values()])).not.toContain("LEGACY_BODY_SENTINEL")

    const writes = JSON.stringify([...harness.storageMap.entries()].sort())
    resetHistoryReadStats()
    const again = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_old_v1" })
    expect(again.estimated).toBeCloseTo(0.00056, 12)
    expect(historyReadStats.rowsQueries).toBe(0)
    expect(JSON.stringify([...harness.storageMap.entries()].sort())).toBe(writes)
    await cleanup()

    const restarted = setup({ dbPath: sql.dbPath }, { storageMap: harness.storageMap, state: harness.state })
    const cleanup2 = await setupOpencodeUsage(restarted.context)
    try {
      await waitUntil(async () => restarted.queues() > 0, "restarted subscriber did not start")
      resetHistoryReadStats()
      const afterRestart = await restarted.registered()!.handlers.sessionCost({ sessionID: "ses_old_v1" })
      expect(afterRestart.estimated).toBeCloseTo(0.00056, 12)
      // Only an empty incremental watermark read, never a full rescan/rebuild.
      expect(historyReadStats).toMatchObject({ rowsQueries: 1, rowsReturned: 0 })
      expect(JSON.stringify([...harness.storageMap.entries()].sort())).toBe(writes)
    } finally {
      await cleanup2()
    }
  } finally {
    await rm(sql.dir, { recursive: true, force: true })
  }
})

test("legacy v1 evidence is kept when the database is missing, then rebuilds once the DB appears", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opencode-late-db-"))
  const dbPath = path.join(dir, "late.db")
  const harness = setup({ dbPath })
  const legacy = {
    allowance: 0.01,
    listCost: 0,
    cost: 0,
    count: 1,
    firstCapturedAt: 100,
    estimated: 9,
    estSeq: 42,
    estCapturedCount: 1,
  }
  harness.storageMap.set("session-cost:ses_late_db", legacy)
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    const first = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_late_db" })
    expect(first).toMatchObject({ allowance: 0.01, allowanceCount: 1, estimated: 9, pendingCount: 0 })
    expect(harness.storageMap.get("session-cost:ses_late_db")).toEqual(legacy)
    expect(harness.counters().sets).toBe(0)

    const db = new Database(dbPath, { create: true })
    db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL)")
    db.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", [
      "row1",
      "ses_late_db",
      1,
      "assistant",
      1_000,
      JSON.stringify({ model: { providerID: "openai", id: "gpt" }, cost: 0, tokens: secondLiveUsage, time: { created: 1_000, completed: 1_010 } }),
    ])
    db.close()
    const second = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_late_db" })
    expect(second).toMatchObject({ allowance: 0.01, estimated: 0.00028, pendingCount: 0 })
    expect(harness.storageMap.get("session-cost:ses_late_db")).toMatchObject({
      version: 4,
      allowance: 0.01,
      estimated: 0.00028,
      estSeq: 1,
    })
  } finally {
    await cleanup()
    await rm(dir, { recursive: true, force: true })
  }
})

test("legacy v1 missing price keeps old estimate as evidence, then replaces it once pending history settles", async () => {
  const sql = await schema()
  sql.db.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", [
    "late_hist",
    "ses_old_plan",
    1,
    "assistant",
    1_000,
    JSON.stringify({ model: { providerID: "google-ai-plan", id: "gemini-helium" }, cost: 0, tokens: secondLiveUsage, time: { created: 1_000, completed: 1_010 } }),
  ])
  sql.db.close()
  const dir = await mkdtemp(path.join(os.tmpdir(), "opencode-old-plan-"))
  const file = path.join(dir, "models.json")
  const previous = process.env.OPENCODE_MODELS_PATH
  process.env.OPENCODE_MODELS_PATH = file
  const harness = setup({ dbPath: sql.dbPath })
  harness.state.liveModels.push({ id: "gemini-helium", providerID: "google-ai-plan", cost: [], name: "Gemini Helium", family: "gemini", limit: { context: 1_000_000, output: 65_536 } })
  harness.storageMap.set("session-cost:ses_old_plan", {
    allowance: 0.02,
    listCost: 0,
    cost: 0,
    count: 1,
    firstCapturedAt: 500,
    estimated: 0.05,
    estSeq: 3,
    estCapturedCount: 1,
  })
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    await waitUntil(async () => harness.queues() > 1 || harness.queues() > 0, "event subscriber did not start")
    const pending = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_old_plan" })
    expect(pending).toMatchObject({ allowance: 0.02, estimated: 0.05, pendingCount: 1, liveCost: 0 })
    const stored = harness.storageMap.get("session-cost:ses_old_plan") as Record<string, any>
    expect(stored).toMatchObject({
      version: 4,
      estimated: 0.05,
      pendingCount: 1,
      rebuild: { base: 0, pending: 1, estSeq: 1, estClosed: false, legacy: 0.05 },
    })
    expect(stored.migration).toBeUndefined()
    expect(Math.round(pending.estimated * 1e6) / 1e6).toBe(0.05)

    await writeFile(file, JSON.stringify(googleCatalogV2()))
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_old_plan" })).pendingCount === 0, "legacy pending history did not settle")
    const settled = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_old_plan" })
    // Replacement is the rebuilt value, never old 0.05 + new amount.
    expect(settled.estimated).toBeCloseTo(0.00028, 12)
    expect(settled).toMatchObject({ allowance: 0.02, pendingCount: 0 })
    const finalized = harness.storageMap.get("session-cost:ses_old_plan") as Record<string, unknown>
    expect(finalized.rebuild).toBeUndefined()
    expect(finalized).toMatchObject({ version: 4, estimated: 0.00028, estSeq: 1 })
  } finally {
    await cleanup()
    if (previous === undefined) delete process.env.OPENCODE_MODELS_PATH
    else process.env.OPENCODE_MODELS_PATH = previous
    await rm(dir, { recursive: true, force: true })
    await rm(sql.dir, { recursive: true, force: true })
  }
})

test("legacy v3 closed history with markers preserves settled live data while rebuilding missed history and boundary rows", async () => {
  const sql = await schema()
  const insert = sql.db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)")
  insert.run("old_hist", "ses_v3", 1, "assistant", 1_000, JSON.stringify({ model: { providerID: "google-ai-plan", id: "gemini-helium" }, cost: 0, tokens: secondLiveUsage, time: { created: 1_000, completed: 1_100 } }))
  insert.run("live_old", "ses_v3", 2, "assistant", 6_000, JSON.stringify({ model: { providerID: "openai", id: "gpt" }, cost: 0, tokens: secondLiveUsage, time: { created: 6_000, completed: 6_100 } }))
  insert.run("live_missing", "ses_v3", 3, "assistant", 7_000, JSON.stringify({ model: { providerID: "google-ai-plan", id: "gemini-helium" }, cost: 0, tokens: secondLiveUsage, time: { created: 7_000, completed: 7_100 } }))
  sql.db.close()
  const dir = await mkdtemp(path.join(os.tmpdir(), "opencode-v3-"))
  const file = path.join(dir, "models.json")
  const previous = process.env.OPENCODE_MODELS_PATH
  process.env.OPENCODE_MODELS_PATH = file
  const harness = setup({ dbPath: sql.dbPath })
  harness.state.liveModels.push({ id: "gemini-helium", providerID: "google-ai-plan", cost: [], name: "Gemini Helium", family: "gemini", limit: { context: 1_000_000, output: 65_536 } })
  harness.storageMap.set("session-cost:ses_v3", {
    version: 3,
    allowance: 0,
    allowanceCount: 0,
    listCost: 0,
    listCostCount: 0,
    cost: 0,
    count: 0,
    liveCost: 0.00028,
    liveCount: 1,
    liveSince: 5_000,
    firstCapturedAt: 5_000,
    estimated: 0.03,
    estSeq: 3,
    estClosed: true,
  })
  harness.storageMap.set("session-step:ses_v3:live_old", 6_100)
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
    const waiting = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_v3" })
    expect(waiting).toMatchObject({ estimated: 0.03, liveCost: 0.00028, liveCount: 1, pendingCount: 2 })
    const stored = harness.storageMap.get("session-cost:ses_v3") as Record<string, any>
    expect(stored.rebuild).toMatchObject({ pending: 1, estSeq: 3, estClosed: true, legacy: 0.03 })
    expect(harness.storageMap.get("session-step:ses_v3:live_old")).toBe(6_100)

    await writeFile(file, JSON.stringify(googleCatalogV2()))
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_v3" })).pendingCount === 0, "legacy v3 pending rows did not settle")
    const settled = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_v3" })
    expect(settled.estimated).toBeCloseTo(0.00028, 12)
    expect(settled.liveCost).toBeCloseTo(0.00056, 12)
    expect(settled).toMatchObject({ liveCount: 2, pendingCount: 0 })
    expect(harness.storageMap.get("session-step:ses_v3:live_old")).toBe(6_100)
    const newLiveMarker = harness.storageMap.get("session-step:ses_v3:live_missing") as Record<string, unknown>
    expect(newLiveMarker).toMatchObject({ source: "live", state: "settled", amount: 0.00028 })
    const storedAfter = harness.storageMap.get("session-cost:ses_v3") as Record<string, unknown>
    expect(storedAfter).toMatchObject({ version: 4, estClosed: true, estSeq: 3, estimated: 0.00028, liveCost: 0.00056, liveCount: 2 })
  } finally {
    await cleanup()
    if (previous === undefined) delete process.env.OPENCODE_MODELS_PATH
    else process.env.OPENCODE_MODELS_PATH = previous
    await rm(dir, { recursive: true, force: true })
    await rm(sql.dir, { recursive: true, force: true })
  }
})

test("legacy v2 inline liveSteps boundaries are preserved, marked, and never double counted", async () => {
  const sql = await schema()
  const insert = sql.db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)")
  insert.run("v2_hist", "ses_v2", 1, "assistant", 1_000, JSON.stringify({ model: { providerID: "openai", id: "gpt" }, cost: 0, tokens: secondLiveUsage, time: { created: 1_000, completed: 1_010 } }))
  insert.run("v2live", "ses_v2", 2, "assistant", 6_000, JSON.stringify({ model: { providerID: "openai", id: "gpt" }, cost: 0, tokens: secondLiveUsage, time: { created: 6_000, completed: 6_010 } }))
  sql.db.close()
  const harness = setup({ dbPath: sql.dbPath })
  harness.storageMap.set("session-cost:ses_v2", {
    version: 2,
    allowance: 0,
    allowanceCount: 0,
    listCost: 0,
    listCostCount: 0,
    cost: 0,
    count: 0,
    liveCost: 0.00028,
    liveCount: 1,
    liveSince: 5_000,
    firstCapturedAt: 5_000,
    estimated: 0.02,
    estSeq: 2,
    estClosed: true,
    liveSteps: ["v2live"],
  })
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
    const rebuilt = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_v2" })
    expect(rebuilt.estimated).toBeCloseTo(0.00028, 12)
    expect(rebuilt.liveCost).toBeCloseTo(0.00028, 12)
    expect(rebuilt).toMatchObject({ liveCount: 1, pendingCount: 0 })
    expect(harness.storageMap.has("session-step:ses_v2:v2live")).toBe(true)
    const stored = harness.storageMap.get("session-cost:ses_v2") as Record<string, unknown>
    expect(stored).toMatchObject({ version: 4, estimated: 0.00028, liveCost: 0.00028, liveCount: 1 })
    expect(stored.legacyLiveSteps).toBeUndefined()
    const liveBefore = rebuilt.liveCount
    endStep(harness, "ses_v2", "v2live", 6_100, secondLiveUsage)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect((await harness.registered()!.handlers.sessionCost({ sessionID: "ses_v2" })).liveCount).toBe(liveBefore)
  } finally {
    await cleanup()
    await rm(sql.dir, { recursive: true, force: true })
  }
})


function openaiCatalogV2(input = 2, output = 8, read = 0.5, write = 2) {
  return {
    openai: {
      id: "openai",
      name: "OpenAI",
      env: ["OPENAI_API_KEY"],
      models: {
        gpt: {
          id: "gpt",
          type: "chat",
          name: "GPT",
          family: "gpt",
          release_date: "2026-01-01",
          modalities: { input: ["text"], output: ["text"] },
          capabilities: { tools: { supported: true }, reasoning: { supported: false } },
          limit: { context: 256_000, output: 32_000 },
          cost: { text: { input: { price: input, cache: { read, write } }, output: { price: output } } },
          api: {},
        },
      },
    },
  }
}

test("pending live step survives restart, settles automatically from the ready catalog, and duplicate reports stay idempotent", async () => {
  const sql = await schema()
  sql.db.close()
  const dir = await mkdtemp(path.join(os.tmpdir(), "opencode-live-pending-"))
  const file = path.join(dir, "models.json")
  const previous = process.env.OPENCODE_MODELS_PATH
  process.env.OPENCODE_MODELS_PATH = file
  let cleanup: (() => Promise<void>) | undefined
  let cleanup2: (() => Promise<void>) | undefined
  try {
    const harness = setup({ dbPath: sql.dbPath })
    harness.state.rawModels[0]!.cost = []
    cleanup = await setupOpencodeUsage(harness.context)
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
    startStep(harness, "ses_live_restart", "live-pending", 1_000)
    endStep(harness, "ses_live_restart", "live-pending", 1_010, secondLiveUsage)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_live_restart" })).pendingCount === 1, "live pending was not stored")
    expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_live_restart" })).toMatchObject({ liveCost: 0, liveCount: 0, pendingCount: 1 })
    // Duplicate completion before settlement must not double count or add another pending key.
    endStep(harness, "ses_live_restart", "live-pending", 1_020, secondLiveUsage)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect((await harness.registered()!.handlers.sessionCost({ sessionID: "ses_live_restart" })).pendingCount).toBe(1)
    expect([...harness.storageMap.keys()].filter((key) => key.startsWith("session-pending:ses_live_restart:")).length).toBe(1)
    await cleanup()
    cleanup = undefined

    await writeFile(file, JSON.stringify(openaiCatalogV2()))
    const restarted = setup({ dbPath: sql.dbPath }, { storageMap: harness.storageMap, state: harness.state })
    cleanup2 = await setupOpencodeUsage(restarted.context)
    await waitUntil(
      () => restarted.registered()!.events.some((event) => event.name === "changed" && (event.data as { sessionID: string }).sessionID === "ses_live_restart"),
      "restarted server did not auto-settle pending live step and emit changed",
    )
    const settled = await restarted.registered()!.handlers.sessionCost({ sessionID: "ses_live_restart" })
    expect(settled.liveCost).toBeCloseTo((100 * 2 + 10 * 8) / 1_000_000, 12)
    expect(settled).toMatchObject({ liveCount: 1, pendingCount: 0 })
    const detail = harness.storageMap.get("session-step:ses_live_restart:live-pending") as Record<string, unknown>
    expect(detail).toMatchObject({ state: "settled", source: "live", model: { providerID: "openai", id: "gpt" } })
    expect(detail.price).toMatchObject({ input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 })
    endStep(restarted, "ses_live_restart", "live-pending", 1_030, secondLiveUsage)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect((await restarted.registered()!.handlers.sessionCost({ sessionID: "ses_live_restart" })).liveCount).toBe(1)
  } finally {
    if (cleanup) await cleanup()
    if (cleanup2) await cleanup2()
    if (previous === undefined) delete process.env.OPENCODE_MODELS_PATH
    else process.env.OPENCODE_MODELS_PATH = previous
    await rm(dir, { recursive: true, force: true })
    await rm(sql.dir, { recursive: true, force: true })
  }
})

test("pending live step settles when a model transform reveals the host catalog price, and settled usage stays frozen", async () => {
  const sql = await schema()
  sql.db.close()
  const harness = setup({ dbPath: sql.dbPath })
  harness.state.rawModels[0]!.cost = []
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
    startStep(harness, "ses_source_ready", "ready-step", 1_000)
    endStep(harness, "ses_source_ready", "ready-step", 1_010, liveUsage)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_source_ready" })).pendingCount === 1, "missing host price did not become pending")
    harness.state.rawModels[0]!.cost = [GPT_PRICE]
    harness.rerunTransform()
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_source_ready" })).liveCount === 1, "host catalog readiness did not settle pending step")
    const settled = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_source_ready" })
    expect(settled.liveCost).toBeCloseTo(0.0025, 12)
    expect(settled).toMatchObject({ liveCount: 1, pendingCount: 0 })
    const detail = harness.storageMap.get("session-step:ses_source_ready:ready-step") as Record<string, unknown>
    expect(detail.amount).toBeCloseTo(0.0025, 12)

    // A later catalog price increase after settlement neither rewrites the settled
    // amount nor re-prices its stored usage.
    harness.state.rawModels[0]!.cost = [{ input: 4, output: 16, cache: { read: 1, write: 4 } }]
    harness.rerunTransform()
    await new Promise<void>((resolve) => setImmediate(resolve))
    const afterPriceChange = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_source_ready" })
    expect(afterPriceChange.liveCost).toBeCloseTo(0.0025, 12)
    expect(afterPriceChange.liveCount).toBe(1)
    expect(harness.storageMap.get("session-step:ses_source_ready:ready-step")).toEqual(detail)
  } finally {
    await cleanup()
    await rm(sql.dir, { recursive: true, force: true })
  }
})

test("session deletion cleans pending markers, history details, totals and recovery index", async () => {
  const sql = await schema()
  sql.db.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", [
    "del_hist",
    "ses_delete",
    1,
    "assistant",
    1_000,
    JSON.stringify({ model: { providerID: "openai", id: "gpt" }, cost: 0, tokens: secondLiveUsage, time: { created: 1_000, completed: 1_010 } }),
  ])
  sql.db.close()
  const harness = setup({ dbPath: sql.dbPath })
  harness.state.rawModels[0]!.cost = []
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
    // History row becomes pending while its price is missing.
    await harness.registered()!.handlers.sessionCost({ sessionID: "ses_delete" })
    expect(harness.storageMap.has("session-history:ses_delete:0")).toBe(false)
    expect([...harness.storageMap.keys()].some((key) => key.startsWith("session-pending:ses_delete:history:"))).toBe(true)
    // Also make a live pending step in the same session.
    startStep(harness, "ses_delete", "del_live", 2_000)
    endStep(harness, "ses_delete", "del_live", 2_010, secondLiveUsage)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_delete" })).pendingCount === 2, "expected two pending steps before delete")
    expect([...(harness.storageMap.get("session-pending-index") as string[])]).toContain("ses_delete")
    harness.storageMap.set("session-history:ses_delete:0", { v: 4, entries: [] })

    harness.emitEvent("session.deleted", { sessionID: "ses_delete" })
    await waitUntil(
      () =>
        ![...harness.storageMap.keys()].some(
          (key) => key.includes("ses_delete") && (key.startsWith("session-cost:") || key.startsWith("session-step:") || key.startsWith("session-pending:") || key.startsWith("session-history:")),
        ),
      "session deletion left durable plugin state behind",
    )
    expect((harness.storageMap.get("session-pending-index") as string[]) ?? []).not.toContain("ses_delete")
    expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_delete" })).toEqual(ZERO_EMPTY)
    expect([...harness.storageMap.keys()].some((key) => key.includes("ses_delete"))).toBe(false)
  } finally {
    await cleanup()
    await rm(sql.dir, { recursive: true, force: true })
  }
})


test("official cache lookup plus models-dev.refreshed event settles pending live usage without polling", async () => {
  const sql = await schema()
  sql.db.close()
  const harness = setup({ dbPath: sql.dbPath })
  ;(harness.context as unknown as { app?: { version: string } }).app = { version: "2.6.7" }
  harness.state.liveModels.push({ id: "gemini-helium", providerID: "google-ai-plan", cost: [], name: "Gemini Helium", family: "gemini", limit: { context: 1_000_000, output: 65_536 } })
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
    startStep(harness, "ses_cache_event", "cache-step", 1_000, { providerID: "google-ai-plan", id: "gemini-helium" })
    endStep(harness, "ses_cache_event", "cache-step", 1_010, secondLiveUsage)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_cache_event" })).pendingCount === 1, "pending step was not stored before cache refresh")
    const db = new Database(sql.dbPath, { create: true })
    try {
      const snapshots = [
        {
          info: { id: "google", name: "Google" },
          models: [
            {
              id: "gemini-helium",
              type: "chat",
              name: "Gemini Helium",
              family: "gemini",
              limit: { context: 1_000_000, output: 65_536 },
              cost: [{ input: 2, output: 8, cache: { read: 0.2, write: 0.5 } }],
            },
          ],
        },
      ]
      db.run("INSERT OR REPLACE INTO kv VALUES (?, ?, ?)", [
        "models-dev:v10:catalog",
        JSON.stringify({
          updatedAt: Date.now(),
          version: "2.6.7",
          digest: "event-fixture",
          base: gzipSync(JSON.stringify(snapshots)).toString("base64"),
          dateCosts: [],
        }),
        Date.now(),
      ])
    } finally {
      db.close()
    }
    harness.emitEvent("models-dev.refreshed", {}, Date.now())
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_cache_event" })).pendingCount === 0, "models-dev.refreshed did not settle from the official public cache")
    const settled = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_cache_event" })
    expect(settled.liveCost).toBeCloseTo((100 * 2 + 10 * 8) / 1_000_000, 12)
    expect(settled.liveCount).toBe(1)
    expect(harness.registered()!.events.some((event) => event.name === "changed" && (event.data as { sessionID: string }).sessionID === "ses_cache_event")).toBe(true)
  } finally {
    await cleanup()
    await rm(sql.dir, { recursive: true, force: true })
  }
})


test("final model.list view confirms host-zeroed subscription when zeroing transform runs after plugin transform", async () => {
  const sql = await schema()
  sql.db.close()
  const harness = setup({ dbPath: sql.dbPath })
  // Transform editor snapshot still sees the paid raw cost, while the final model.list
  // (after a later host zeroing transform) shows cost:[].
  harness.state.editorLiveModels = [
    { id: "gpt", providerID: "openai", cost: [GPT_PRICE] },
    { id: "go-model", providerID: "opencode-go", cost: [GO_PRICE] },
  ]
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
    startStep(harness, "ses_order", "order-step", 1_000)
    endStep(harness, "ses_order", "order-step", 1_010, liveUsage)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_order" })).liveCount === 1, "later zeroing transform was not honored from final model.list")
    const totals = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_order" })
    expect(totals.liveCost).toBeCloseTo(0.0025, 12)
    expect(totals).toMatchObject({ liveCount: 1, pendingCount: 0 })
  } finally {
    await cleanup()
    await rm(sql.dir, { recursive: true, force: true })
  }
})

test("empty startup preserves known candidates and waits for OpenAI confirmation before pricing or discarding paid usage", async () => {
  const sql = await schema()
  sql.db.close()
  const harness = setup({ dbPath: sql.dbPath })
  harness.state.rawModels = []
  harness.state.liveModels = []
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
    // Known plan wrapper (Google AI Plan) is preserved even with an entirely empty host catalog.
    startStep(harness, "ses_empty_plan", "empty-plan", 1_000, { providerID: "google-ai-plan", id: "gemini-helium" })
    endStep(harness, "ses_empty_plan", "empty-plan", 1_010, secondLiveUsage)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_empty_plan" })).pendingCount === 1, "known plan wrapper candidate was dropped on empty startup")
    expect([...harness.storageMap.keys()].some((key) => key.startsWith("session-pending:ses_empty_plan:live:"))).toBe(true)

    // Unknown OpenAI model is retained as unconfirmed pending evidence but not priced/counting.
    startStep(harness, "ses_empty_openai", "empty-openai", 1_000)
    endStep(harness, "ses_empty_openai", "empty-openai", 1_010, secondLiveUsage)
    await waitUntil(() => [...harness.storageMap.keys()].some((key) => key.startsWith("session-pending:ses_empty_openai:live:")), "unknown OpenAI candidate was not retained")
    expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_empty_openai" })).toMatchObject({ liveCost: 0, liveCount: 0, pendingCount: 0 })
    const unknownKey = [...harness.storageMap.keys()].find((key) => key.startsWith("session-pending:ses_empty_openai:live:"))!
    expect(harness.storageMap.get(unknownKey)).toMatchObject({ confirmed: false, model: { providerID: "openai", id: "gpt" } })

    // The host catalog later appears: zeroed OpenAI confirms and settles the stored usage.
    harness.state.rawModels.push({ id: "gpt", providerID: "openai", cost: [GPT_PRICE] })
    harness.state.liveModels.push({ id: "gpt", providerID: "openai", cost: [] })
    harness.rerunTransform()
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_empty_openai" })).liveCount === 1, "confirmed OpenAI did not settle after catalog appeared")
    expect((await harness.registered()!.handlers.sessionCost({ sessionID: "ses_empty_openai" })).liveCost).toBeCloseTo((100 * 2 + 10 * 8) / 1_000_000, 12)

    // A second empty-start OpenAI candidate is proven paid when the host shows a non-zero cost:
    // it is discarded without pricing (never mistaken for subscription usage).
    // Remove the catalog again for a fresh unknown model id.
    harness.state.rawModels = []
    harness.state.liveModels = []
    harness.state.editorLiveModels = undefined
    harness.rerunTransform()
    startStep(harness, "ses_paid_openai", "paid-openai", 1_000, { providerID: "openai", id: "api-model" })
    endStep(harness, "ses_paid_openai", "paid-openai", 1_010, secondLiveUsage)
    await waitUntil(() => [...harness.storageMap.keys()].some((key) => key.startsWith("session-pending:ses_paid_openai:live:")), "second unknown OpenAI candidate was not retained")
    harness.state.rawModels.push({ id: "api-model", providerID: "openai", cost: [GPT_PRICE] })
    harness.state.liveModels.push({ id: "api-model", providerID: "openai", cost: [GPT_PRICE] })
    harness.rerunTransform()
    await waitUntil(() => ![...harness.storageMap.keys()].some((key) => key.startsWith("session-pending:ses_paid_openai:live:")), "paid OpenAI candidate was not discarded")
    expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_paid_openai" })).toMatchObject({ liveCost: 0, liveCount: 0, pendingCount: 0 })
  } finally {
    await cleanup()
    await rm(sql.dir, { recursive: true, force: true })
  }
})

test("Claude Agent never borrows same-name or same-ID pricing from another vendor", async () => {
  const sql = await schema()
  sql.db.close()
  const harness = setup({ dbPath: sql.dbPath })
  // Only a third-party provider lists this exact ID/name/family with a different price.
  harness.state.rawModels.push({
    id: "claude-sonnet-5",
    providerID: "novita",
    cost: [{ input: 99, output: 199, cache: { read: 9, write: 19 } }],
    name: "Claude Sonnet 5",
    family: "claude-sonnet",
    limit: { context: 1_000_000, output: 64_000 },
  })
  harness.state.liveModels.push({
    id: "claude-sonnet-5",
    providerID: "claude-agent",
    cost: [],
    name: "Claude Sonnet 5",
    family: "claude-sonnet",
    limit: { context: 1_000_000, output: 64_000 },
  })
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
    startStep(harness, "ses_foreign", "foreign-alias", 1_000, { providerID: "claude-agent", id: "claude-sonnet-5" })
    endStep(harness, "ses_foreign", "foreign-alias", 1_010, secondLiveUsage)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_foreign" })).pendingCount === 1, "unmatched Claude model was not held pending")
    expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_foreign" })).toMatchObject({
      liveCost: 0,
      liveCount: 0,
      pendingCount: 1,
    })
    expect([...harness.storageMap.keys()].some((key) => key.startsWith("session-pending:ses_foreign:live:"))).toBe(true)
  } finally {
    await cleanup()
    await rm(sql.dir, { recursive: true, force: true })
  }
})

test("legacy v1 estimate is preserved when the DB is empty or has no usable subscription evidence", async () => {
  const sql = await schema()
  sql.db.close()
  const harness = setup({ dbPath: sql.dbPath })
  const legacy = {
    allowance: 0.03,
    listCost: 0,
    cost: 0,
    count: 1,
    firstCapturedAt: 100,
    estimated: 9,
    estSeq: 42,
    estCapturedCount: 1,
  }
  harness.storageMap.set("session-cost:ses_empty_v1", legacy)
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    const first = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_empty_v1" })
    expect(first).toMatchObject({ allowance: 0.03, estimated: 9, pendingCount: 0 })
    expect(harness.storageMap.get("session-cost:ses_empty_v1")).toEqual(legacy)
    expect(harness.counters().sets).toBe(0)

    // Rows with no usable subscription evidence also must not replace old evidence with zero.
    const db = new Database(sql.dbPath, { create: true })
    db.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", [
      "unusable",
      "ses_empty_v1",
      1,
      "assistant",
      1_000,
      JSON.stringify({ model: { providerID: "custom", id: "unknown" }, cost: 0, tokens: secondLiveUsage, time: { created: 1_000, completed: 1_010 } }),
    ])
    db.close()
    const second = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_empty_v1" })
    expect(second).toMatchObject({ allowance: 0.03, estimated: 9, pendingCount: 0 })
    expect(harness.storageMap.get("session-cost:ses_empty_v1")).toEqual(legacy)

    // Once a usable subscription row exists, lazy rebuild replaces the old estimate.
    const db2 = new Database(sql.dbPath, { create: true })
    db2.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", [
      "usable",
      "ses_empty_v1",
      2,
      "assistant",
      2_000,
      JSON.stringify({ model: { providerID: "openai", id: "gpt" }, cost: 0, tokens: secondLiveUsage, time: { created: 2_000, completed: 2_010 } }),
    ])
    db2.close()
    const rebuilt = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_empty_v1" })
    expect(rebuilt).toMatchObject({ allowance: 0.03, estimated: 0.00028, pendingCount: 0 })
    expect(harness.storageMap.get("session-cost:ses_empty_v1")).toMatchObject({ version: 4, estimated: 0.00028, estSeq: 2 })
  } finally {
    await cleanup()
    await rm(sql.dir, { recursive: true, force: true })
  }
})

test("repeated RPC with unchanged missing-price catalog does not rescan pending keys", async () => {
  const sql = await schema()
  const insert = sql.db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)")
  sql.db.run("BEGIN")
  for (let seq = 1; seq <= 120; seq++) {
    insert.run(
      "missing_" + seq,
      "ses_many_pending",
      seq,
      "assistant",
      seq * 1_000,
      JSON.stringify({
        model: { providerID: "google-ai-plan", id: "gemini-helium" },
        cost: 0,
        tokens: secondLiveUsage,
        time: { created: seq * 1_000, completed: seq * 1_000 + 10 },
      }),
    )
  }
  sql.db.run("COMMIT")
  sql.db.close()
  const dir = await mkdtemp(path.join(os.tmpdir(), "opencode-many-pending-"))
  const file = path.join(dir, "models.json")
  const previous = process.env.OPENCODE_MODELS_PATH
  process.env.OPENCODE_MODELS_PATH = file
  const harness = setup({ dbPath: sql.dbPath })
  harness.state.liveModels.push({ id: "gemini-helium", providerID: "google-ai-plan", cost: [], name: "Gemini Helium", family: "gemini", limit: { context: 1_000_000, output: 65_536 } })
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    const first = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_many_pending" })
    expect(first).toMatchObject({ pendingCount: 120, estimated: 0 })
    const scansAfterBaseline = harness.counters().scans
    const writesAfterBaseline = harness.counters().sets
    resetHistoryReadStats()
    for (let index = 0; index < 25; index++) {
      expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_many_pending" })).toMatchObject({ pendingCount: 120, estimated: 0 })
    }
    expect(harness.counters().scans).toBe(scansAfterBaseline)
    expect(harness.counters().sets).toBe(writesAfterBaseline)
    expect(historyReadStats.rowsQueries).toBe(0)

    // One catalog refresh scans pending once and settles all rows, never once per RPC.
    await writeFile(file, JSON.stringify(googleCatalogV2()))
    harness.emitEvent("models-dev.refreshed", {}, Date.now())
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_many_pending" })).pendingCount === 0, "catalog refresh did not settle pending rows")
    const settled = await harness.registered()!.handlers.sessionCost({ sessionID: "ses_many_pending" })
    expect(settled.estimated).toBeCloseTo((120 * (100 * 2 + 10 * 8)) / 1_000_000, 12)
    // Only the single refresh settlement scanned the pending prefix.
    expect(harness.counters().scans - scansAfterBaseline).toBeLessThanOrEqual(2)
  } finally {
    await cleanup()
    if (previous === undefined) delete process.env.OPENCODE_MODELS_PATH
    else process.env.OPENCODE_MODELS_PATH = previous
    await rm(dir, { recursive: true, force: true })
    await rm(sql.dir, { recursive: true, force: true })
  }
})

test("replays sanitized real subscription fixtures across Go WebSocket and ChatGPT official steps", async () => {
  const goFixture = await Bun.file(new URL("./fixtures/real-subscription/go-ws.json", import.meta.url)).json()
  const chatFixture = await Bun.file(new URL("./fixtures/real-subscription/chatgpt-http.json", import.meta.url)).json()

  const goHarness = setup({})
  const stopGo = await setupOpencodeUsage(goHarness.context)
  try {
    const wsHook = goHarness.hooks.find((hook) => hook.name === "experimental.ws.receive")!
    expect(wsHook).toBeDefined()
    for (let i = 0; i < goFixture.frames.length; i++) {
      const fixtureFrame = goFixture.frames[i].frame
      const frame = JSON.stringify({ type: fixtureFrame.type, response: { usage: fixtureFrame.usage } })
      wsHook.callback({
        sessionID: "ses_real_go",
        model: { providerID: goFixture.transport.providerID, id: goFixture.transport.modelID },
        kind: "primary",
        frame,
      })
      await waitUntil(
        async () => (await goHarness.registered()!.handlers.sessionCost({ sessionID: "ses_real_go" })).allowanceCount === i + 1,
        "real Go fixture frame was not captured",
      )
      const current = await goHarness.registered()!.handlers.sessionCost({ sessionID: "ses_real_go" })
      const expected = goFixture.frames.slice(0, i + 1).reduce((sum: number, item: any) => sum + item.frame.usage.opencode.allowance, 0)
      expect(current.allowance).toBeCloseTo(expected, 12)
    }
    const totals = await goHarness.registered()!.handlers.sessionCost({ sessionID: "ses_real_go" })
    expect(totals).toMatchObject({
      allowanceCount: goFixture.expected.allowanceCount,
      listCost: 0,
      listCostCount: 0,
      liveCost: 0,
      liveCount: 0,
      estimated: 0,
      pendingCount: 0,
    })
    expect(totals.allowance).toBeCloseTo(goFixture.expected.allowance, 12)
    expect(goHarness.registered()!.events.filter((event) => event.name === "changed")).toHaveLength(goFixture.frames.length)
  } finally {
    await stopGo()
  }

  const baseState = initial().state
  const chatPrice = chatFixture.hostCatalogPrice
  const chatShared = {
    storageMap: new Map<string, unknown>(),
    state: {
      ...baseState,
      rawModels: [
        {
          id: chatFixture.transport.modelID,
          providerID: chatFixture.transport.providerID,
          cost: [{ input: chatPrice.input, output: chatPrice.output, cache: { read: chatPrice.cacheRead, write: chatPrice.cacheWrite } }],
        },
      ],
      liveModels: [{ id: chatFixture.transport.modelID, providerID: chatFixture.transport.providerID, cost: [] }],
    },
  }
  const chatHarness = setup({}, chatShared as any)
  const stopChat = await setupOpencodeUsage(chatHarness.context)
  try {
    await waitUntil(async () => chatHarness.queues() > 0, "fixture event subscriber did not start")
    let cumulative = 0
    for (let i = 0; i < chatFixture.officialSteps.length; i++) {
      const step = chatFixture.officialSteps[i]
      const stepID = `msg_real_${i + 1}`
      cumulative += chatFixture.localOfficialPaidControl.amounts[i]
      const at = 20_000 + i * 1_000
      startStep(chatHarness, "ses_real_chat", stepID, at, {
        providerID: chatFixture.transport.providerID,
        id: chatFixture.transport.modelID,
      })
      endStep(chatHarness, "ses_real_chat", stepID, at + 100, {
        input: step.tokens.input,
        output: step.tokens.output,
        reasoning: step.tokens.reasoning,
        cache: { read: step.tokens.cache.read, write: step.tokens.cache.write },
      })
      await waitUntil(
        async () => (await chatHarness.registered()!.handlers.sessionCost({ sessionID: "ses_real_chat" })).liveCount === i + 1,
        "real ChatGPT fixture step was not priced",
      )
      const current = await chatHarness.registered()!.handlers.sessionCost({ sessionID: "ses_real_chat" })
      expect(current.liveCost).toBeCloseTo(cumulative, 12)
      expect(current.estimated).toBe(0)
      expect(current.pendingCount).toBe(0)
      const frozen = chatShared.storageMap.get(`session-step:ses_real_chat:${stepID}`) as any
      expect(frozen).toMatchObject({ v: 4, source: "live", state: "settled", stepID })
      expect(frozen.price).toEqual(step.price)
      expect(frozen.amount).toBeCloseTo(step.amount, 12)
    }
    const totals = await chatHarness.registered()!.handlers.sessionCost({ sessionID: "ses_real_chat" })
    expect(totals).toMatchObject({
      allowance: 0,
      allowanceCount: 0,
      listCost: 0,
      listCostCount: 0,
      liveCount: chatFixture.expected.liveCount,
      estimated: 0,
      pendingCount: 0,
    })
    expect(totals.liveCost).toBeCloseTo(chatFixture.expected.liveCost, 12)
    expect(totals.liveCost).toBeCloseTo(chatFixture.localOfficialPaidControl.total, 12)
    expect(chatHarness.registered()!.events.filter((event) => event.name === "changed")).toHaveLength(chatFixture.officialSteps.length)
  } finally {
    await stopChat()
  }
})

test("real Go fixture replay holds early WebSocket quota across a long tool delay and releases per official step node", async () => {
  const fixture = await Bun.file(new URL("./fixtures/real-subscription/go-ws.json", import.meta.url)).json()
  const harness = setup({})
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
    const wsHook = harness.hooks.find((hook) => hook.name === "experimental.ws.receive")!
    const sessionID = "ses_real_go_delayed"
    const model = { providerID: fixture.transport.providerID, id: fixture.transport.modelID }
    let cumulative = 0
    for (let index = 0; index < fixture.frames.length; index++) {
      const fixtureFrame = fixture.frames[index].frame
      const messageID = `msg_fixture_${index + 1}`
      const startedAt = 100_000 + index * 10_000
      startStep(harness, sessionID, messageID, startedAt, model)
      await new Promise<void>((resolve) => setImmediate(resolve))
      wsHook.callback({
        sessionID,
        agent: "build",
        model,
        kind: "primary",
        frame: JSON.stringify({ type: fixtureFrame.type, response: { usage: fixtureFrame.usage } }),
      })
      await waitUntil(async () => harness.storageMap.has(`session-raw:${sessionID}`), "early Go quota was not held")
      // Long tool settlement: model output is complete, but the tool has not settled yet. RPC and
      // footer events must stay untouched even after tool.called/tool.success/progress events.
      const callID = `call_${index + 1}`
      harness.emitEvent("session.tool.called", { sessionID, assistantMessageID: messageID, id: callID, executed: false }, startedAt + 100)
      for (let tick = 0; tick < 3; tick++) {
        harness.emitEvent("session.tool.progress", { sessionID, assistantMessageID: messageID, id: callID }, startedAt + 200 + tick)
        const during = await harness.registered()!.handlers.sessionCost({ sessionID })
        expect(during.allowanceCount).toBe(index)
        expect(during.allowance).toBeCloseTo(cumulative, 12)
        expect(harness.registered()!.events.filter((event) => event.name === "changed")).toHaveLength(index)
      }
      harness.emitEvent("session.tool.success", { sessionID, assistantMessageID: messageID, id: callID, executed: false }, startedAt + 4_000)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(await harness.registered()!.handlers.sessionCost({ sessionID })).toMatchObject({ allowanceCount: index })
      expect(harness.registered()!.events.filter((event) => event.name === "changed")).toHaveLength(index)
      cumulative += fixtureFrame.usage.opencode.allowance
      harness.emitEvent(
        "session.step.ended",
        {
          sessionID,
          assistantMessageID: messageID,
          cost: 0,
          tokens: {
            input: fixtureFrame.usage.input_tokens,
            output: fixtureFrame.usage.output_tokens,
            reasoning: fixtureFrame.usage.output_tokens_details?.reasoning_tokens ?? 0,
            cache: { read: fixtureFrame.usage.input_tokens_details?.cached_tokens ?? 0, write: 0 },
          },
          native: { openai: { responseId: `resp_fixture_${index + 1}` } },
        },
        startedAt + 5_000,
      )
      await waitUntil(
        async () => (await harness.registered()!.handlers.sessionCost({ sessionID })).allowanceCount === index + 1,
        "official step terminal did not release the held Go allowance",
      )
      const after = await harness.registered()!.handlers.sessionCost({ sessionID })
      expect(after.allowance).toBeCloseTo(cumulative, 12)
      expect(after).toMatchObject({
        allowanceCount: index + 1,
        listCost: 0,
        listCostCount: 0,
        liveCost: 0,
        liveCount: 0,
        estimated: 0,
        pendingCount: 0,
      })
      expect(harness.registered()!.events.filter((event) => event.name === "changed")).toHaveLength(index + 1)
      expect(harness.storageMap.has(`session-raw:${sessionID}`)).toBe(false)
    }
  } finally {
    await cleanup()
  }
})

test("Go WS partial/completed frames, late captures, title and generate publish once at the right time", async () => {
  const harness = setup({})
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
    const wsHook = harness.hooks.find((hook) => hook.name === "experimental.ws.receive")!
    const httpHook = harness.hooks.find((hook) => hook.name === "http.response")!
    const sessionID = "ses_go_corr"
    const model = { providerID: "opencode-go", id: "go-model" }
    const frame = (type: string, responseId: string, allowance: number, listCost: number, input = 751, output = 94) =>
      JSON.stringify({
        type,
        response: {
          id: responseId,
          usage: {
            input_tokens: input,
            output_tokens: output,
            cost: 0,
            opencode: { billing_source: "go", list_cost: listCost, allowance },
          },
        },
      })

    startStep(harness, sessionID, "msg_partial", 200_000, model)
    await new Promise<void>((resolve) => setImmediate(resolve))
    wsHook.callback({
      sessionID,
      agent: "build",
      model,
      kind: "primary",
      frame: frame("response.in_progress", "resp_partial", 0.0002, 0.0003, 700, 5),
    })
    wsHook.callback({
      sessionID,
      agent: "build",
      model,
      kind: "primary",
      frame: frame("response.completed", "resp_partial", 0.00010143, 0.00016905),
    })
    await waitUntil(async () => harness.storageMap.has(`session-raw:${sessionID}`), "partial/completed capture was not held")
    expect(await harness.registered()!.handlers.sessionCost({ sessionID })).toMatchObject({ allowanceCount: 0, allowance: 0 })
    expect(harness.registered()!.events.filter((event) => event.name === "changed")).toHaveLength(0)
    harness.emitEvent("session.step.ended", {
      sessionID,
      assistantMessageID: "msg_partial",
      cost: 0,
      tokens: liveUsage,
      native: { openai: { responseId: "resp_partial" } },
    }, 200_100)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID })).allowanceCount === 1, "step ended did not release completed usage")
    const first = await harness.registered()!.handlers.sessionCost({ sessionID })
    expect(first.allowance).toBeCloseTo(0.00010143, 12)
    expect(first.listCost).toBe(0)
    expect(harness.registered()!.events.filter((event) => event.name === "changed")).toHaveLength(1)

    // A duplicate completed frame for the already released response id never adds again.
    wsHook.callback({
      sessionID,
      agent: "build",
      model,
      kind: "primary",
      frame: frame("response.completed", "resp_partial", 0.00010143, 0.00016905),
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(await harness.registered()!.handlers.sessionCost({ sessionID })).toMatchObject({ allowanceCount: 1, allowance: 0.00010143 })
    expect(harness.registered()!.events.filter((event) => event.name === "changed")).toHaveLength(1)

    // Late primary capture after the step terminal is published immediately.
    wsHook.callback({
      sessionID,
      agent: "build",
      model,
      kind: "primary",
      frame: frame("response.completed", "resp_late", 0.0005, 0.001, 10, 2),
    })
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID })).allowanceCount === 2, "late Go capture was not published immediately")
    const late = await harness.registered()!.handlers.sessionCost({ sessionID })
    expect(late.allowance).toBeCloseTo(0.00060143, 12)
    expect(late.listCost).toBe(0)

    // Title has no official step event; partial + completed still count once on the terminal frame.
    wsHook.callback({ sessionID, agent: "build", model, kind: "title", frame: frame("response.in_progress", "resp_title", 0.0001, 0.0002) })
    wsHook.callback({ sessionID, agent: "build", model, kind: "title", frame: frame("response.completed", "resp_title", 0.0002, 0.0003) })
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID })).allowanceCount === 3, "title capture missing or duplicated")
    expect((await harness.registered()!.handlers.sessionCost({ sessionID })).allowance).toBeCloseTo(0.00080143, 12)

    // Generate over HTTP is never dropped.
    const res = new Response("data: " + JSON.stringify({ response: { id: "resp_generate", usage: { cost: 0, opencode: { billing_source: "go", list_cost: 0.004, allowance: 0.0003 } } } }) + "\n\n", { headers: { "content-type": "text/event-stream" } })
    httpHook.callback({ sessionID, agent: "build", kind: "generate", model, request: new Request("https://opencode.ai/inference/go/openai/v1/chat/completions"), response: res })
    await res.text()
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID })).allowanceCount === 4, "generate capture missing")
    expect((await harness.registered()!.handlers.sessionCost({ sessionID })).allowance).toBeCloseTo(0.00110143, 12)
    expect(harness.registered()!.events.filter((event) => event.name === "changed")).toHaveLength(4)

    // Late HTTP capture without an active step also publishes immediately.
    const lateHttp = new Response("data: " + JSON.stringify({ response: { id: "resp_late_http", usage: { cost: 0, opencode: { billing_source: "go", list_cost: 0.005, allowance: 0.0004 } } } }) + "\n\n", { headers: { "content-type": "text/event-stream" } })
    httpHook.callback({ sessionID, agent: "build", kind: "primary", model, request: new Request("https://opencode.ai/inference/go/openai/v1/chat/completions"), response: lateHttp })
    await lateHttp.text()
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID })).allowanceCount === 5, "late HTTP Go capture missing")
    expect((await harness.registered()!.handlers.sessionCost({ sessionID })).allowance).toBeCloseTo(0.00150143, 12)
  } finally {
    await cleanup()
  }
})

test("Go HTTP response ids align with official native ids and mismatches are released without attaching or double counting", async () => {
  const harness = setup({})
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
    const wsHook = harness.hooks.find((hook) => hook.name === "experimental.ws.receive")!
    const httpHook = harness.hooks.find((hook) => hook.name === "http.response")!
    const sessionID = "ses_go_http_id"
    const model = { providerID: "opencode-go", id: "go-model" }
    startStep(harness, sessionID, "msg_http", 300_000, model)
    await new Promise<void>((resolve) => setImmediate(resolve))
    const response = new Response(
      "event: response.completed\ndata: " +
        JSON.stringify({
          type: "response.completed",
          response: { id: "resp_http_1", usage: { input_tokens: 100, output_tokens: 10, cost: 0, opencode: { billing_source: "go", list_cost: 0.02, allowance: 0.0006 } } },
        }) +
        "\n\n",
      { headers: { "content-type": "text/event-stream" } },
    )
    httpHook.callback({ sessionID, agent: "build", kind: "primary", model, request: new Request("https://opencode.ai/inference/go/openai/v1/responses"), response })
    await waitUntil(async () => harness.storageMap.has(`session-raw:${sessionID}`), "HTTP early allowance was not held")
    expect(await harness.registered()!.handlers.sessionCost({ sessionID })).toMatchObject({ allowanceCount: 0, allowance: 0 })
    harness.emitEvent("session.step.ended", {
      sessionID,
      assistantMessageID: "msg_http",
      cost: 0,
      tokens: liveUsage,
      native: { openai: { responseId: "resp_http_1" } },
    }, 300_100)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID })).allowanceCount === 1, "HTTP response id did not align with official native id")
    expect((await harness.registered()!.handlers.sessionCost({ sessionID })).allowance).toBeCloseTo(0.0006, 12)

    // Mismatched ids are not attached or double counted when the late real response arrives.
    startStep(harness, sessionID, "msg_mismatch", 310_000, model)
    await new Promise<void>((resolve) => setImmediate(resolve))
    wsHook.callback({
      sessionID,
      agent: "build",
      model,
      kind: "primary",
      frame: JSON.stringify({
        type: "response.completed",
        response: { id: "resp_wrong", usage: { input_tokens: 10, output_tokens: 1, cost: 0, opencode: { billing_source: "go", list_cost: 0.01, allowance: 0.0002 } } },
      }),
    })
    await waitUntil(async () => harness.storageMap.has(`session-raw:${sessionID}`), "mismatched capture was not held")
    harness.emitEvent("session.step.ended", {
      sessionID,
      assistantMessageID: "msg_mismatch",
      cost: 0,
      tokens: liveUsage,
      native: { openai: { responseId: "resp_actual" } },
    }, 310_100)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID })).allowanceCount === 2, "mismatched capture was not released as uncorrelated")
    expect((await harness.registered()!.handlers.sessionCost({ sessionID })).allowance).toBeCloseTo(0.0008, 12)
    wsHook.callback({
      sessionID,
      agent: "build",
      model,
      kind: "primary",
      frame: JSON.stringify({
        type: "response.completed",
        response: { id: "resp_actual", usage: { input_tokens: 10, output_tokens: 1, cost: 0, opencode: { billing_source: "go", list_cost: 0.01, allowance: 0.0003 } } },
      }),
    })
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID })).allowanceCount === 3, "late actual response id was not published")
    expect((await harness.registered()!.handlers.sessionCost({ sessionID })).allowance).toBeCloseTo(0.0011, 12)
  } finally {
    await cleanup()
  }
})

test("Go failed steps release held captures, and restart persists/recovers pending captures", async () => {
  const sql = await schema()
  sql.db.run(
    "INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)",
    [
      "m_restart_db",
      "ses_restart_db",
      1,
      "assistant",
      1_000,
      JSON.stringify({
        model: { providerID: "opencode-go", id: "go-model" },
        cost: 0,
        tokens,
        time: { created: 1_000, completed: 1_500 },
        native: { openai: { responseId: "resp_restart_db" } },
      }),
    ],
  )
  sql.db.close()
  const shared = { storageMap: new Map<string, unknown>(), state: initial().state }
  const first = setup({ dbPath: sql.dbPath }, shared as any)
  const cleanup1 = await setupOpencodeUsage(first.context)
  let cleanup2: (() => Promise<void>) | undefined
  try {
    await waitUntil(async () => first.queues() > 0, "event subscriber did not start")
    const wsHook = first.hooks.find((hook) => hook.name === "experimental.ws.receive")!
    const model = { providerID: "opencode-go", id: "go-model" }
    const frame = (id: string, allowance: number) =>
      JSON.stringify({ type: "response.completed", response: { id, usage: { input_tokens: 10, output_tokens: 1, cost: 0, opencode: { billing_source: "go", list_cost: 0.01, allowance } } } })

    startStep(first, "ses_restart_db", "m_restart_db", 400_000, model)
    await new Promise<void>((resolve) => setImmediate(resolve))
    wsHook.callback({ sessionID: "ses_restart_db", agent: "build", model, kind: "primary", frame: frame("resp_restart_db", 0.0002) })
    await waitUntil(async () => first.storageMap.has("session-raw:ses_restart_db"), "restart capture was not held")

    startStep(first, "ses_restart_event", "m_restart_event", 410_000, model)
    await new Promise<void>((resolve) => setImmediate(resolve))
    wsHook.callback({ sessionID: "ses_restart_event", agent: "build", model, kind: "primary", frame: frame("resp_restart_event", 0.0003) })
    await waitUntil(async () => first.storageMap.has("session-raw:ses_restart_event"), "second restart capture was not held")

    startStep(first, "ses_failed", "m_failed", 420_000, model)
    await new Promise<void>((resolve) => setImmediate(resolve))
    wsHook.callback({ sessionID: "ses_failed", agent: "build", model, kind: "primary", frame: frame("resp_failed", 0.0001) })
    await waitUntil(async () => first.storageMap.has("session-raw:ses_failed"), "failed step capture was not held")
    first.emitEvent("session.step.failed", {
      sessionID: "ses_failed",
      assistantMessageID: "m_failed",
      tokens: liveUsage,
      native: { openai: { responseId: "resp_failed" } },
    }, 420_100)
    await waitUntil(async () => (await first.registered()!.handlers.sessionCost({ sessionID: "ses_failed" })).allowanceCount === 1, "failed step did not release held capture")
    expect((await first.registered()!.handlers.sessionCost({ sessionID: "ses_failed" })).allowance).toBeCloseTo(0.0001, 12)

    startStep(first, "ses_failed_no_tokens", "m_failed2", 430_000, model)
    await new Promise<void>((resolve) => setImmediate(resolve))
    wsHook.callback({ sessionID: "ses_failed_no_tokens", agent: "build", model, kind: "primary", frame: frame("resp_failed2", 0.0002) })
    await waitUntil(async () => first.storageMap.has("session-raw:ses_failed_no_tokens"), "failed-no-tokens capture was not held")
    first.emitEvent("session.step.failed", {
      sessionID: "ses_failed_no_tokens",
      assistantMessageID: "m_failed2",
      native: { openai: { responseId: "resp_failed2" } },
    }, 430_100)
    await waitUntil(async () => (await first.registered()!.handlers.sessionCost({ sessionID: "ses_failed_no_tokens" })).allowanceCount === 1, "failed step without tokens dropped capture")
    expect((await first.registered()!.handlers.sessionCost({ sessionID: "ses_failed_no_tokens" })).allowance).toBeCloseTo(0.0002, 12)

    await cleanup1()
    const second = setup({ dbPath: sql.dbPath }, shared as any)
    cleanup2 = await setupOpencodeUsage(second.context)
    await waitUntil(async () => second.queues() > 0, "restarted event subscriber did not start")
    // Durable terminal row recovers the missed step event after restart.
    await waitUntil(async () => (await second.registered()!.handlers.sessionCost({ sessionID: "ses_restart_db" })).allowanceCount === 1, "restart recovery did not settle terminal row capture")
    const recovered = await second.registered()!.handlers.sessionCost({ sessionID: "ses_restart_db" })
    expect(recovered.allowance).toBeCloseTo(0.0002, 12)
    expect(recovered.listCost).toBe(0)
    expect(first.storageMap.has("session-raw:ses_restart_db")).toBe(false)
    // A still-pending capture survives restart and settles on the later official terminal event.
    expect(await second.registered()!.handlers.sessionCost({ sessionID: "ses_restart_event" })).toMatchObject({ allowanceCount: 0, allowance: 0 })
    second.emitEvent("session.step.ended", {
      sessionID: "ses_restart_event",
      assistantMessageID: "m_restart_event",
      cost: 0,
      tokens: liveUsage,
      native: { openai: { responseId: "resp_restart_event" } },
    }, 410_500)
    await waitUntil(async () => (await second.registered()!.handlers.sessionCost({ sessionID: "ses_restart_event" })).allowanceCount === 1, "post-restart step terminal did not release pending capture")
    expect((await second.registered()!.handlers.sessionCost({ sessionID: "ses_restart_event" })).allowance).toBeCloseTo(0.0003, 12)
  } finally {
    await cleanup2?.()
    if (cleanup2 === undefined) await cleanup1().catch(() => undefined)
    await rm(sql.dir, { recursive: true, force: true })
  }
})

test("Go correlation handles concurrent sessions, title during primary, and ambiguous active steps without guessing by session", async () => {
  const harness = setup({})
  const cleanup = await setupOpencodeUsage(harness.context)
  try {
    await waitUntil(async () => harness.queues() > 0, "event subscriber did not start")
    const wsHook = harness.hooks.find((hook) => hook.name === "experimental.ws.receive")!
    const model = { providerID: "opencode-go", id: "go-model" }
    const frame = (id: string | undefined, allowance: number) =>
      JSON.stringify({
        type: "response.completed",
        response: {
          ...(id ? { id } : {}),
          usage: { input_tokens: 10, output_tokens: 1, cost: 0, opencode: { billing_source: "go", list_cost: 0.01, allowance } },
        },
      })

    startStep(harness, "ses_conc_a", "m_a", 500_000, model)
    startStep(harness, "ses_conc_b", "m_b", 500_000, model)
    await new Promise<void>((resolve) => setImmediate(resolve))
    wsHook.callback({ sessionID: "ses_conc_a", agent: "build", model, kind: "primary", frame: frame("resp_a", 0.0001) })
    wsHook.callback({ sessionID: "ses_conc_b", agent: "build", model, kind: "primary", frame: frame("resp_b", 0.0002) })
    await waitUntil(async () => harness.storageMap.has("session-raw:ses_conc_a") && harness.storageMap.has("session-raw:ses_conc_b"), "concurrent captures were not held")
    expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_conc_a" })).toMatchObject({ allowanceCount: 0, allowance: 0 })
    expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_conc_b" })).toMatchObject({ allowanceCount: 0, allowance: 0 })
    harness.emitEvent("session.step.ended", {
      sessionID: "ses_conc_b",
      assistantMessageID: "m_b",
      cost: 0,
      tokens: liveUsage,
      native: { openai: { responseId: "resp_b" } },
    }, 500_100)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_conc_b" })).allowanceCount === 1, "session B did not release")
    expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_conc_a" })).toMatchObject({ allowanceCount: 0, allowance: 0 })
    harness.emitEvent("session.step.ended", {
      sessionID: "ses_conc_a",
      assistantMessageID: "m_a",
      cost: 0,
      tokens: liveUsage,
      native: { openai: { responseId: "resp_a" } },
    }, 500_100)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_conc_a" })).allowanceCount === 1, "session A did not release")
    expect((await harness.registered()!.handlers.sessionCost({ sessionID: "ses_conc_a" })).allowance).toBeCloseTo(0.0001, 12)
    expect((await harness.registered()!.handlers.sessionCost({ sessionID: "ses_conc_b" })).allowance).toBeCloseTo(0.0002, 12)

    // A concurrent title request has no step event and must not be held or lost while primary is active.
    startStep(harness, "ses_title_primary", "m_primary", 510_000, model)
    await new Promise<void>((resolve) => setImmediate(resolve))
    wsHook.callback({ sessionID: "ses_title_primary", agent: "build", model, kind: "title", frame: frame("resp_title", 0.0004) })
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_title_primary" })).allowanceCount === 1, "concurrent title capture was lost")
    wsHook.callback({ sessionID: "ses_title_primary", agent: "build", model, kind: "primary", frame: frame("resp_primary", 0.0005) })
    await waitUntil(async () => harness.storageMap.has("session-raw:ses_title_primary"), "primary capture was not held")
    expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_title_primary" })).toMatchObject({ allowanceCount: 1, allowance: 0.0004 })
    harness.emitEvent("session.step.ended", {
      sessionID: "ses_title_primary",
      assistantMessageID: "m_primary",
      cost: 0,
      tokens: liveUsage,
      native: { openai: { responseId: "resp_primary" } },
    }, 510_100)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_title_primary" })).allowanceCount === 2, "primary did not release after title")
    expect((await harness.registered()!.handlers.sessionCost({ sessionID: "ses_title_primary" })).allowance).toBeCloseTo(0.0009, 12)

    // Two active primary steps in one session: match by official native response id, never by session guess.
    startStep(harness, "ses_ambiguous", "m_amb1", 520_000, model)
    startStep(harness, "ses_ambiguous", "m_amb2", 520_000, model)
    await new Promise<void>((resolve) => setImmediate(resolve))
    wsHook.callback({ sessionID: "ses_ambiguous", agent: "build", model, kind: "primary", frame: frame("resp_amb2", 0.0006) })
    await waitUntil(async () => harness.storageMap.has("session-raw:ses_ambiguous"), "ambiguous capture was not held")
    harness.emitEvent("session.step.ended", {
      sessionID: "ses_ambiguous",
      assistantMessageID: "m_amb1",
      cost: 0,
      tokens: liveUsage,
      native: { openai: { responseId: "resp_amb1" } },
    }, 520_100)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_ambiguous" })).toMatchObject({ allowanceCount: 0, allowance: 0 })
    harness.emitEvent("session.step.ended", {
      sessionID: "ses_ambiguous",
      assistantMessageID: "m_amb2",
      cost: 0,
      tokens: liveUsage,
      native: { openai: { responseId: "resp_amb2" } },
    }, 520_100)
    await waitUntil(async () => (await harness.registered()!.handlers.sessionCost({ sessionID: "ses_ambiguous" })).allowanceCount === 1, "ambiguous response id did not match its official step")
    expect((await harness.registered()!.handlers.sessionCost({ sessionID: "ses_ambiguous" })).allowance).toBeCloseTo(0.0006, 12)

    // Deleting a session clears a held raw capture and its persisted recovery key.
    startStep(harness, "ses_delete_raw", "m_delete", 530_000, model)
    await new Promise<void>((resolve) => setImmediate(resolve))
    wsHook.callback({ sessionID: "ses_delete_raw", agent: "build", model, kind: "primary", frame: frame("resp_delete", 0.0009) })
    await waitUntil(async () => harness.storageMap.has("session-raw:ses_delete_raw"), "capture for deletion was not held")
    harness.emitEvent("session.deleted", { sessionID: "ses_delete_raw" })
    await waitUntil(async () => !harness.storageMap.has("session-raw:ses_delete_raw"), "session deletion did not clear held raw capture")
    expect(await harness.registered()!.handlers.sessionCost({ sessionID: "ses_delete_raw" })).toEqual(ZERO_EMPTY)
  } finally {
    await cleanup()
  }
})
