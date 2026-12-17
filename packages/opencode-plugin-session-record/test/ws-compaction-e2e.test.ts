import { expect, setDefaultTimeout, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, prompt, waitFor } from "../../opencode-plugin-show-img/test/e2e-utils.js"
import { applyByteDelta } from "../src/wire.js"
import { openDB, readMessages } from "../../opencode-plugin-recall/src/db.js"

setDefaultTimeout(300_000)
const PACKAGE_ROOT = path.resolve(import.meta.dir, "..")
const RPC = "max10240.session-record"
type E2E = Awaited<ReturnType<typeof createOpenCodeE2E>>
type Recording = { recordingID: string; sessionID: string; path: string; status: string; calls: number; exchanges: number }
type IndexRecord = {
  seq: number; kind: string; chain: string; mode: "full" | "delta"; reason?: string; base?: number
  exchange: number; exchangeID: string; machine: string; human?: string; sha256: string
  headers: Record<string, string>; transport?: string; bodyFormat: string
}

const SUMMARY = `## Objective
- Verify automatic context compaction through a local proxy.

## Requirements
- Preserve the compaction boundary.

## Decisions
- Use a deterministic proxy response.

## Work State
### Completed
- Compaction request completed.
### Active
- None.
### Blocked
- None.

## Next Move
1. Return the primary response.

## Relevant Files
- (none)

## Important Context
- Deterministic E2E test.`

function hash(value: Buffer) { return createHash("sha256").update(value).digest("hex") }

async function rpc<T>(e2e: E2E, method: string, input: unknown): Promise<T> {
  const query = `?location[directory]=${encodeURIComponent(e2e.workspace)}`
  const result = await api<{ output?: T }>(e2e, `/api/rpc/${RPC}/${method}${query}`, { input })
  return result.output as T
}

