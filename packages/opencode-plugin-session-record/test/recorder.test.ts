import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { resolveOptions } from "../src/options.js"
import { SessionRecordManager } from "../src/recorder.js"
import type { SessionHttpRequest } from "@opencode/plugin/promise/session"
import { applyByteDelta } from "../src/wire.js"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function fakeContext(project: string) {
  return {
    location: { directory: project },
    options: {},
    rpc: {},
    session: {
      get: async () => ({ location: { directory: project }, title: "Test session" }),
      hook: async () => ({ dispose: async () => {} }),
    },
    event: { subscribe: async function* () {} },
  } as any
}

function request(body: string): Request {
  return new Request("https://example.test/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer super-secret", "content-type": "application/json" },
    body,
  })
}

function event(sessionID: string, kind: SessionHttpRequest["kind"], body: string): SessionHttpRequest {
  return {
    sessionID: sessionID as never,
    agent: "build" as never,
    model: { providerID: "openai", id: "test-model" } as never,
    kind,
    request: request(body),
  }
}

const user = (id: string, text: string) => ({ id, role: "user", content: [{ type: "text", text }] })
const assistant = (id: string, text: string) => ({ id, role: "assistant", content: [{ type: "text", text }] })
const checkpoint = (id: string) => ({
  id,
  role: "user",
  content: [{ type: "text", text: "<conversation-checkpoint>\nsummary\n</conversation-checkpoint>" }],
})

