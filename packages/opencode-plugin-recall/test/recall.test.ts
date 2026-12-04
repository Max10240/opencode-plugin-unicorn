import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { imageBytes, latestCompaction, openDB, readMessages, resolveDBPath } from "../src/db.js"
import { aggregateLines, compactArgs, renderRecall, renderTurn, toolSummary, truncate } from "../src/format.js"
import { exposedIDs } from "../src/ids.js"
import { parseImageID, recoverImage } from "../src/images.js"
import { buildSnapshot, readAgentReply, readUserMessage, userSeqByMessageID } from "../src/reader.js"
import { selectInjectedTurns } from "../src/strategy.js"
import { parseAgentID, parseUserID } from "../src/types.js"

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="

function fixture(turns: number, compactEvery = 0) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recall-unit-"))
  const file = path.join(root, "opencode.db")
  const sqlite = new Database(file)
  sqlite.exec(`
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal));
    CREATE TABLE blob (hash TEXT PRIMARY KEY, mime TEXT NOT NULL, bytes INTEGER NOT NULL, data BLOB NOT NULL, time_created INTEGER NOT NULL);
  `)
  const insert = sqlite.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)")
  const insertPart = sqlite.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?)")
  for (let index = 0; index < turns; index++) {
    const seq = index * 10 + 1
    const withImage = index === 2
    const data = {
      text: `USER-${index}`,
      ...(withImage ? { files: [{ data: PNG, mime: "image/png", name: "shot.png" }, { data: PNG, mime: "image/jpeg", name: "second.jpg" }] } : {}),
    }
    insert.run(`msg_${seq}`, "ses_test", "user", seq, 1000 + seq, JSON.stringify(data))
    insertPart.run(`msg_${seq + 1}`, "ses_test", 0, "text", null, JSON.stringify({ type: "text", text: `AGENT-${index}` }))
    insertPart.run(`msg_${seq + 1}`, "ses_test", 1, "tool", "call_1", JSON.stringify({
      type: "tool",
      id: "call_1",
      name: index % 2 === 0 ? "shell" : "write",
      state: { status: "completed", input: index % 2 === 0 ? { command: `bun run check ${"x".repeat(300)}` } : { file_path: `/repo/file-${index}.ts`, content: "SECRET" } },
    }))
    sqlite.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)").run(`msg_${seq + 1}`, "ses_test", "assistant", seq + 1, 1001 + seq, JSON.stringify({}))
    if (compactEvery > 0 && (index + 1) % compactEvery === 0) {
      sqlite.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)").run(`msg_c_${index}`, "ses_test", "compaction", seq + 2, 1002 + seq, JSON.stringify({ status: "completed", reason: "auto", summary: "summary" }))
    }
  }
  sqlite.close()
  return { root, file }
}

test("truncates long values with head and tail", () => {
  const value = "A".repeat(100) + "B".repeat(100)
  const result = truncate(value, 120)
  expect(result).toHaveLength(120)
  expect(result.slice(0, 80)).toBe(value.slice(0, 80))
  expect(result.slice(-39)).toBe(value.slice(-39))
  expect(result.match(/…/g)).toHaveLength(1)
})

test("file tools keep only the path", () => {
  expect(compactArgs("write", { file_path: "/repo/a.ts", content: "SECRET" })).toBe("path=/repo/a.ts")
  expect(compactArgs("edit", { path: "/repo/b.ts", oldString: "SECRET" })).toBe("path=/repo/b.ts")
  expect(compactArgs("shell", { command: "x".repeat(300) })).toContain("…")
})