async function waitForRpc(e2e: E2E) {
  await waitFor(async () => {
    try { await rpc(e2e, "list", {}); return true } catch { return false }
  }, "RPC unavailable")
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

function addReadFixtures(mock: { prependFixture: (fixture: any) => unknown }, steps: readonly string[], file: (name: string) => string) {
  const first = steps[0]!
  const calls = steps.map((name) => `call_${name}`)
  mock.prependFixture({
    match: { userMessage: first },
    response: { toolCalls: [{ id: calls[0], name: "read", arguments: JSON.stringify({ path: file(first) }) }] },
  })
  for (let index = 1; index < steps.length; index += 1) {
    mock.prependFixture({
      match: { toolCallId: calls[index - 1]! },
      response: { toolCalls: [{ id: calls[index]!, name: "read", arguments: JSON.stringify({ path: file(steps[index]!) }) }] },
    })
  }
  mock.prependFixture({ match: { toolCallId: calls.at(-1)! }, response: { content: `TURN_DONE_${first}` } })
  mock.prependFixture({
    match: { userMessage: /Here is the (first message of the conversation|conversation so far)/ },
    response: { content: "Session Record E2E" },
  })
}

async function readIndex(recordingPath: string): Promise<IndexRecord[]> {
  return (await readFile(path.join(recordingPath, "requests.jsonl"), "utf8"))
    .split("\n").filter(Boolean).map((line) => JSON.parse(line) as IndexRecord)
}

async function replayPrimary(recordingPath: string, records: readonly IndexRecord[]) {
  const result = new Map<number, Buffer>()
  let base: Buffer | undefined
  for (const record of records.filter((item) => item.chain === "primary")) {
    if (record.mode === "full") base = await readFile(path.join(recordingPath, record.machine))
    else {
      if (base === undefined) throw new Error(`Delta ${record.seq} has no full base`)
      base = applyByteDelta(base, JSON.parse(await readFile(path.join(recordingPath, record.machine), "utf8")))
    }
    if (hash(base) !== record.sha256) throw new Error(`Replay hash mismatch at seq ${record.seq}`)
    result.set(record.seq, base)
  }
  return result
}

test.serial("records a multi-turn multi-compaction conversation over websocket", async () => {
  const output = await mkdtemp(path.join(os.tmpdir(), "session-record-ws-compaction-"))
  const e2e = await createOpenCodeE2E({
    plugin: "session-record",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { directory: output },
    configure(config) {
      const model = config.providers.openai.models["gpt-5.6-luna"]
      model.package = "@opencode/ai/providers/openai"
      model.settings = { baseURL: config.providers.openai.settings.baseURL, provider: "openai" }
      model.limit = { context: 128_000, input: 128_000, output: 4_000 }
      model.capabilities = { tools: true, input: ["text"], output: ["text"] }
      config.providers.openai.settings.transport = "websocket"
      config.compaction = { auto: true, background: false, buffer: "70%", keep: { tokens: 8_000 } }
      config.agents["compaction-e2e"].steps = 60
    },
  })
  try {
    const small = await prepareFiles(e2e.workspace, ["01", "02", "23"], 40)
    const trigger = Array.from({ length: 12 }, (_, i) => String(i + 3).padStart(2, "0")) // 03..14
    const trigger2 = Array.from({ length: 8 }, (_, i) => String(i + 15).padStart(2, "0")) // 15..22
    const large = await prepareFiles(e2e.workspace, trigger, 220)
    const large2 = await prepareFiles(e2e.workspace, trigger2, 220)
    addReadFixtures(e2e.proxy.mock, ["01"], small)
    addReadFixtures(e2e.proxy.mock, ["02"], small)
    addReadFixtures(e2e.proxy.mock, trigger, large)
    addReadFixtures(e2e.proxy.mock, trigger2, large2)
    addReadFixtures(e2e.proxy.mock, ["23"], small)
    // Last so it wins over the read fixtures for summary requests.
    e2e.proxy.mock.prependFixture({
      match: { userMessage: /summarize the conversation|Update the existing checkpoint|MUST use this format/ },
      response: { content: SUMMARY },
    })

    const sessionID = await createSession(e2e, "Session-Record-WS-Compaction")
    await waitForRpc(e2e)
    const started = await rpc<{ recording: Recording }>(e2e, "start", { sessionID })
    const recording = started.recording

    await prompt(e2e, sessionID, "TURN_01 read notes/01.md")
    await prompt(e2e, sessionID, "TURN_02 read notes/02.md")
    await prompt(e2e, sessionID, "TURN_03 read notes/03.md through notes/14.md one at a time")
    await prompt(e2e, sessionID, "TURN_15 read notes/15.md through notes/22.md one at a time")
    await prompt(e2e, sessionID, "TURN_23 read notes/23.md")

    const stopped = await rpc<{ recording: Recording }>(e2e, "stop", { recordingID: recording.recordingID })
    expect(stopped.recording.status).toBe("stopped")
    expect(stopped.recording.exchanges).toBeGreaterThanOrEqual(5)

    const records = await readIndex(recording.path)
    const primary = records.filter((record) => record.chain === "primary")
    const compaction = records.filter((record) => record.chain === "compaction")
    const auxiliary = records.filter((record) => record.chain === "auxiliary")

    // Guard first (see ws-e2e.test.ts): a silent HTTP fallback must fail here as a transport
    // failure, not as misleading recorder transport or compaction-count mismatches below.
    const journal = e2e.proxy.mock.getRequests()
    const wsTransports = journal.filter((entry) => entry.method === "WS").length
    if (wsTransports !== primary.length) {
      throw new Error(
        `expected ${primary.length} WebSocket exchanges to the mock, got ${wsTransports} `
        + `(journal: ${JSON.stringify(journal.map((entry) => entry.method))})`,
      )
    }

    // Primary traffic rode the websocket; compaction requests used HTTP. Both are recorded.
    expect(primary.length).toBeGreaterThanOrEqual(10)
    expect(primary.every((record) => record.transport === "websocket")).toBe(true)
    expect(compaction.length).toBeGreaterThanOrEqual(2)
    expect(compaction.every((record) => record.transport === "http" && record.mode === "full")).toBe(true)
    expect(auxiliary.every((record) => record.mode === "full")).toBe(true)

    // The journal saw exactly one provider exchange per recorded call.
    expect(journal).toHaveLength(records.length)
    expect(journal.filter((entry) => entry.method === "WS")).toHaveLength(primary.length)
    expect(journal.filter((entry) => entry.method === "POST")).toHaveLength(records.length - primary.length)

    expect(primary[0]).toMatchObject({ mode: "full", reason: "first", exchange: 1, transport: "websocket" })
    const resets = primary.filter((record) => record.mode === "full" && record.reason === "compaction")
    expect(resets.length).toBeGreaterThanOrEqual(2)
    // Newer builds can append a synthetic user-role notice after compaction, which opens a new
    // recorder exchange for the continuation of the same active turn.
    expect(resets[0]!.exchange).toBeGreaterThan(1)
    // Repeated non-prefix primaries after the same checkpoint are context-rewrites (still full).
    const rewrites = primary.filter((record) => record.mode === "full" && record.reason === "context-rewrite")
    expect(primary.filter((record) => record.mode === "full")).toHaveLength(resets.length + rewrites.length + 1)
    // One recorder reset per completed DB compaction (per distinct checkpoint).
    const db = await openDB(path.join(e2e.root, "opencode.db"))
    expect(db).toBeDefined()
    expect(readMessages(db!, sessionID).filter((message) => message.type === "compaction" && message.data?.status === "completed")).toHaveLength(resets.length)
    db!.close()
    expect(primary.at(-1)?.exchange).toBeGreaterThanOrEqual(5)
    const firstResetBody = await readFile(path.join(recording.path, resets[0]!.machine), "utf8")
    expect(firstResetBody).toContain("TURN_03 read notes/03.md through notes/14.md one at a time")
    expect(firstResetBody).not.toContain("TURN_15 read notes/15.md through notes/22.md one at a time")
    expect(primary.filter((record) => record.mode === "delta").length).toBeGreaterThanOrEqual(4)

    // Every delta chains onto the immediately previous primary record, across transports and resets.
    for (let index = 1; index < primary.length; index += 1) {
      const record = primary[index]!
      if (record.mode === "delta") expect(record.base).toBe(primary[index - 1]!.seq)
    }

    // Byte-exact replay of every primary body from the recorded fulls and deltas.
    const replayed = await replayPrimary(recording.path, records)
    expect(replayed.size).toBe(primary.length)
    for (const record of primary) {
      expect(hash(replayed.get(record.seq)!)).toBe(record.sha256)
    }

    // Human-readable diffs exist and show the file markers flowing in.
    const deltas = primary.filter((record) => record.mode === "delta")
    for (const record of deltas) {
      expect(record.human).toBeDefined()
      const diff = await readFile(path.join(recording.path, record.human!), "utf8")
      expect(diff.length).toBeGreaterThan(0)
    }
    const human = await Promise.all(deltas.map((record) => readFile(path.join(recording.path, record.human!), "utf8")))
    expect(human.some((text) => text.includes("+") && text.includes("MARKER-"))).toBe(true)

    for (const record of records) {
      expect(record.headers.authorization).toBe("[REDACTED]")
      const base = path.basename(record.machine)
      expect(base).not.toContain("response")
      expect(base).toMatch(/^[a-z0-9][a-z0-9._-]*$/u)
      expect(base).not.toContain(" ")
    }

  } finally {
    await e2e.close().catch(() => undefined)
    await rm(output, { recursive: true, force: true })
  }
})