test("records a full snapshot, a delta, a compaction reset and auxiliary requests", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "session-record-test-"))
  const project = await mkdtemp(path.join(os.tmpdir(), "session-record-project-"))
  roots.push(root, project)
  const context = fakeContext(project)
  const manager = new SessionRecordManager(context, resolveOptions({ enabled: true }), root)
  const started = await manager.start({ sessionID: "ses_test" })
  expect(started.status).toBe("recording")

  const body1 = JSON.stringify({ model: "test-model", messages: [user("msg_1", "hello")] })
  manager.onPrompt({ sessionID: "ses_test", messageID: "msg_1", prompt: { text: "hello" } } as any)
  manager.onContext({ sessionID: "ses_test", messages: [user("msg_1", "hello")] } as any)
  await manager.onHttpRequest(event("ses_test", "primary", body1))

  const firstLines = (await readFile(path.join(started.path, "requests.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  expect(firstLines).toHaveLength(1)
  expect(firstLines[0]).toMatchObject({
    seq: 1,
    kind: "primary",
    chain: "primary",
    mode: "full",
    reason: "first",
    exchange: 1,
    exchangeID: "0001-hello",
  })
  expect(firstLines[0].machine).toBe("exchanges/0001-hello/000001-body-full.json")
  expect(firstLines[0].headers.authorization).toBe("[REDACTED]")

  const body2 = JSON.stringify({
    model: "test-model",
    messages: [user("msg_1", "hello"), assistant("msg_2", "world"), user("msg_3", "again")],
  })
  manager.onPrompt({ sessionID: "ses_test", messageID: "msg_3", prompt: { text: "again" } } as any)
  manager.onContext({
    sessionID: "ses_test",
    messages: [user("msg_1", "hello"), assistant("msg_2", "world"), user("msg_3", "again")],
  } as any)
  await manager.onHttpRequest(event("ses_test", "primary", body2))

  const lines = (await readFile(path.join(started.path, "requests.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  expect(lines).toHaveLength(2)
  expect(lines[1]).toMatchObject({ seq: 2, mode: "delta", base: 1, exchange: 2, exchangeID: "0002-again" })
  const delta = JSON.parse(await readFile(path.join(started.path, lines[1].machine), "utf8"))
  expect(applyByteDelta(Buffer.from(body1), delta).toString()).toBe(body2)

  const body3 = JSON.stringify({ model: "test-model", messages: [checkpoint("msg_9"), assistant("msg_2", "world")] })
  manager.onContext({ sessionID: "ses_test", messages: [checkpoint("msg_9"), assistant("msg_2", "world")] } as any)
  await manager.onHttpRequest(event("ses_test", "primary", body3))

  const afterCompaction = (await readFile(path.join(started.path, "requests.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  expect(afterCompaction).toHaveLength(3)
  expect(afterCompaction[2]).toMatchObject({ seq: 3, mode: "full", reason: "compaction", exchange: 2, exchangeID: "0002-again" })

  await manager.onHttpRequest(event("ses_test", "compaction", JSON.stringify({ messages: [checkpoint("msg_9"), user("msg_10", "summary request")] })))
  const afterCompactionRequest = (await readFile(path.join(started.path, "requests.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  expect(afterCompactionRequest).toHaveLength(4)
  expect(afterCompactionRequest[3]).toMatchObject({ seq: 4, kind: "compaction", chain: "compaction", mode: "full", reason: "compaction-request", exchange: 2 })
  manager.onContext({
    sessionID: "ses_test",
    messages: [checkpoint("msg_9"), assistant("msg_2", "world"), assistant("msg_11", "continued")],
  } as any)
  await manager.onHttpRequest(
    event("ses_test", "primary", JSON.stringify({ model: "test-model", messages: [checkpoint("msg_9"), assistant("msg_2", "world"), assistant("msg_11", "continued")] })),
  )
  const afterContinuation = (await readFile(path.join(started.path, "requests.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  expect(afterContinuation[4]).toMatchObject({ seq: 5, chain: "primary", mode: "delta", base: 3, exchange: 2 })

  // A revert removes earlier messages and is a context rewrite, not a delta.
  manager.onContext({
    sessionID: "ses_test",
    messages: [user("msg_1", "hello"), user("msg_3", "again")],
  } as any)
  await manager.onHttpRequest(event("ses_test", "primary", JSON.stringify({ model: "test-model", messages: [user("msg_1", "hello"), user("msg_3", "again")] })))

  // A second compaction resets the chain again.
  manager.onContext({ sessionID: "ses_test", messages: [checkpoint("msg_20")] } as any)
  await manager.onHttpRequest(event("ses_test", "primary", JSON.stringify({ model: "test-model", messages: [checkpoint("msg_20")] })))

  // A request from another session is not written into this recording.
  await manager.onHttpRequest(event("ses_child", "primary", JSON.stringify({ model: "test-model", messages: [user("msg_child", "child")] })))

  await manager.onHttpRequest(event("ses_test", "title", JSON.stringify({ messages: [user("msg_1", "hello")] })))
  const withAux = (await readFile(path.join(started.path, "requests.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  expect(withAux).toHaveLength(8)
  expect(withAux[5]).toMatchObject({ seq: 6, chain: "primary", mode: "full", reason: "context-rewrite" })
  expect(withAux[5].base).toBeUndefined()
  expect(withAux[6]).toMatchObject({ seq: 7, chain: "primary", mode: "full", reason: "compaction" })
  expect(withAux[7]).toMatchObject({ seq: 8, kind: "title", chain: "auxiliary", mode: "full", reason: "auxiliary" })
  expect(withAux[7].machine.startsWith("auxiliary/")).toBe(true)
  expect(withAux.some((line) => line.seq === 9)).toBe(false)

  const stopped = await manager.stop({ sessionID: "ses_test" })
  expect(stopped.status).toBe("stopped")
  expect(stopped.calls).toBe(8)
  expect(stopped.exchanges).toBe(2)

  const manifest = JSON.parse(await readFile(path.join(started.path, "manifest.json"), "utf8"))
  expect(manifest.status).toBe("stopped")
  expect(manifest.counts).toMatchObject({ calls: 8, exchanges: 2, primary: 6, compaction: 1, auxiliary: 1 })

  const listed = await manager.list({ sessionID: "ses_test" })
  expect(listed).toHaveLength(1)
  expect(listed[0]!.status).toBe("stopped")
  await expect(manager.remove(started.recordingID)).resolves.toBe(true)
  await expect(stat(started.path)).rejects.toBeDefined()
})

test("repeated non-prefix primaries after one compaction are context-rewrites, not new compactions", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "session-record-test-"))
  const project = await mkdtemp(path.join(os.tmpdir(), "session-record-project-"))
  roots.push(root, project)
  const manager = new SessionRecordManager(fakeContext(project), resolveOptions({ enabled: true }), root)
  const started = await manager.start({ sessionID: "ses_dedupe" })
  const send = async (messages: unknown[]) => {
    manager.onContext({ sessionID: "ses_dedupe", messages } as any)
    await manager.onHttpRequest(event("ses_dedupe", "primary", JSON.stringify({ model: "test-model", messages })))
  }
  manager.onPrompt({ sessionID: "ses_dedupe", messageID: "msg_1", prompt: { text: "hello" } } as any)
  await send([user("msg_1", "hello")])
  await send([checkpoint("msg_9"), assistant("msg_2", "world")])
  // Same checkpoint, but an earlier message changed: still the same compaction boundary.
  await send([checkpoint("msg_9"), assistant("msg_2", "world changed")])
  await send([checkpoint("msg_9"), assistant("msg_2", "world changed"), assistant("msg_11", "continued")])
  // A new checkpoint is a new compaction.
  await send([checkpoint("msg_20")])
  const lines = (await readFile(path.join(started.path, "requests.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  expect(lines.map((line) => line.reason)).toEqual(["first", "compaction", "context-rewrite", undefined, "compaction"])
  expect(lines.map((line) => line.mode)).toEqual(["full", "full", "full", "delta", "full"])
  await manager.stop({ sessionID: "ses_dedupe" })
})

test("remembers a custom output root across manager restarts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "session-record-test-"))
  const project = await mkdtemp(path.join(os.tmpdir(), "session-record-project-"))
  const custom = await mkdtemp(path.join(os.tmpdir(), "session-record-custom-"))
  roots.push(root, project, custom)
  const values = new Map<string, unknown>()
  const base = fakeContext(project)
  const context = {
    ...base,
    storage: {
      get: async (key: string) => values.get(key),
      set: async (key: string, value: unknown) => { values.set(key, value) },
    },
  } as any
  const managerA = new SessionRecordManager(context, resolveOptions({ enabled: true }), root)
  const started = await managerA.start({ sessionID: "ses_custom", directory: custom })
  expect(started.path.startsWith(custom + path.sep)).toBe(true)
  await managerA.shutdown()

  const managerB = new SessionRecordManager(context, resolveOptions({ enabled: true }), root)
  const listed = await managerB.list({ sessionID: "ses_custom" })
  expect(listed).toHaveLength(1)
  expect(listed[0]!.path).toBe(started.path)
  await managerB.shutdown()
})

test("records a websocket frame on first receive and discards it on http fallback", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "session-record-test-"))
  const project = await mkdtemp(path.join(os.tmpdir(), "session-record-project-"))
  roots.push(root, project)
  const manager = new SessionRecordManager(fakeContext(project), resolveOptions({ enabled: true }), root)
  const started = await manager.start({ sessionID: "ses_ws" })

  const frame = JSON.stringify({ type: "response.create", model: "test-model", input: [{ role: "user", content: "hello ws" }] })
  manager.onWsHandshake({ sessionID: "ses_ws", url: "wss://example.test/v1/responses", headers: { authorization: "Bearer secret" } } as any)
  manager.onContext({ sessionID: "ses_ws", messages: [user("msg_1", "hello ws")] } as any)
  manager.onWsSend({ sessionID: "ses_ws", kind: "primary", agent: "build", model: { providerID: "openai", id: "test-model" }, frame } as any)
  await manager.onWsReceive({ sessionID: "ses_ws" } as any)

  let lines = (await readFile(path.join(started.path, "requests.jsonl"), "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  expect(lines).toHaveLength(1)
  expect(lines[0]).toMatchObject({ seq: 1, kind: "primary", chain: "primary", mode: "full", transport: "websocket", protocol: "openai-responses", method: "WS" })
  expect(lines[0].url).toBe("wss://example.test/v1/responses")
  expect(lines[0].headers.authorization).toBe("[REDACTED]")
  const body = await readFile(path.join(started.path, lines[0].machine), "utf8")
  expect(body).toBe(frame)

  // A frame that never gets a response is superseded by the HTTP fallback for the same call.
  const frame2 = JSON.stringify({ type: "response.create", model: "test-model", input: [{ role: "user", content: "fallback" }] })
  manager.onContext({ sessionID: "ses_ws", messages: [user("msg_1", "hello ws"), assistant("msg_2", "hi"), user("msg_3", "fallback")] } as any)
  manager.onWsSend({ sessionID: "ses_ws", kind: "primary", agent: "build", model: { providerID: "openai", id: "test-model" }, frame: frame2 } as any)
  await manager.onHttpRequest(event("ses_ws", "primary", JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "fallback" }] })))

  lines = (await readFile(path.join(started.path, "requests.jsonl"), "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  expect(lines).toHaveLength(2)
  expect(lines[1]).toMatchObject({ seq: 2, transport: "http", mode: "delta", base: 1 })
  await manager.shutdown()
})

test("a concurrent title request does not discard a buffered websocket frame", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "session-record-test-"))
  const project = await mkdtemp(path.join(os.tmpdir(), "session-record-project-"))
  roots.push(root, project)
  const manager = new SessionRecordManager(fakeContext(project), resolveOptions({ enabled: true }), root)
  const started = await manager.start({ sessionID: "ses_ws_title" })

  manager.onWsHandshake({ sessionID: "ses_ws_title", url: "wss://example.test/v1/responses?key=secret", headers: {} } as any)
  manager.onContext({ sessionID: "ses_ws_title", messages: [user("msg_1", "hello ws")] } as any)
  manager.onWsSend({
    sessionID: "ses_ws_title",
    kind: "primary",
    agent: "build",
    model: { providerID: "openai", id: "test-model" },
    frame: JSON.stringify({ type: "response.create", input: [{ role: "user", content: "hello ws" }] }),
  } as any)
  // Title generation runs on its own fiber and can land while the frame awaits a response.
  await manager.onHttpRequest(event("ses_ws_title", "title", JSON.stringify({ messages: [user("msg_1", "hello ws")] })))
  await manager.onWsReceive({ sessionID: "ses_ws_title" } as any)

  const lines = (await readFile(path.join(started.path, "requests.jsonl"), "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  expect(lines.map((line) => line.kind)).toEqual(["title", "primary"])
  expect(lines[1]).toMatchObject({ transport: "websocket", mode: "full" })
  expect(lines[1].url).toBe("wss://example.test/v1/responses?key=%5BREDACTED%5D")
  await manager.shutdown()
})

test("records both frames when an unanswered websocket send is retried", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "session-record-test-"))
  const project = await mkdtemp(path.join(os.tmpdir(), "session-record-project-"))
  roots.push(root, project)
  const manager = new SessionRecordManager(fakeContext(project), resolveOptions({ enabled: true }), root)
  const started = await manager.start({ sessionID: "ses_ws_retry" })

  const messages = [user("msg_1", "hello ws")]
  manager.onWsHandshake({ sessionID: "ses_ws_retry", url: "wss://example.test/v1/responses", headers: {} } as any)
  // First attempt: frame goes out, no response frame ever arrives (ambiguous delivery).
  manager.onContext({ sessionID: "ses_ws_retry", messages } as any)
  await manager.onWsSend({
    sessionID: "ses_ws_retry",
    kind: "primary",
    agent: "build",
    model: { providerID: "openai", id: "test-model" },
    frame: JSON.stringify({ type: "response.create", input: [{ role: "user", content: "hello ws" }] }),
  } as any)
  // The runner retries the step from scratch: same context, new preparation, new frame.
  manager.onContext({ sessionID: "ses_ws_retry", messages } as any)
  await manager.onWsSend({
    sessionID: "ses_ws_retry",
    kind: "primary",
    agent: "build",
    model: { providerID: "openai", id: "test-model" },
    frame: JSON.stringify({ type: "response.create", input: [{ role: "user", content: "hello ws" }] }),
  } as any)
  await manager.onWsReceive({ sessionID: "ses_ws_retry" } as any)
  await manager.stop({ sessionID: "ses_ws_retry" })

  const lines = (await readFile(path.join(started.path, "requests.jsonl"), "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  expect(lines).toHaveLength(2)
  expect(lines[0]).toMatchObject({ seq: 1, transport: "websocket", mode: "full", reason: "first" })
  // Identical retry: prefix extension, byte delta with an empty insert.
  expect(lines[1]).toMatchObject({ seq: 2, transport: "websocket", mode: "delta", base: 1 })
})

test("a shared output root stays isolated between project locations", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "session-record-test-"))
  const projectA = await mkdtemp(path.join(os.tmpdir(), "session-record-project-a-"))
  const projectB = await mkdtemp(path.join(os.tmpdir(), "session-record-project-b-"))
  roots.push(root, projectA, projectB)
  const managerA = new SessionRecordManager(fakeContext(projectA), resolveOptions({ enabled: true }), root)
  const managerB = new SessionRecordManager(fakeContext(projectB), resolveOptions({ enabled: true }), root)
  await managerA.start({ sessionID: "ses_project_a" })
  expect(await managerA.list({})).toHaveLength(1)
  expect(await managerB.list({})).toHaveLength(0)
  await managerA.shutdown()
  await managerB.shutdown()
})

test("shutdown marks an unfinished recording interrupted", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "session-record-test-"))
  const project = await mkdtemp(path.join(os.tmpdir(), "session-record-project-"))
  roots.push(root, project)
  const manager = new SessionRecordManager(fakeContext(project), resolveOptions({ enabled: true }), root)
  const started = await manager.start({ sessionID: "ses_interrupted" })
  await manager.shutdown()

  const listed = await manager.list({ sessionID: "ses_interrupted" })
  expect(listed[0]?.status).toBe("interrupted")
  const manifest = JSON.parse(await readFile(path.join(started.path, "manifest.json"), "utf8"))
  expect(manifest.endReason).toBe("plugin-stop")
})
