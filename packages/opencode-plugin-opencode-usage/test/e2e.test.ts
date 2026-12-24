import { expect, setDefaultTimeout, test } from "bun:test"
import { Database } from "bun:sqlite"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, prompt, waitFor } from "../../opencode-plugin-show-img/test/e2e-utils.js"

setDefaultTimeout(180_000)

// Self-built local mock provider: only loopback traffic, fixed SSE usage, no credentials
// or external requests. The helper plugin zeroes live prices like ChatGPT sign-in does.
async function localOpenAI() {
  const requests: Array<Record<string, any>> = []
  const usage = {
    prompt_tokens: 1000,
    completion_tokens: 100,
    total_tokens: 1100,
    prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 0 },
    completion_tokens_details: { reasoning_tokens: 40 },
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 })
      const body = (await request.json().catch(() => ({}))) as Record<string, any>
      requests.push(body)
      const id = `chatcmpl-usage-e2e-${requests.length}`
      const created = 1_790_000_000
      if (body.stream === false) {
        return Response.json({
          id,
          object: "chat.completion",
          created,
          model: body.model ?? "gpt-5.6-luna",
          choices: [{ index: 0, message: { role: "assistant", content: "LOCAL_OPENAI_OK" }, finish_reason: "stop" }],
          usage,
        })
      }
      const chunks = [
        { id, object: "chat.completion.chunk", created, model: body.model ?? "gpt-5.6-luna", choices: [{ index: 0, delta: { role: "assistant", content: "LOCAL_OPENAI_OK" }, finish_reason: null }] },
        { id, object: "chat.completion.chunk", created, model: body.model ?? "gpt-5.6-luna", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { id, object: "chat.completion.chunk", created, model: body.model ?? "gpt-5.6-luna", choices: [], usage },
      ]
      const payload = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n"
      return new Response(payload, { headers: { "content-type": "text/event-stream" } })
    },
  })
  return { server, requests, url: `http://127.0.0.1:${server.port}` }
}

