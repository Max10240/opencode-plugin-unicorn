import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { openHistoryReader, rowToCostMessage } from "../src/history.js"

test("reads only terminal billable rows and supports completed-seq deltas", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opencode-usage-hist-"))
  const dbPath = path.join(dir, "test.db")
  try {
    const { Database } = await import("bun:sqlite")
    const db = new Database(dbPath, { create: true })
    db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL)")
    const insert = (id: string, seq: number, type: string, data: unknown) =>
      db.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", [id, "ses_h", seq, type, seq * 100, JSON.stringify(data)])
    insert("m1", 1, "assistant", { text: "x".repeat(1000), time: { completed: 110 } })
    insert("m2", 2, "user", { text: "ignored" })
    insert("m3", 3, "assistant", { time: { completed: 310 } })
    insert("m4", 4, "compaction", { status: "completed", time: { completed: 410 } })
    insert("m5", 5, "tool", { text: "ignored" })
    insert("m6", 6, "assistant", { time: { created: 600 } })
    insert("m7", 7, "compaction", { status: "running" })
    db.close()
    const reader = await openHistoryReader(dbPath)
    expect(reader).toBeDefined()
    const all = await reader!.rows("ses_h")
    expect(all.map((row) => row.id)).toEqual(["m1", "m3", "m4"])
    const delta = await reader!.rows("ses_h", 3)
    expect(delta.map((row) => row.id)).toEqual(["m4"])
    const message = rowToCostMessage(all[0]!)
    expect(message).toMatchObject({ id: "m1", type: "assistant", time: { created: 100, completed: 110 } })
    expect(message.time?.completed).toBe(110)
    reader!.close()
    expect(await reader!.rows("ses_h").catch(() => [])).toEqual([])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
