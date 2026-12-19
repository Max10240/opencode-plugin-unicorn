import { expect, setDefaultTimeout, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { applyByteDelta } from "../packages/opencode-plugin-session-record/src/wire.js"
import { openDB, readMessages } from "../packages/opencode-plugin-recall/src/db.js"
import { latestCompaction } from "../packages/opencode-plugin-recall/src/db.js"
import { createOpenCodeE2E } from "../packages/opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, prompt, waitFor } from "../packages/opencode-plugin-show-img/test/e2e-utils.js"

setDefaultTimeout(300_000)

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../packages/opencode-plugin-unicorn/dist")
const RECORD_RPC = "max10240.session-record"

type E2E = Awaited<ReturnType<typeof createOpenCodeE2E>>

type Recording = { recordingID: string; sessionID: string; path: string; status: string }

type IndexRecord = {
  seq: number
  chain: string
  mode: "full" | "delta"
  reason?: string
  exchange: number
  machine: string
  sha256: string
}

function hash(value: Buffer) {
  return createHash("sha256").update(value).digest("hex")
}

function locationQuery(e2e: E2E) {
  return `?location[directory]=${encodeURIComponent(e2e.workspace)}`
}

async function recordRpc<T>(e2e: E2E, method: string, input: unknown): Promise<T> {
  const result = await api<{ output?: T }>(e2e, `/api/rpc/${RECORD_RPC}/${method}${locationQuery(e2e)}`, { input })
  return result.output as T
}

async function waitForRecord(e2e: E2E) {
  await waitFor(async () => {
    try {
      await recordRpc(e2e, "list", {})
      return true
    } catch {
      return false
    }
  }, "session-record RPC did not become available")
}

async function readIndex(recordingPath: string): Promise<IndexRecord[]> {
  const text = await readFile(path.join(recordingPath, "requests.jsonl"), "utf8")
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as IndexRecord)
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
      if (!base) throw new Error(`delta ${record.seq} has no base`)
      base = applyByteDelta(base, JSON.parse(await readFile(path.join(recordingPath, record.machine), "utf8")))
    }
    if (hash(base) !== record.sha256) throw new Error(`replay hash mismatch at ${record.seq}`)
    result.set(record.seq, base)
  }
  return result
}

function bodyText(value: unknown): string {
  const parts: string[] = []
  const visit = (item: unknown) => {
    if (typeof item === "string") parts.push(item)
    else if (Array.isArray(item)) item.forEach(visit)
    else if (typeof item === "object" && item !== null) Object.values(item).forEach(visit)
  }
  visit(value)
  return parts.join("\n")
}

async function instruction(e2e: E2E, sessionID: string, key: string): Promise<string> {
  const result = await api<{ data: Array<{ key: string; value?: string }> }>(
    e2e,
    `/api/experimental/session/${sessionID}/instructions/entries`,
  )
  return result.data.find((entry) => entry.key === key)?.value ?? ""
}

function turnAnchors(text: string): number[] {
  return [...text.matchAll(/^--- \[U(\d+)\] \d{4}-\d{2}-\d{2}T[^\n]* ---\nUSER:/gm)].map((match) => Number(match[1]))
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
  mock.prependFixture({
    match: { userMessage: /Here is the (first message of the conversation|conversation so far)/ },
    response: { content: "Active Compaction E2E" },
  })
}