test("real installed CLI: local ChatGPT-like subscription request is live-priced, never backfilled, and survives restart without a TUI", async () => {
  const local = await localOpenAI()
  const pluginPackage = path.resolve(import.meta.dir, "../dist")
  const zeroPricePlugin = path.resolve(import.meta.dir, "fixtures/zero-price-plugin")
  const e2e = await createOpenCodeE2E({
    plugin: "show-img",
    pluginPackage,
    configure(config) {
      // Self-built helper registered before the usage plugin. Raw provider inputs keep the
      // host built-in OpenAI catalog; only live model cost is zeroed, mirroring ChatGPT.
      config.plugins.unshift({ package: zeroPricePlugin })
      config.providers.openai.settings.baseURL = `${local.url}/v1`
      config.providers.openai.models["gpt-5.6-luna"].settings.baseURL = `${local.url}/v1`
    },
  })
  try {
    const created = await api<{ data: { id: string } }>(e2e, "/api/session", {
      title: "Usage E2E live",
      agent: "compaction-e2e",
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: e2e.workspace },
    })
    const sessionID = created.data.id
    const rpcEndpoint = `/api/rpc/max10240.opencode-usage/sessionCost?${new URLSearchParams({ "location[directory]": e2e.workspace })}`
    const rpc = async () => (await api<{ output: Record<string, number> }>(e2e, rpcEndpoint, { input: { sessionID } })).output
    await waitFor(async () => {
      try {
        return (await rpc()).liveCount >= 0
      } catch {
        return false
      }
    }, "usage plugin RPC did not activate at the workspace")
    expect(await rpc()).toMatchObject({ allowance: 0, listCost: 0, liveCost: 0, estimated: 0 })

    await waitFor(async () => {
      const plugins = await api<{ data: Array<{ id: string; state?: { status?: string } }> }>(e2e, `/api/plugin?${new URLSearchParams({ "location[directory]": e2e.workspace })}`)
      return plugins.data.some((plugin) => plugin.id === "e2e.zero-subscription-price" && plugin.state?.status === "active")
    }, "zero-price subscription fixture plugin did not activate", 15_000)
    await prompt(e2e, sessionID, "E2E_USAGE_LIVE_REQUEST")
    await waitFor(async () => (await rpc()).liveCount >= 1, "official step events did not persist live subscription totals")
    const live = await rpc()
    expect(local.requests.length).toBeGreaterThanOrEqual(1)
    expect(live.allowance).toBe(0)
    expect(live.listCost).toBe(0)
    expect(live.estimated).toBe(0)
    // The local server returned one fixed usage per request. Official step events carry normalized
    // billed tokens: input 1000-200=800, inclusive output 100 (60 visible + 40 reasoning), cache read 200.
    // Host raw OpenAI catalog for gpt-5.6-luna is input 0.2, output 1.2, cache read 0.02 per million:
    // (800*0.2 + 100*1.2 + 200*0.02)/1e6 = 0.000284. This is the host catalog, not configured cost.
    expect(live.liveCost).toBeCloseTo(live.liveCount * 0.000284, 12)
    expect(live.liveCount).toBe(local.requests.length)

    const db = new Database(path.join(e2e.root, "opencode.db"), { readonly: true })
    try {
      const key = db.query("SELECT key, value FROM kv WHERE key LIKE ?").get(`%session-cost:${sessionID}`) as { key: string; value: string } | undefined
      expect(key).toBeDefined()
      const stored = JSON.parse(key!.value)
      expect(stored).toMatchObject({ version: 4, liveCount: live.liveCount, estimated: 0 })
      expect(stored.liveSince).toBeGreaterThan(0)
      const rows = db.query("SELECT type, data FROM session_message WHERE session_id = ? AND type = 'assistant'").all(sessionID) as Array<{ data: string }>
      expect(rows.length).toBeGreaterThanOrEqual(1)
      expect(rows.every((row) => JSON.parse(row.data).cost === 0)).toBe(true)
    } finally {
      db.close()
    }

    await e2e.restart()
    await waitFor(async () => {
      try {
        return (await rpc()).liveCount >= 0
      } catch {
        return false
      }
    }, "usage plugin RPC did not reactivate after restart", 15_000)
    const after = await rpc()
    expect(after).toMatchObject({ liveCost: live.liveCost, liveCount: live.liveCount, estimated: 0, allowance: 0 })
    expect(local.requests.length).toBe(live.liveCount)
  } finally {
    await e2e.close()
    local.server.stop(true)
  }
})


