import { expect, setDefaultTimeout, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, headers, prompt, waitFor } from "../../opencode-plugin-show-img/test/e2e-utils.js"
import { applyByteDelta } from "../src/wire.js"
import { openDB, readMessages } from "../../opencode-plugin-recall/src/db.js"

setDefaultTimeout(300_000)

const PACKAGE_ROOT = path.resolve(import.meta.dir, "..")
const RPC = "max10240.session-record"

type E2E = Awaited<ReturnType<typeof createOpenCodeE2E>>

type Recording = {
  recordingID: string
  sessionID: string
  path: string
  status: string
  active: boolean
  calls: number
  exchanges: number
  bytes: number
  lastSeq: number
  endReason?: string
}

type IndexRecord = {
  seq: number
  kind: string
  chain: string
  mode: "full" | "delta"
  reason?: string
  base?: number
  exchange: number
  exchangeID: string
  machine: string
  human?: string
  sha256: string
  headers: Record<string, string>
  bodyFormat: string
}

function hash(value: Buffer) {
  return createHash("sha256").update(value).digest("hex")
}

function locationQuery(e2e: { workspace: string }) {
  return `?location[directory]=${encodeURIComponent(e2e.workspace)}`
}

async function rpc<T>(e2e: E2E, method: string, input: unknown): Promise<T> {
  const result = await api<{ output?: T }>(e2e, `/api/rpc/${RPC}/${method}${locationQuery(e2e)}`, { input })
  return result.output as T
}

async function waitForRpc(e2e: E2E) {
  await waitFor(async () => {
    try {
      await rpc(e2e, "list", {})
      return true
    } catch {
      return false
    }
  }, "the session-record RPC never became available")
}

function startCapture(upstream: string, raw: Array<{ url: string; body: Buffer }>) {
  return new Promise<{ baseURL: string; close: () => Promise<void> }>((resolve) => {
    const target = new URL(upstream)
    const server = http.createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on("data", (chunk) => chunks.push(Buffer.from(chunk)))
      request.on("end", () => {
        const body = Buffer.concat(chunks)
        raw.push({ url: request.url ?? "", body })
        const proxy = http.request(
          {
            hostname: target.hostname,
            port: target.port,
            path: request.url,
            method: request.method,
            headers: { ...request.headers, host: target.host },
          },
          (upstreamResponse) => {
            response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers)
            upstreamResponse.pipe(response)
          },
        )
        proxy.on("error", (error) => {
          response.writeHead(502)
          response.end(String(error))
        })
        proxy.end(body)
      })
    })
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      resolve({
        baseURL: `http://127.0.0.1:${port}/v1`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      })
    })
  })
}

function fileContent(name: string, lines: number) {
  const body = Array.from({ length: lines }, (_, index) => {
    const number = String(index + 1).padStart(3, "0")
    return `${name}-${number} alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega`
  }).join("\n")
  return `MARKER-${name}\n${body}\n`
}

async function prepareFiles(workspace: string, names: readonly string[], lines: number) {
  const notes = path.join(workspace, "notes")
  await mkdir(notes, { recursive: true })
  for (const name of names) await writeFile(path.join(notes, `${name}.md`), fileContent(name, lines))
  return (name: string) => path.join(notes, `${name}.md`)
}

function exactLastUserPrompt(expected: string) {
  return (request: any) => {
    const messages = (request?.messages ?? []) as Array<{ role?: string; content?: unknown }>
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index]!.role !== "user") continue
      const content = messages[index]!.content
      const text = typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.map((part: any) => (typeof part?.text === "string" ? part.text : "")).join("")
          : ""
      return text === expected
    }
    return false
  }
}
function addReadFixtures(mock: { prependFixture: (fixture: any) => unknown }, steps: readonly string[], file: (name: string) => string, firstPrompt: string) {
  const first = steps[0]!
  const calls = steps.map((name) => `call_${name}`)
  mock.prependFixture({
    match: { predicate: exactLastUserPrompt(firstPrompt) },
    response: { toolCalls: [{ id: calls[0], name: "read", arguments: JSON.stringify({ path: file(first) }) }] },
  })
  for (let index = 1; index < steps.length; index += 1) {
    mock.prependFixture({
      match: { toolCallId: calls[index - 1]! },
      response: {
        toolCalls: [{ id: calls[index]!, name: "read", arguments: JSON.stringify({ path: file(steps[index]!) }) }],
      },
    })
  }
  mock.prependFixture({
    match: { toolCallId: calls.at(-1)! },
    response: { content: `TURN_DONE_${first}` },
  })
  // Prepend last so the title request wins over the generic turn fixture.
  mock.prependFixture({
    match: { userMessage: /Here is the (first message of the conversation|conversation so far)/ },
    response: { content: "Session Record E2E" },
  })
}