test("mid-turn compaction updates Recall and keeps Memories, without losing pre-boundary user turns", async () => {
  const output = await mkdtemp(path.join(os.tmpdir(), "active-compaction-record-"))
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { sessionRecord: { directory: output } },
    configure(config) {
      config.providers.openai.models["gpt-5.6-luna"].limit = { context: 128_000, input: 128_000, output: 4_000 }
      config.compaction = { auto: true, background: false, buffer: "70%", keep: { tokens: 8_000 } }
      config.agents["compaction-e2e"].steps = 40
      config.providers.openai.models["gpt-5.6-luna"].capabilities = { tools: true, input: ["text"], output: ["text"] }
    },
  })
  try {
    const seed = ["01", "02", "03", "04"]
    const trigger = Array.from({ length: 12 }, (_, index) => String(index + 5).padStart(2, "0"))
    const tail = ["17", "18"]
    const file = await prepareFiles(e2e.workspace, [...seed, ...trigger, ...tail], 40)
    const long = await prepareFiles(e2e.workspace, trigger, 220)
    const tailFile = await prepareFiles(e2e.workspace, tail, 40)
    for (const name of seed) addReadFixtures(e2e.proxy.mock, [name], file, "TURN_" + name + " read notes/" + name + ".md")
    addReadFixtures(e2e.proxy.mock, trigger, long, "TURN_05 read notes/05.md through notes/16.md one at a time")
    for (const name of tail) addReadFixtures(e2e.proxy.mock, [name], tailFile, "TURN_" + name + " read notes/" + name + ".md")

    const sessionID = await createSession(e2e, "Active-Compaction")
    await waitForRecord(e2e)
    const started = await recordRpc<{ recording: Recording }>(e2e, "start", { sessionID })
    const recording = started.recording
    expect(recording.status).toBe("recording")

    await prompt(e2e, sessionID, "TURN_01 read notes/01.md")
    await prompt(e2e, sessionID, "TURN_02 read notes/02.md")
    await prompt(e2e, sessionID, "TURN_03 read notes/03.md")
    await prompt(e2e, sessionID, "TURN_04 read notes/04.md")

    const query = locationQuery(e2e)
    const listed = await api<{ output: { turns: Array<{ seq: number; text: string }> } }>(
      e2e,
      `/api/rpc/max10240.memories/messages${query}`,
      { input: { sessionID, directory: e2e.workspace } },
    )
    const memorySeqs = listed.output.turns
      .filter((turn) => /TURN_0[12] /.test(turn.text))
      .map((turn) => turn.seq)
    expect(memorySeqs).toHaveLength(2)
    await api(e2e, `/api/rpc/max10240.memories/add${query}`, {
      input: { sessionID, directory: e2e.workspace, seqs: memorySeqs },
    })
    const memoryInstruction = await instruction(e2e, sessionID, "memories.important")
    expect(memoryInstruction).toContain("TURN_01")
    expect(memoryInstruction).toContain("TURN_02")

    await prompt(e2e, sessionID, "TURN_05 read notes/05.md through notes/16.md one at a time")
    await prompt(e2e, sessionID, "TURN_17 read notes/17.md")
    await prompt(e2e, sessionID, "TURN_18 read notes/18.md")

    const stopped = await recordRpc<{ recording: Recording }>(e2e, "stop", { recordingID: recording.recordingID })
    expect(stopped.recording.status).toBe("stopped")

    const records = await readIndex(recording.path)
    const primary = records.filter((record) => record.chain === "primary")
    const resets = primary.filter((record) => record.mode === "full" && record.reason === "compaction")
    // Recorder reset labels depend on capture/event ordering; the DB compaction count below
    // is the exact-count authority. Here only the first reset must land in the fifth prompt.
    expect(resets.length).toBeGreaterThan(0)
    const reset = resets[0]!
    expect(primary.indexOf(reset)).toBeGreaterThan(0)
    expect(primary.indexOf(reset)).toBeLessThan(primary.length - 1)

    const recallInstruction = await instruction(e2e, sessionID, "recall.messages")
    expect(recallInstruction).toContain("## Earlier conversation")
    const bodies = await replayPrimary(recording.path, records)
    const resetText = bodyText(JSON.parse(bodies.get(reset.seq)!.toString()))
    // The fifth prompt is the long read chain; the reset must happen inside that active turn.
    // Newer builds can append a synthetic user-role notice after compaction, which opens an
    // extra recorder exchange even though the reset still belongs to the fifth prompt.
    expect(resetText).toContain("TURN_05 read notes/05.md through notes/16.md one at a time")
    expect(resetText).not.toContain("TURN_17 read notes/17.md")
    expect(resetText).not.toContain("TURN_18 read notes/18.md")
    expect(resetText).toContain(recallInstruction)
    expect(resetText).toContain(memoryInstruction)

    for (const record of primary.slice(primary.indexOf(reset))) {
      const text = bodyText(JSON.parse(bodies.get(record.seq)!.toString()))
      expect(text).toContain(recallInstruction)
      expect(text).toContain(memoryInstruction)
    }

    const db = await openDB(path.join(e2e.root, "opencode.db"))
    expect(db).toBeDefined()
    const boundary = latestCompaction(db!, sessionID)
    expect(boundary?.keepSeq).toBeNumber()
    const allMessages = readMessages(db!, sessionID)
    expect(allMessages.filter((message) => message.type === "compaction")).toHaveLength(1)
    const expected = allMessages
      .filter((message) => message.type === "user" && message.seq < boundary!.keepSeq!)
      .map((message) => message.seq)
      .sort((left, right) => right - left)
    expect(expected.length).toBeGreaterThan(0)
    expect(turnAnchors(recallInstruction)).toEqual(expected)
    for (const seq of expected) expect(recallInstruction).toContain(`--- [U${seq}]`)
    for (const message of allMessages) {
      if (message.type === "user" && expected.includes(message.seq)) {
        // User text is never truncated: even the largest prompt appears verbatim.
        expect(recallInstruction).toContain(String(message.data.text ?? "").trim())
      }
    }

    // The kept tail is still in the active context after compaction, but it is not part of
    // Recall's summarized prefix. This is exactly why the last few pre-compaction prompts can
    // be absent from the Recall panel without being lost.
    const kept = allMessages.filter((message) => message.type === "user" && message.seq >= boundary!.keepSeq!)
    expect(kept.length).toBeGreaterThan(0)
    const panel = await api<{ output: { text: string; turns: Array<{ seq: number }> } }>(
      e2e,
      `/api/rpc/max10240.recall/panel${locationQuery(e2e)}`,
      { input: { sessionID, directory: e2e.workspace } },
    )
    expect(panel.output.text).toBe(recallInstruction)
    expect(panel.output.turns.map((turn) => turn.seq)).toEqual(expected)
    let keptInReset = 0
    for (const message of kept) {
      const text = String(message.data.text ?? "").trim()
      if (!resetText.includes(text)) continue
      keptInReset++
      expect(recallInstruction).not.toContain(text)
    }
    // The kept tail that is still in the compacted context is exactly what the panel omits.
    expect(keptInReset).toBeGreaterThan(0)
    db!.close()
  } finally {
    await e2e.close()
    await rm(output, { recursive: true, force: true })
  }
})