// Self-built loopback Responses WebSocket server. It emits the same raw OpenAI usage as the HTTP
// fixture, either over WS or (when upgrade is rejected) over the HTTP SSE fallback endpoint.
function localResponsesWebSocket(
  options: { rejectUpgrade?: boolean; goBilling?: { allowance: number; list_cost: number } } = {},
) {
  const state = { opens: 0, httpRequests: 0, messages: [] as string[] }
  const usage = {
    input_tokens: 1000,
    input_tokens_details: { cached_tokens: 200, cache_write_tokens: 0 },
    output_tokens: 100,
    output_tokens_details: { reasoning_tokens: 40 },
    total_tokens: 1100,
    ...(options.goBilling
      ? { cost: 0, opencode: { billing_source: "go", ...options.goBilling } }
      : {}),
  }
  const completed = (id: string, text: string) => ({
    id,
    status: "completed",
    output: [{ type: "message", id: `msg_${id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }],
    usage,
  })
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      if (request.headers.get("upgrade") === "websocket") {
        if (options.rejectUpgrade) return new Response("WebSocket upgrade rejected by local fixture", { status: 426 })
        if (server.upgrade(request)) return undefined
      }
      state.httpRequests++
      const id = `resp_http_${state.httpRequests}`
      const frames = [
        { type: "response.created", response: { id, status: "in_progress", output: [] } },
        { type: "response.output_text.delta", item_id: `msg_${id}`, output_index: 0, content_index: 0, delta: "LOCAL_HTTP_FALLBACK_OK" },
        { type: "response.completed", response: completed(id, "LOCAL_HTTP_FALLBACK_OK") },
      ]
      return new Response(frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      })
    },
    websocket: {
      open() {
        state.opens++
      },
      message(socket, message) {
        const text = typeof message === "string" ? message : message.toString()
        state.messages.push(text)
        const id = `resp_ws_${state.messages.length}`
        const frames = [
          { type: "response.created", response: { id, status: "in_progress", output: [] } },
          { type: "response.output_text.delta", item_id: `msg_${id}`, output_index: 0, content_index: 0, delta: "LOCAL_WS_OK" },
          { type: "response.completed", response: completed(id, "LOCAL_WS_OK") },
        ]
        for (const frame of frames) socket.send(JSON.stringify(frame))
      },
    },
  })
  return { server, state, url: `http://127.0.0.1:${server.port}` }
}

async function runResponsesTransport(rejectUpgrade: boolean) {
  const local = localResponsesWebSocket({ rejectUpgrade })
  const pluginPackage = path.resolve(import.meta.dir, "../dist")
  const zeroPricePlugin = path.resolve(import.meta.dir, "fixtures/zero-price-plugin")
  const e2e = await createOpenCodeE2E({
    plugin: "show-img",
    pluginPackage,
    configure(config) {
      config.plugins.unshift({ package: zeroPricePlugin })
      config.providers.openai.settings.baseURL = `${local.url}/v1`
      config.providers.openai.settings.transport = "websocket"
      config.providers.openai.models["gpt-5.6-luna"].package = "@opencode/ai/providers/openai/responses"
      config.providers.openai.models["gpt-5.6-luna"].settings.baseURL = `${local.url}/v1`
    },
  })
  try {
    const created = await api<{ data: { id: string } }>(e2e, "/api/session", {
      title: rejectUpgrade ? "Usage E2E WS fallback" : "Usage E2E WS",
      agent: "compaction-e2e",
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: e2e.workspace },
    })
    const sessionID = created.data.id
    const rpcEndpoint = `/api/rpc/max10240.opencode-usage/sessionCost?${new URLSearchParams({ "location[directory]": e2e.workspace })}`
    const rpc = async () => (await api<{ output: Record<string, number> }>(e2e, rpcEndpoint, { input: { sessionID } })).output
    await waitFor(async () => {
      try {
        return (await rpc()).liveCount >= 0
      } catch {
        return false
      }
    }, "usage plugin RPC did not activate at the workspace")
    await waitFor(async () => {
      const plugins = await api<{ data: Array<{ id: string; state?: { status?: string } }> }>(e2e, `/api/plugin?${new URLSearchParams({ "location[directory]": e2e.workspace })}`)
      return plugins.data.some((plugin) => plugin.id === "e2e.zero-subscription-price" && plugin.state?.status === "active")
    }, "zero-price subscription fixture plugin did not activate", 15_000)
    await prompt(e2e, sessionID, rejectUpgrade ? "E2E_USAGE_WS_FALLBACK" : "E2E_USAGE_WS")
    await waitFor(async () => (await rpc()).liveCount >= 1, "official step events did not persist live subscription totals")
    const live = await rpc()
    const db = new Database(path.join(e2e.root, "opencode.db"), { readonly: true })
    let rows: Array<{ data: string }>
    try {
      rows = db.query("SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant'").all(sessionID) as Array<{ data: string }>
    } finally {
      db.close()
    }
    // The minimal synthetic Responses stream yields no visible part in the official parser, so the
    // runner's empty-response nudges make 3 real model steps. Every real step is counted once.
    expect(rows).toHaveLength(3)
    expect(rows.every((row) => JSON.parse(row.data).cost === 0)).toBe(true)
    expect(live).toMatchObject({ allowance: 0, listCost: 0, estimated: 0 })
    expect(live.liveCount).toBe(3)
    expect(live.liveCost).toBeCloseTo(3 * 0.000284, 12)
    if (rejectUpgrade) {
      expect(local.state.opens).toBe(0)
      expect(local.state.httpRequests).toBe(3)
    } else {
      expect(local.state.opens).toBe(1)
      expect(local.state.httpRequests).toBe(0)
      expect(local.state.messages).toHaveLength(3)
      expect(local.state.messages.every((message) => JSON.parse(message).type === "response.create")).toBe(true)
    }
  } finally {
    await e2e.close()
    local.server.stop(true)
  }
}

test("real installed CLI: OpenAI Responses WebSocket bypasses http.response and is priced once from official events", async () => {
  await runResponsesTransport(false)
})

test("real installed CLI: rejected WebSocket upgrade falls back to HTTP for the same request and is priced once", async () => {
  await runResponsesTransport(true)
})

test("real installed CLI: OpenCode Go WebSocket frame captures quota once per step without HTTP hooks", async () => {
  const billing = { list_cost: 0.00011175, allowance: 0.00006705 }
  const local = localResponsesWebSocket({ goBilling: billing })
  const pluginPackage = path.resolve(import.meta.dir, "../dist")
  const e2e = await createOpenCodeE2E({
    plugin: "show-img",
    pluginPackage,
    env: { OPENCODE_API_KEY: "proxy-test" },
    configure(config) {
      config.providers["opencode-go"] = {
        settings: { baseURL: `${local.url}/v1`, apiKey: "proxy-test", transport: "websocket" },
        models: {
          "deepseek-v4.1-flash": {
            package: "@opencode/ai/providers/openai/responses",
            settings: { baseURL: `${local.url}/v1` },
          },
        },
      }
    },
  })
  try {
    const created = await api<{ data: { id: string } }>(e2e, "/api/session", {
      title: "Usage E2E Go WS",
      agent: "compaction-e2e",
      model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
      location: { directory: e2e.workspace },
    })
    const sessionID = created.data.id
    const rpcEndpoint = `/api/rpc/max10240.opencode-usage/sessionCost?${new URLSearchParams({ "location[directory]": e2e.workspace })}`
    const rpc = async () => (await api<{ output: Record<string, number> }>(e2e, rpcEndpoint, { input: { sessionID } })).output
    await waitFor(async () => {
      try {
        return (await rpc()).allowanceCount >= 0
      } catch {
        return false
      }
    }, "usage plugin RPC did not activate at the workspace")
    await prompt(e2e, sessionID, "E2E_USAGE_GO_WS")
    await waitFor(async () => (await rpc()).allowanceCount >= 1, "Go WebSocket quota was not captured")
    const totals = await rpc()
    expect(local.state.opens).toBe(1)
    expect(local.state.httpRequests).toBe(0)
    expect(local.state.messages.length).toBeGreaterThanOrEqual(1)
    expect(totals.allowanceCount).toBe(local.state.messages.length)
    expect(totals.allowance).toBeCloseTo(local.state.messages.length * billing.allowance, 12)
    expect(totals).toMatchObject({ listCost: 0, listCostCount: 0, liveCost: 0, liveCount: 0, estimated: 0, pendingCount: 0 })
  } finally {
    await e2e.close()
    local.server.stop(true)
  }
})

// Self-built loopback OpenAI-compatible endpoint replaying the exact normalized token counts
// from the sanitized ChatGPT recording, without any subscription zeroing. Used to compare the
// plugin's recorded catalog-price ledger with real OpenCode's official paid (non-subscription) cost path.
async function localRecordedPaidOpenAI(steps: Array<{ tokens: { input: number; output: number; cacheRead: number; cacheWrite: number } }>) {
  const requests: Array<Record<string, any>> = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 })
      const body = (await request.json().catch(() => ({}))) as Record<string, any>
      const index = requests.length
      requests.push(body)
      const step = steps[index]
      if (!step) return new Response("unexpected extra model request", { status: 500 })
      const promptTokens = step.tokens.input + step.tokens.cacheRead + step.tokens.cacheWrite
      const completionTokens = step.tokens.output
      const usage = {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
        prompt_tokens_details: { cached_tokens: step.tokens.cacheRead, cache_write_tokens: step.tokens.cacheWrite },
        completion_tokens_details: { reasoning_tokens: 0 },
      }
      const id = `chatcmpl-paid-replay-${index + 1}`
      const created = 1_790_000_000
      if (body.stream === false) {
        return Response.json({
          id,
          object: "chat.completion",
          created,
          model: body.model ?? "gpt-5.6-luna",
          choices: [{ index: 0, message: { role: "assistant", content: "PAID_REPLAY_OK" }, finish_reason: "stop" }],
          usage,
        })
      }
      const chunks = [
        { id, object: "chat.completion.chunk", created, model: body.model ?? "gpt-5.6-luna", choices: [{ index: 0, delta: { role: "assistant", content: "PAID_REPLAY_OK" }, finish_reason: null }] },
        { id, object: "chat.completion.chunk", created, model: body.model ?? "gpt-5.6-luna", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { id, object: "chat.completion.chunk", created, model: body.model ?? "gpt-5.6-luna", choices: [], usage },
      ]
      const payload = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n"
      return new Response(payload, { headers: { "content-type": "text/event-stream" } })
    },
  })
  return { server, requests, url: `http://127.0.0.1:${server.port}` }
}