async function readIndex(recordingPath: string): Promise<IndexRecord[]> {
  const text = await readFile(path.join(recordingPath, "requests.jsonl"), "utf8")
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as IndexRecord)
}

async function readBody(recordingPath: string, record: IndexRecord): Promise<Buffer> {
  return readFile(path.join(recordingPath, record.machine))
}

async function replayPrimary(recordingPath: string, records: readonly IndexRecord[]): Promise<Map<number, Buffer>> {
  const result = new Map<number, Buffer>()
  let base: Buffer | undefined
  for (const record of records.filter((item) => item.chain === "primary")) {
    if (record.mode === "full") {
      base = await readBody(recordingPath, record)
    } else {
      if (base === undefined) throw new Error(`Delta ${record.seq} has no full base`)
      const delta = JSON.parse(await readFile(path.join(recordingPath, record.machine), "utf8"))
      base = applyByteDelta(base, delta)
    }
    if (hash(base) !== record.sha256) throw new Error(`Replay hash mismatch at seq ${record.seq}`)
    result.set(record.seq, base)
  }
  return result
}

async function walk(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) files.push(...(await walk(full)))
    else files.push(full)
  }
  return files
}

test("records a mid-conversation compaction with full and byte-exact delta formats", async () => {
  const raw: Array<{ url: string; body: Buffer }> = []
  const output = await mkdtemp(path.join(os.tmpdir(), "session-record-e2e-records-"))
  let capture: { baseURL: string; close: () => Promise<void> } | undefined
  const e2e = await createOpenCodeE2E({
    plugin: "session-record",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { directory: output },
    configure(config) {
      config.providers.openai.models["gpt-5.6-luna"].limit = { context: 128_000, input: 128_000, output: 4_000 }
      config.compaction = { auto: true, background: false, buffer: "70%", keep: { tokens: 8_000 } }
      config.agents["compaction-e2e"].steps = 40
      config.providers.openai.models["gpt-5.6-luna"].capabilities = { tools: true, input: ["text"], output: ["text"] }
    },
    async beforeStart({ configPath }) {
      const config = JSON.parse(await readFile(configPath, "utf8"))
      capture = await startCapture(config.providers.openai.settings.baseURL, raw)
      config.providers.openai.settings.baseURL = capture.baseURL
      config.providers.openai.models["gpt-5.6-luna"].settings.baseURL = capture.baseURL
      await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`)
    },
  })

  try {
    const file = await prepareFiles(e2e.workspace, ["01", "02"], 40)
    const trigger = Array.from({ length: 12 }, (_, index) => String(index + 3).padStart(2, "0"))
    const after = ["15", "16"]
    const long = await prepareFiles(e2e.workspace, trigger, 220)
    const tail = await prepareFiles(e2e.workspace, after, 40)
    addReadFixtures(e2e.proxy.mock, ["01"], file, "TURN_01 read notes/01.md")
    addReadFixtures(e2e.proxy.mock, ["02"], file, "TURN_02 read notes/02.md")
    addReadFixtures(e2e.proxy.mock, trigger, long, "TURN_03 read notes/03.md through notes/14.md one at a time")
    addReadFixtures(e2e.proxy.mock, ["15"], tail, "TURN_15 read notes/15.md")
    addReadFixtures(e2e.proxy.mock, ["16"], tail, "TURN_16 read notes/16.md")

    const sessionID = await createSession(e2e, "Session-Record-E2E")
    await waitForRpc(e2e)
    const started = await rpc<{ recording: Recording }>(e2e, "start", { sessionID })
    const recording = started.recording
    expect(recording.status).toBe("recording")

    await prompt(e2e, sessionID, "TURN_01 read notes/01.md")
    await prompt(e2e, sessionID, "TURN_02 read notes/02.md")
    await prompt(e2e, sessionID, "TURN_03 read notes/03.md through notes/14.md one at a time")
    await prompt(e2e, sessionID, "TURN_15 read notes/15.md")
    await prompt(e2e, sessionID, "TURN_16 read notes/16.md")

    const stopped = await rpc<{ recording: Recording }>(e2e, "stop", { recordingID: recording.recordingID })
    expect(stopped.recording.status).toBe("stopped")

    const records = await readIndex(recording.path)
    const primary = records.filter((record) => record.chain === "primary")
    const compaction = records.filter((record) => record.chain === "compaction")
    const auxiliary = records.filter((record) => record.chain === "auxiliary")

    expect(primary.length).toBeGreaterThanOrEqual(8)
    expect(compaction.length).toBeGreaterThanOrEqual(1)
    expect(auxiliary.every((record) => record.mode === "full")).toBe(true)
    expect(primary[0]).toMatchObject({ mode: "full", reason: "first", exchange: 1 })
    const resets = primary.filter((record) => record.mode === "full" && record.reason === "compaction")
    // Recorder reset labels depend on capture/event ordering; only the first reset position
    // is asserted here (see the recorder unit test for per-checkpoint dedupe).
    expect(resets.length).toBeGreaterThanOrEqual(1)
    const reset = resets[0]!
    expect(reset.exchange).toBeGreaterThan(1)
    expect(primary.indexOf(reset)).toBeGreaterThan(0)
    expect(primary.indexOf(reset)).toBeLessThan(primary.length - 1)
    // Newer builds can append a synthetic user-role notice after compaction, which opens a new
    // recorder exchange for the continuation of the same active turn.
    expect(primary.at(-1)?.exchange).toBeGreaterThanOrEqual(5)
    const resetBody = (await readBody(recording.path, reset)).toString()
    expect(resetBody).toContain("TURN_03 read notes/03.md through notes/14.md one at a time")
    expect(resetBody).not.toContain("TURN_15 read notes/15.md")
    expect(resetBody).not.toContain("TURN_16 read notes/16.md")
    expect(primary.filter((record) => record.mode === "delta").length).toBeGreaterThanOrEqual(4)
    // Exactly one completed compaction in the DB backs the recorder reset label.
    const db = await openDB(path.join(e2e.root, "opencode.db"))
    expect(db).toBeDefined()
    expect(readMessages(db!, sessionID).filter((message) => message.type === "compaction" && message.data?.status === "completed")).toHaveLength(1)
    db!.close()

    // Every primary body is byte-identical to an independently captured raw request.
    const replayed = await replayPrimary(recording.path, records)
    const rawHashes = new Set(raw.map((entry) => hash(entry.body)))
    for (const [seq, body] of replayed) {
      expect(rawHashes.has(hash(body))).toBe(true)
      expect(hash(body)).toBe(records.find((record) => record.seq === seq)!.sha256)
    }

    // Each delta has its human-readable canonical JSON diff.
    for (const record of primary.filter((item) => item.mode === "delta")) {
      expect(record.human).toBeDefined()
      const diff = await readFile(path.join(recording.path, record.human!), "utf8")
      expect(diff.length).toBeGreaterThan(0)
    }
    const human = await Promise.all(
      primary.filter((item) => item.mode === "delta").map((item) => readFile(path.join(recording.path, item.human!), "utf8")),
    )
    expect(human.some((text) => text.includes("+") && text.includes("MARKER-"))).toBe(true)

    // Headers are redacted in the metadata.
    for (const record of records) expect(record.headers.authorization).toBe("[REDACTED]")

    // No response capture and no stray writable artifacts.
    const files = await walk(recording.path)
    for (const file of files) {
      const base = path.basename(file)
      expect(base).not.toContain("response")
      expect(base).not.toMatch(/\.(sse|http)$/u)
      expect(base).toMatch(/^[a-z0-9][a-z0-9._-]*$/u)
      expect(base).not.toContain(" ")
    }
    const recordings = await readdir(path.dirname(recording.path))
    expect(recordings).toEqual([path.basename(recording.path)])
    const sessions = await readdir(output)
    expect(sessions).toEqual([path.basename(path.dirname(recording.path))])
  } finally {
    await capture?.close()
    await e2e.close()
    await rm(output, { recursive: true, force: true })
  }
})

test("stops an active recording when its session is deleted", async () => {
  const output = await mkdtemp(path.join(os.tmpdir(), "session-record-e2e-delete-"))
  const e2e = await createOpenCodeE2E({
    plugin: "session-record",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { directory: output },
  })
  try {
    const sessionID = await createSession(e2e, "Session-Record-Delete")
    await waitForRpc(e2e)
    const started = await rpc<{ recording: Recording }>(e2e, "start", { sessionID })
    const response = await fetch(`${e2e.baseURL}/api/session/${sessionID}`, { method: "DELETE", headers: headers() })
    expect(response.ok).toBe(true)
    await waitFor(async () => {
      const listed = await rpc<{ recordings: Recording[] }>(e2e, "list", { sessionID })
      return listed.recordings.some((item) => item.recordingID === started.recording.recordingID && item.status === "stopped" && item.endReason === "session-deleted")
    }, "the recording did not stop when its session was deleted")
  } finally {
    await e2e.close()
    await rm(output, { recursive: true, force: true })
  }
})

test("marks an unfinished recording interrupted after a server restart", async () => {
  const output = await mkdtemp(path.join(os.tmpdir(), "session-record-e2e-restart-"))
  const e2e = await createOpenCodeE2E({
    plugin: "session-record",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { directory: output },
  })
  try {
    const file = await prepareFiles(e2e.workspace, ["restart"], 10)
    addReadFixtures(e2e.proxy.mock, ["restart"], file, "TURN_restart read notes/restart.md")
    const sessionID = await createSession(e2e, "Session-Record-Restart")
    await waitForRpc(e2e)
    const started = await rpc<{ recording: Recording }>(e2e, "start", { sessionID })
    await prompt(e2e, sessionID, "TURN_restart read notes/restart.md")
    await e2e.restart()
    await waitForRpc(e2e)
    const listed = await rpc<{ recordings: Recording[] }>(e2e, "list", { sessionID })
    const found = listed.recordings.find((item) => item.recordingID === started.recording.recordingID)
    expect(found?.status).toBe("interrupted")
    expect(found?.active).toBe(false)
  } finally {
    await e2e.close()
    await rm(output, { recursive: true, force: true })
  }
})

test("a recording started from another activated location still captures the session", async () => {
  const output = await mkdtemp(path.join(os.tmpdir(), "session-record-e2e-xloc-"))
  const e2e = await createOpenCodeE2E({
    plugin: "session-record",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { directory: output },
  })
  try {
    const otherDir = path.join(e2e.root, "other-project")
    await mkdir(otherDir, { recursive: true })
    e2e.proxy.mock.prependFixture({ match: { userMessage: "B_SEED" }, response: { content: "B_SEED_OK" } })
    e2e.proxy.mock.prependFixture({ match: { userMessage: "A_PROMPT" }, response: { content: "A_PROMPT_OK" } })
    const sessionA = await createSession(e2e, "Session-A")
    const createdB = await api<{ data: { id: string } }>(e2e, "/api/session", {
      title: "Session-B",
      agent: "compaction-e2e",
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: otherDir },
    })
    await waitForRpc(e2e)
    const rpcAt = async <T>(directory: string, method: string, input: unknown): Promise<T> => {
      const result = await api<{ output?: T }>(e2e, `/api/rpc/${RPC}/${method}?location[directory]=${encodeURIComponent(directory)}`, { input })
      return result.output as T
    }
    await waitFor(async () => {
      try { await rpcAt(otherDir, "list", {}); return true } catch { return false }
    }, "RPC unavailable at the other location")
    await prompt(e2e, createdB.data.id, "B_SEED")
    const started = await rpcAt<{ recording: Recording }>(otherDir, "start", { sessionID: sessionA })
    await prompt(e2e, sessionA, "A_PROMPT")
    const listed = await rpc<{ recordings: Recording[] }>(e2e, "list", { sessionID: sessionA })
    expect(listed.recordings.find((item) => item.recordingID === started.recording.recordingID)?.calls).toBe(1)
  } finally {
    await e2e.close()
    await rm(output, { recursive: true, force: true })
  }
})
