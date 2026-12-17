import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { blobImageBytes, imageBytes, latestCompaction, openDB, readMessages, resolveDBPath } from "../src/db.js"
import { agentDetail, renderRecall, renderTurn, userDetail } from "../src/format.js"
import { parseImageID, recoverImage } from "../src/images.js"
import { buildSnapshot, readAgentReply, readUserMessage, userSeqByMessageID } from "../src/reader.js"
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

test("reads all messages from the database across multiple compactions", async () => {
  const { root, file } = fixture(120, 20)
  try {
    const db = await openDB(file)
    expect(db).toBeDefined()
    const messages = readMessages(db!, "ses_test")
    expect(messages.filter((message) => message.type === "user")).toHaveLength(120)
    const snapshot = buildSnapshot(db!, "ses_test")
    expect(snapshot.total).toBe(120)
    expect(snapshot.turns[0].seq).toBe(1191)
    expect(snapshot.turns.at(-1)!.seq).toBe(1)
    const text = renderRecall(snapshot)
    expect(text).toContain("--- [U1191]")
    expect(text).toContain("--- [U691]")
    expect(text).toContain("AGENT: A1191")
    expect(text).not.toContain("AGENT-119")
    expect(text).not.toContain("[1 tool call]")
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
    const snapshot = buildSnapshot(db!, "ses_test", 21)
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
    const snapshot = buildSnapshot(db!, "ses_test")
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

test("recovers media: references stored in blob_v2 content-addressed files", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recall-blob-v2-"))
  const file = path.join(root, "opencode.db")
  const blobDir = path.join(root, "data", "blobs")
  const hash = "a".repeat(64)
  fs.mkdirSync(blobDir, { recursive: true })
  fs.writeFileSync(path.join(blobDir, hash), Buffer.from(PNG, "base64"))
  const sqlite = new Database(file)
  sqlite.exec(`
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal));
    CREATE TABLE blob_v2 (id TEXT PRIMARY KEY, session_id TEXT, hash TEXT NOT NULL, mime TEXT NOT NULL, bytes INTEGER NOT NULL);
  `)
  sqlite.prepare("INSERT INTO session_message VALUES (?,?,?,?,?,?)").run(
    "u1", "ses_test", "user", 1, 1000,
    JSON.stringify({ text: "with image", files: [{ mime: "image/png", name: "blob.png", source: { type: "inline" }, uri: `media:${hash}` }] }),
  )
  sqlite.prepare("INSERT INTO blob_v2 VALUES (?,?,?,?,?)").run("blob_1", "ses_test", hash, "image/png", 68)
  sqlite.close()
  try {
    const db = await openDB(file)
    const tempDir = path.join(root, "images")
    const recovered = await recoverImage(db!, "ses_test", "U1.0", { tempDir, blobDir })
    expect(recovered?.mime).toBe("image/png")
    expect(recovered?.name).toBe("blob.png")
    expect(Buffer.from(fs.readFileSync(recovered!.path)).toString("base64")).toBe(PNG)
    expect(await blobImageBytes(db!, { id: "U1.0", seq: 1, index: 0, mime: "image/png", uri: `media:${"b".repeat(64)}` }, { blobDir })).toBeUndefined()
    expect(await blobImageBytes(db!, { id: "U1.0", seq: 1, index: 0, mime: "image/png", uri: "media:../outside" }, { blobDir })).toBeUndefined()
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
    const snapshot = buildSnapshot(db!, "ses_test")
    expect(snapshot.turns).toHaveLength(2)
    expect(snapshot.turns[1].events).toEqual([
      { type: "text", text: "FIRST_FRAGMENT" },
      { type: "text", text: "SECOND_FRAGMENT" },
    ])
    db!.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("adjacent tool calls collapse into one tool event", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recall-tools-"))
  const file = path.join(root, "opencode.db")
  const sqlite = new Database(file)
  sqlite.exec("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL); CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal));")
  sqlite.prepare("INSERT INTO session_message VALUES (?,?,?,?,?,?)").run("u1", "ses_test", "user", 1, 1000, JSON.stringify({ text: "question" }))
  sqlite.prepare("INSERT INTO session_message VALUES (?,?,?,?,?,?)").run("a1", "ses_test", "assistant", 2, 1001, JSON.stringify({}))
  const part = sqlite.prepare("INSERT INTO session_part VALUES (?,?,?,?,?,?)")
  part.run("a1", "ses_test", 0, "text", null, JSON.stringify({ type: "text", text: "BEFORE" }))
  part.run("a1", "ses_test", 1, "tool", "call_1", JSON.stringify({ type: "tool", id: "call_1", name: "read", state: { status: "completed", input: { path: "/a" } } }))
  part.run("a1", "ses_test", 2, "tool", "call_2", JSON.stringify({ type: "tool", id: "call_2", name: "edit", state: { status: "completed", input: { path: "/a" } } }))
  part.run("a1", "ses_test", 3, "text", null, JSON.stringify({ type: "text", text: "AFTER" }))
  sqlite.close()
  try {
    const db = await openDB(file)
    const turn = buildSnapshot(db!, "ses_test").turns[0]
    expect(turn.events.map((event) => event.type)).toEqual(["text", "tools", "text"])
    expect(turn.events[1].type === "tools" && turn.events[1].calls.map((call) => call.name)).toEqual(["read", "edit"])
    expect(renderTurn(turn)).toContain("question")
    expect(renderTurn(turn)).toContain("AGENT: A1")
    expect(renderTurn(turn)).not.toContain("BEFORE")
    expect(renderTurn(turn)).not.toContain("AFTER")
    expect(renderTurn(turn)).not.toContain("[2 tool calls]")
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
    expect(await recoverImage(db!, "ses_other", "U21.0", options)).toBeUndefined()
    expect(await recoverImage(db!, "ses_test", "U21.9", options)).toBeUndefined()
    expect(await recoverImage(db!, "ses_test", "not-an-id", options)).toBeUndefined()
    db!.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("renderRecall honors the character budget with whole turns", async () => {
  const { root, file } = fixture(20)
  try {
    const db = await openDB(file)
    const snapshot = buildSnapshot(db!, "ses_test")
    const capped = renderRecall(snapshot, { maxChars: 1_200 })
    expect(capped.length).toBeLessThanOrEqual(1_200 + 200)
    const shown = (capped.match(/--- \[U\d+\]/g) ?? []).length
    const header = Number(capped.match(/\((\d+) of 20 user turns\)/)?.[1] ?? -1)
    expect(header).toBe(shown)
    expect(shown).toBeLessThan(20)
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
    const a = buildSnapshot(db!, "ses_a")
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

test("agent and user detail tools return full raw JSON", async () => {
  const { root, file } = fixture(3)
  try {
    const db = await openDB(file)
    const agent = readAgentReply(db!, "ses_test", "A1")!
    const user = readUserMessage(db!, "ses_test", "U21")!
    const agentJSON = agentDetail(agent) as any
    expect(agentJSON.seq).toBe(1)
    expect(agentJSON.events[0]).toEqual({ type: "text", text: "AGENT-0" })
    expect(agentJSON.events[1].type).toBe("tools")
    expect(agentJSON.events[1].calls[0].name).toBe("shell")
    expect(agentJSON.events[1].calls[0].state.input.command).toContain("bun run check")
    expect(agentJSON.events[1].calls[0].state.status).toBe("completed")

    const userJSON = userDetail(user) as any
    expect(userJSON.seq).toBe(21)
    expect(userJSON.text).toContain("USER-2")
    expect(userJSON.files.map((file: any) => file.id)).toEqual(["U21.0", "U21.1"])
    expect(userJSON.files[0].mime).toBe("image/png")
    db!.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("detail JSON never truncates agent or user text", () => {
  const text = "X".repeat(60_000)
  const agent = agentDetail({
    seq: 1,
    createdAt: 0,
    userText: "",
    images: [],
    events: [{ type: "text", text }],
  }) as any
  const user = userDetail({
    seq: 1,
    createdAt: 0,
    userText: text,
    images: [],
    events: [],
  }) as any
  expect(agent.events[0].text).toHaveLength(60_000)
  expect(user.text).toHaveLength(60_000)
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

test("parse IDs accept only positive A/U seqs", () => {
  expect(parseAgentID("A12")).toBe(12)
  expect(parseUserID("U12")).toBe(12)
  expect(parseAgentID("A0")).toBeUndefined()
  expect(parseUserID("U-1")).toBeUndefined()
  expect(parseAgentID("A1.0")).toBeUndefined()
  expect(parseUserID("A1")).toBeUndefined()
})

test("renderTurn keeps user text and replaces the whole agent reply with A<seq>", () => {
  const turn = {
    seq: 1,
    createdAt: 0,
    userText: "U".repeat(10_000),
    images: [],
    events: [
      { type: "text" as const, text: "A".repeat(10_000) },
      { type: "tools" as const, calls: [{ name: "shell", state: { status: "completed", input: { command: "SECRET" } } }] },
      { type: "text" as const, text: "AFTER" },
    ],
  }
  const rendered = renderTurn(turn)
  expect(rendered.length).toBeGreaterThan(10_000)
  expect(rendered).toContain("U".repeat(10_000))
  expect(rendered).not.toContain("…")
  expect(rendered).toContain("AGENT: A1")
  expect(rendered).not.toContain("A".repeat(100))
  expect(rendered).not.toContain("[1 tool call]")
  expect(rendered).not.toContain("AFTER")
  expect(rendered).not.toContain("SECRET")
})

test("renderRecall keeps the newest oversized turn whole and omits older turns", () => {
  const turn = (seq: number, text: string) => ({
    seq,
    createdAt: seq,
    userText: text,
    images: [],
    events: [{ type: "text" as const, text: "AGENT_TEXT" }],
  })
  const snapshot = { sessionID: "ses", turns: [turn(2, "NEWEST_" + "N".repeat(2_000)), turn(1, "OLDER")], total: 2 }
  const text = renderRecall(snapshot, { maxChars: 700 })
  expect(text).toContain("NEWEST_")
  expect(text).toContain("N".repeat(2_000))
  expect(text).toContain("AGENT: A2")
  expect(text).not.toContain("AGENT_TEXT")
  expect(text).not.toContain("OLDER")
  expect(text.length).toBeGreaterThan(700)
})

test("image ID list is capped", () => {
  const ids = Array.from({ length: 30 }, (_, i) => ({ id: `U1.${i}`, seq: 1, index: i, mime: "image/png" }))
  const rendered = renderTurn({ seq: 1, createdAt: 0, userText: "x", images: ids, events: [] })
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
    const snapshot = buildSnapshot(db!, "ses_test")
    const events = snapshot.turns[0].events
    expect(events.some((event) => event.type === "text" && event.text === "INLINE_TEXT")).toBe(true)
    const tools = events.find((event) => event.type === "tools")
    expect(tools?.type === "tools" && tools.calls[0].name).toBe("shell")
    db!.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
