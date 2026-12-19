import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { openHistoryReader, rowToCostMessage } from "../src/history.js"

test("reads only billable rows and supports seq deltas", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opencode-usage-hist-"))
  const dbPath = path.join(dir, "test.db")
  try {
    const { Database } = await import("bun:sqlite")
    const db = new Database(dbPath, { create: true })
    db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL)")
    const insert = (id: string, seq: number, type: string) =>
      db.run("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", [id, "ses_h", seq, type, seq * 100, JSON.stringify({ text: "x".repeat(1000) })])
    insert("m1", 1, "assistant")
    insert("m2", 2, "user")
    insert("m3", 3, "assistant")
    insert("m4", 4, "compaction")
    insert("m5", 5, "tool")
    db.close()
    const reader = await openHistoryReader(dbPath)
    expect(reader).toBeDefined()
    const all = await reader!.rows("ses_h")
    expect(all.map((row) => row.id)).toEqual(["m1", "m3", "m4"])
    const delta = await reader!.rows("ses_h", 3)
    expect(delta.map((row) => row.id)).toEqual(["m4"])
    expect(rowToCostMessage(all[0]!)).toMatchObject({ id: "m1", type: "assistant", time: { created: 100 } })
    reader!.close()
    expect(await reader!.rows("ses_h").catch(() => [])).toEqual([])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