test("real installed CLI: recorded ChatGPT tokens priced by OpenCode official local paid path match recorded subscription catalog values", async () => {
  const fixture = await Bun.file(new URL("./fixtures/real-subscription/chatgpt-http.json", import.meta.url)).json()
  const local = await localRecordedPaidOpenAI(fixture.rawHttpUsage)
  const pluginPackage = path.resolve(import.meta.dir, "../dist")
  const e2e = await createOpenCodeE2E({
    plugin: "show-img",
    pluginPackage,
    configure(config) {
      config.providers.openai.settings.baseURL = `${local.url}/v1`
      config.providers.openai.models["gpt-5.6-luna"].settings.baseURL = `${local.url}/v1`
    },
  })
  try {
    const created = await api<{ data: { id: string } }>(e2e, "/api/session", {
      title: "Usage E2E paid replay",
      agent: "compaction-e2e",
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: e2e.workspace },
    })
    const sessionID = created.data.id
    for (let index = 0; index < fixture.rawHttpUsage.length; index++) {
      await prompt(e2e, sessionID, `PAID_REPLAY_${index + 1}`)
    }
    expect(local.requests).toHaveLength(fixture.rawHttpUsage.length)
    const db = new Database(path.join(e2e.root, "opencode.db"), { readonly: true })
    let rows: Array<{ data: string }>
    try {
      rows = db.query("SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY seq ASC").all(sessionID) as Array<{ data: string }>
    } finally {
      db.close()
    }
    expect(rows).toHaveLength(fixture.officialSteps.length)
    const paid = rows.map((row) => JSON.parse(row.data) as { cost?: number; tokens?: Record<string, any> })
    let total = 0
    for (let index = 0; index < fixture.officialSteps.length; index++) {
      const expected = fixture.officialSteps[index]
      expect(paid[index]?.cost).toBeCloseTo(expected.amount, 12)
      expect(paid[index]?.cost).toBeCloseTo(fixture.localOfficialPaidControl.amounts[index], 12)
      expect(paid[index]?.tokens?.input).toBe(expected.tokens.input)
      expect(paid[index]?.tokens?.output).toBe(expected.tokens.output)
      expect(paid[index]?.tokens?.cache?.read).toBe(expected.tokens.cache.read)
      total += paid[index]?.cost ?? 0
    }
    expect(total).toBeCloseTo(fixture.localOfficialPaidControl.total, 12)
    expect(total).toBeCloseTo(fixture.expected.liveCost, 12)
  } finally {
    await e2e.close()
    local.server.stop(true)
  }
})