test("reads all messages from the database across multiple compactions", async () => {
  const { root, file } = fixture(120, 20)
  try {
    const db = await openDB(file)
    expect(db).toBeDefined()
    const messages = readMessages(db!, "ses_test")
    expect(messages.filter((message) => message.type === "user")).toHaveLength(120)
    const snapshot = buildSnapshot(db!, "ses_test", 200)
    expect(snapshot.total).toBe(120)
    expect(snapshot.turns[0].seq).toBe(1191)
    expect(snapshot.turns.at(-1)!.seq).toBe(1)
    const text = renderRecall(snapshot, { limit: 50 })
    expect(text).toContain("--- [U1191]")
    expect(text).not.toContain("--- [U691]")
    expect(text).not.toContain("SECRET")
    db!.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("snapshot stops before the kept tail of the newest compaction", async () => {
  const { root, file } = fixture(5)
  try {
    const db = await openDB(file)
    const snapshot = buildSnapshot(db!, "ses_test", 200, 21)
    expect(snapshot.total).toBe(2)
    expect(snapshot.turns.map((turn) => turn.seq)).toEqual([11, 1])
    db!.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("latest compaction reports the start of its kept tail", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recall-boundary-"))
  const file = path.join(root, "opencode.db")
  const sqlite = new Database(file)
  sqlite.exec(`
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal));
    CREATE TABLE blob (hash TEXT PRIMARY KEY, mime TEXT NOT NULL, bytes INTEGER NOT NULL, data BLOB NOT NULL, time_created INTEGER NOT NULL);
  `)
  const row = sqlite.prepare("INSERT INTO session_message VALUES (?,?,?,?,?,?)")
  row.run("u1", "ses_test", "user", 1, 1000, JSON.stringify({ text: "one" }))
  row.run("a1", "ses_test", "assistant", 2, 1001, JSON.stringify({}))
  row.run("u2", "ses_test", "user", 3, 1002, JSON.stringify({ text: "two" }))
  row.run("a2", "ses_test", "assistant", 4, 1003, JSON.stringify({}))
  row.run("c1", "ses_test", "compaction", 5, 1004, JSON.stringify({ status: "completed", metadata: { keepID: "u2" } }))
  sqlite.close()
  try {
    const db = await openDB(file)
    expect(latestCompaction(db!, "ses_test")).toEqual({ seq: 5, keepSeq: 3 })
    db!.close()
    const write = new Database(file)
    write.prepare("INSERT INTO session_message VALUES (?,?,?,?,?,?)").run(
      "c2", "ses_test", "compaction", 6, 1005, JSON.stringify({ status: "completed" }),
    )
    write.close()
    const again = await openDB(file)
    expect(latestCompaction(again!, "ses_test")).toEqual({ seq: 6 })
    again!.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("image IDs map to the right image and recover bytes from the database", async () => {
  const { root, file } = fixture(5)
  try {
    const db = await openDB(file)
    const snapshot = buildSnapshot(db!, "ses_test", 200)
    const turn = snapshot.turns.find((item) => item.images.length > 0)!
    expect(turn.images.map((image) => image.id)).toEqual(["U21.0", "U21.1"])
    expect(renderTurn(turn)).toContain("Image IDs: U21.0, U21.1")
    const tempDir = path.join(root, "images")
    const first = await recoverImage(db!, "ses_test", "U21.0", { tempDir })
    const second = await recoverImage(db!, "ses_test", "U21.1", { tempDir })
    expect(first?.path).toBe(path.join(tempDir, "ses_test", "U21.0.png"))
    expect(second?.path).toBe(path.join(tempDir, "ses_test", "U21.1.jpg"))
    expect(first?.mime).toBe("image/png")
    expect(Buffer.from(fs.readFileSync(first!.path)).toString("base64")).toBe(PNG)
    const ref = snapshot.turns.find((item) => item.images.length > 0)!.images[0]
    expect(Buffer.from(imageBytes(db!, ref)!.bytes).toString("base64")).toBe(PNG)
    db!.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("one user turn keeps every agent reply fragment until the next user message", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recall-fragment-"))
  const file = path.join(root, "opencode.db")
  const sqlite = new Database(file)
  sqlite.exec("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL); CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal));")
  const row = sqlite.prepare("INSERT INTO session_message VALUES (?,?,?,?,?,?)")
  row.run("u1", "ses_test", "user", 1, 1000, JSON.stringify({ text: "question" }))
  row.run("a1", "ses_test", "assistant", 2, 1001, JSON.stringify({}))
  row.run("i1", "ses_test", "idle", 3, 1002, JSON.stringify({}))
  row.run("a2", "ses_test", "assistant", 4, 1003, JSON.stringify({}))
  row.run("u2", "ses_test", "user", 5, 1004, JSON.stringify({ text: "next question" }))
  const part = sqlite.prepare("INSERT INTO session_part VALUES (?,?,?,?,?,?)")
  part.run("a1", "ses_test", 0, "text", null, JSON.stringify({ type: "text", text: "FIRST_FRAGMENT" }))
  part.run("a2", "ses_test", 0, "text", null, JSON.stringify({ type: "text", text: "SECOND_FRAGMENT" }))
  sqlite.close()
  try {
    const db = await openDB(file)
    const snapshot = buildSnapshot(db!, "ses_test", 200)
    expect(snapshot.turns).toHaveLength(2)
    expect(snapshot.turns[1].assistantText).toEqual(["FIRST_FRAGMENT", "SECOND_FRAGMENT"])
    db!.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("image IDs disappear after their user rows are deleted", async () => {
  const { root, file } = fixture(3)
  try {
    const first = await openDB(file)
    expect(await recoverImage(first!, "ses_test", "U21.0", { tempDir: path.join(root, "images") })).toBeDefined()
    first!.close()
    const write = new Database(file)
    write.prepare("DELETE FROM session_message WHERE session_id = 'ses_test' AND seq >= 21").run()
    write.close()
    const after = await openDB(file)
    expect(await recoverImage(after!, "ses_test", "U21.0", { tempDir: path.join(root, "images") })).toBeUndefined()
    after!.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("image ID parsing rejects malformed and unsafe ids", () => {
  expect(parseImageID("U21.0")).toEqual({ seq: 21, index: 0 })
  expect(parseImageID("U21")).toBeUndefined()
  expect(parseImageID("U21.-1")).toBeUndefined()
  expect(parseImageID("U-1.0")).toBeUndefined()
  expect(parseImageID("../../etc/passwd")).toBeUndefined()
  expect(parseImageID("U21.0.extra")).toBeUndefined()
})

test("image recovery never returns bytes for another session or an out-of-range index", async () => {
  const { root, file } = fixture(5)
  try {
    const db = await openDB(file)
    const options = { tempDir: path.join(root, "images") }
    expect((await recoverImage(db!, "ses_test", "U21.0", options))?.path).toBeTypeOf("string")
    // Another session must not be able to resolve this session's image id.
    expect(await recoverImage(db!, "ses_other", "U21.0", options)).toBeUndefined()
    // Index beyond the images present in the turn.
    expect(await recoverImage(db!, "ses_test", "U21.9", options)).toBeUndefined()
    // Malformed ids never reach the database.
    expect(await recoverImage(db!, "ses_test", "not-an-id", options)).toBeUndefined()
    db!.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("renderRecall honors offset and the character budget, noting omitted turns", async () => {
  const { root, file } = fixture(20)
  try {
    const db = await openDB(file)
    const snapshot = buildSnapshot(db!, "ses_test", 200)
    const first = renderRecall(snapshot, { limit: 5, offset: 0, maxChars: 5_000 })
    const second = renderRecall(snapshot, { limit: 5, offset: 5, maxChars: 5_000 })
    expect(first).toContain("offset 0")
    expect(second).toContain("offset 5")
    expect(first.match(/--- \[U\d+\]/g)).toEqual(["--- [U191]", "--- [U181]", "--- [U171]", "--- [U161]", "--- [U151]"])
    expect(second.match(/--- \[U\d+\]/g)).toEqual(["--- [U141]", "--- [U131]", "--- [U121]", "--- [U111]", "--- [U101]"])
    const capped = renderRecall(snapshot, { limit: 20, maxChars: 1_200 })
    expect(capped.length).toBeLessThanOrEqual(1_200 + 160)
    expect(capped).toContain("older turns omitted")
    const shown = (capped.match(/--- \[U\d+\]/g) ?? []).length
    const omitted = Number(capped.match(/\[(\d+) older turns omitted/)?.[1] ?? -1)
    expect(omitted).toBe(20 - shown)
    db!.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("snapshot and reads are scoped to one session", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recall-scope-"))
  const file = path.join(root, "opencode.db")
  const sqlite = new Database(file)
  sqlite.exec("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL); CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal));")
  const row = sqlite.prepare("INSERT INTO session_message VALUES (?,?,?,?,?,?)")
  row.run("m1", "ses_a", "user", 1, 1000, JSON.stringify({ text: "A_ONLY" }))
  row.run("m2", "ses_b", "user", 1, 1000, JSON.stringify({ text: "B_ONLY" }))
  sqlite.close()
  try {
    const db = await openDB(file)
    const a = buildSnapshot(db!, "ses_a", 200)
    expect(a.total).toBe(1)
    expect(renderRecall(a)).toContain("A_ONLY")
    expect(renderRecall(a)).not.toContain("B_ONLY")
    db!.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("resolves OPENCODE_DB before XDG defaults", () => {
  const previous = process.env.OPENCODE_DB
  process.env.OPENCODE_DB = "/tmp/custom.opencode.db"
  try {
    expect(resolveDBPath({})).toBe("/tmp/custom.opencode.db")
    expect(resolveDBPath({ dbPath: "/tmp/override.db" })).toBe("/tmp/override.db")
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_DB
    else process.env.OPENCODE_DB = previous
  }
})

test("injection strategies cap turns without dropping recent history", () => {
  const turn = (seq: number) => ({
    seq,
    createdAt: seq,
    userText: `U${seq}`,
    images: [],
    assistantText: [],
    calls: [],
    counts: { commands: 0, edits: 0, reads: 0 },
  })
  const snapshot = { sessionID: "ses", turns: [turn(5), turn(4), turn(3), turn(2), turn(1)], total: 5 }
  const important = new Set([5, 3])
  expect(selectInjectedTurns(snapshot, important, "recent", 2).map((item) => item.seq)).toEqual([5, 4])
  expect(selectInjectedTurns(snapshot, important, "recent", 3).map((item) => item.seq)).toEqual([5, 4, 3])
  expect(selectInjectedTurns(snapshot, important, "important", 2).map((item) => item.seq)).toEqual([5, 3])
})

test("identical rendered tool lines collapse into xN", () => {
  const line = "  · shell(command=bun run check)"
  expect(aggregateLines([line, "other", line, line])).toEqual([`${line} x3`, "other"])
})

test("pending and completed calls with identical input are not collapsed", () => {
  const part = (status: string) => ({ name: "shell", state: { status, input: { command: "bun run check" } } })
  const done = toolSummary(part("completed"))!
  const pending = toolSummary(part("running"))!
  expect(done.status).toBe("ok")
  expect(pending.status).toBe("pending")
  const line = (summary: typeof done) => `  · ${summary.name}(${summary.args})${summary.status && summary.status !== "ok" ? ` [${summary.status}]` : ""}`
  expect(aggregateLines([line(done), line(pending)])).toHaveLength(2)
})

test("reference mode keeps user text and replaces agent content with a stable ID", () => {
  const turn = {
    seq: 12,
    createdAt: 0,
    userText: "USER_REFERENCE_KEEP",
    images: [],
    assistantText: ["SECRET_AGENT_TEXT"],
    calls: [{ name: "shell", args: "command=SECRET_TOOL_ARGS", status: "ok" as const }],
    counts: { commands: 1, edits: 0, reads: 0 },
  }
  const rendered = renderTurn(turn, { agentMode: "reference", maxUserChars: 1_000 })
  expect(rendered).toContain("USER_REFERENCE_KEEP")
  expect(rendered).toContain("AGENT: A12")
  expect(rendered).not.toContain("SECRET_AGENT_TEXT")
  expect(rendered).not.toContain("SECRET_TOOL_ARGS")
})

test("agent and user IDs read one turn without loading the transcript", async () => {
  const { root, file } = fixture(3)
  try {
    const db = await openDB(file)
    const agent = readAgentReply(db!, "ses_test", "A1")
    const user = readUserMessage(db!, "ses_test", "U1")
    expect(agent?.assistantText).toContain("AGENT-0")
    expect(agent?.calls[0].name).toBe("shell")
    expect(user?.userText).toBe("USER-0")
    expect(readAgentReply(db!, "ses_test", "A2")).toBeUndefined()
    expect(readUserMessage(db!, "ses_test", "U2")).toBeUndefined()
    expect(readAgentReply(db!, "ses_test", "A1; DROP TABLE session_message")).toBeUndefined()
    expect(readAgentReply(db!, "ses_other", "A1")).toBeUndefined()
    db!.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("stored user message IDs map to seqs within their session", async () => {
  const { root, file } = fixture(3)
  try {
    const db = await openDB(file)
    expect(userSeqByMessageID(db!, "ses_test", "msg_1")).toBe(1)
    expect(userSeqByMessageID(db!, "ses_test", "msg_21")).toBe(21)
    expect(userSeqByMessageID(db!, "ses_test", "missing")).toBeUndefined()
    expect(userSeqByMessageID(db!, "ses_other", "msg_1")).toBeUndefined()
    db!.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("exposed IDs ignore header examples and include rendered turns and images", () => {
  const text = [
    "## Recalled conversation before compaction",
    'read one with read_agent_reply_for_recall_message_only({ ids: ["A12"] }).',
    'A truncated user message can be read with read_user_message_for_recall_message_only({ ids: ["U12"] }).',
    "--- [U3] 2026-12-04T10:00:00.000Z ---",
    "USER:",
    "hello",
    "AGENT: A3",
    "Image IDs: U3.0, U3.1",
    "--- [U1] 2026-12-04T09:00:00.000Z ---",
    "USER:",
    "older",
    "AGENT: A1 · 2 tools · done",
    "",
  ].join("\n")
  expect([...exposedIDs(text)].sort()).toEqual(["A1", "A3", "U1", "U3", "U3.0", "U3.1"])
})

test("parse IDs accept only positive A/U seqs", () => {
  expect(parseAgentID("A12")).toBe(12)
  expect(parseUserID("U12")).toBe(12)
  expect(parseAgentID("A0")).toBeUndefined()
  expect(parseUserID("U-1")).toBeUndefined()
  expect(parseAgentID("A1.0")).toBeUndefined()
  expect(parseUserID("A1")).toBeUndefined()
})

test("renderTurn caps long user and agent text", () => {
  const turn = {
    seq: 1, createdAt: 0,
    userText: "U".repeat(10_000),
    images: [],
    assistantText: ["A".repeat(10_000)],
    calls: [],
    counts: { commands: 0, edits: 0, reads: 0 },
  }
  const rendered = renderTurn(turn, { agentMode: "full", maxTextChars: 100, maxUserChars: 100 })
  expect(rendered.length).toBeLessThan(1_000)
  expect(rendered).toContain("…")
})

test("truncate works by code point so emoji are not split", () => {
  const value = "😀".repeat(200)
  const result = truncate(value, 10)
  expect(Array.from(result).length).toBe(10)
  expect(result).not.toContain("\uD83D")
})

test("image ID list is capped", () => {
  const ids = Array.from({ length: 30 }, (_, i) => ({ id: `U1.${i}`, seq: 1, index: i, mime: "image/png" }))
  const rendered = renderTurn({ seq: 1, createdAt: 0, userText: "x", images: ids, assistantText: [], calls: [], counts: { commands: 0, edits: 0, reads: 0 } })
  expect(rendered).toContain("+10 more")
})

test("mixed inline and split assistant parts are both read", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recall-mixed-"))
  const file = path.join(root, "opencode.db")
  const sqlite = new Database(file)
  sqlite.exec("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL); CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal));")
  sqlite.prepare("INSERT INTO session_message VALUES (?,?,?,?,?,?)").run("u1", "ses_test", "user", 1, 1, JSON.stringify({ text: "q" }))
  sqlite.prepare("INSERT INTO session_message VALUES (?,?,?,?,?,?)").run("a1", "ses_test", "assistant", 2, 2, JSON.stringify({ content: [{ type: "text", text: "INLINE_TEXT" }] }))
  sqlite.prepare("INSERT INTO session_part VALUES (?,?,?,?,?,?)").run("a1", "ses_test", 0, "tool", "call_1", JSON.stringify({ type: "tool", id: "call_1", name: "shell", state: { status: "completed", input: { command: "echo hi" }, content: [{ type: "text", text: "ok" }] } }))
  sqlite.close()
  try {
    const db = await openDB(file)
    const snapshot = buildSnapshot(db!, "ses_test", 200)
    expect(snapshot.turns[0].assistantText).toContain("INLINE_TEXT")
    expect(snapshot.turns[0].calls[0].name).toBe("shell")
    db!.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
