import { expect, test } from "bun:test"
import type { DBMessage } from "../src/types.js"
import { fitBlocks } from "../src/budget.js"
import { buildDetail } from "../src/detail.js"
import { exposedIDs } from "../src/ids.js"
import { readState, removeState, storageKey, writeState, type MemoryState } from "../src/store.js"

function message(type: string, seq: number, text: string, parts: DBMessage["parts"][number][] = []): DBMessage {
  return { id: `msg_${seq}`, seq, type, createdAt: seq, data: { text }, parts }
}

test("detail groups every agent fragment in the turn, including replies after background notifications", () => {
  const messages: DBMessage[] = [
    message("user", 1, "first question"),
    message("assistant", 2, "", [{ type: "text", text: "first fragment" }]),
    message("idle", 3, ""),
    message("synthetic", 4, "shell finished notification"),
    message("assistant", 5, "", [{ type: "text", text: "second fragment" }, { type: "text", text: "third fragment" }]),
    message("user", 6, "second question"),
    message("assistant", 7, "", [{ type: "text", text: "other turn" }]),
  ]
  const detail = buildDetail(messages, [1], "important")
  expect(detail).toContain("important")
  expect(detail).toContain("first fragment")
  expect(detail).toContain("second fragment")
  expect(detail).toContain("third fragment")
  expect(detail).not.toContain("other turn")
})

test("exposed IDs ignore header examples and include curated turns and images", () => {
  const text = [
    "## Important memories (curated by user)",
    'read one with read_agent_reply_for_important_memory_only({ ids: ["A12"] }).',
    'A truncated user message can be read with read_user_message_for_important_memory_only({ ids: ["U12"] }).',
    "Image placeholders can be recovered with recover_image_for_important_memory_only({ ids: [\"U12.0\"] }).",
    "### Memory m1",
    "--- [U2] 2026-12-04T10:00:00.000Z ---",
    "USER:",
    "hello",
    "AGENT: A2",
    "Image IDs: U2.0",
    "",
  ].join("\n")
  expect([...exposedIDs(text)].sort()).toEqual(["A2", "U2", "U2.0"])
})

test("storage keys are isolated by directory and session", () => {
  const keys = [
    storageKey("/a", "ses_1"),
    storageKey("/b", "ses_1"),
    storageKey("/a", "ses_2"),
  ]
  expect(new Set(keys).size).toBe(3)
})

test("malformed persisted state is ignored rather than crashing the panel", async () => {
  const values = new Map<string, unknown>()
  const context = {
    storage: {
      get: async (key: string) => values.get(key),
      set: async (key: string, value: unknown) => { values.set(key, value) },
      remove: async (key: string) => { values.delete(key) },
    },
  }
  values.set(storageKey("/a", "ses_1"), { entries: "not-an-array" })
  expect((await readState(context as never, "/a", "ses_1")).entries).toEqual([])
  values.set(storageKey("/a", "ses_1"), { entries: [{ id: "bad" }, { id: "ok", seqs: [1] }] })
  expect((await readState(context as never, "/a", "ses_1")).entries.map((entry) => entry.id)).toEqual(["ok"])
})

test("state round-trips through a fake storage and delete removes only one session", async () => {
  const values = new Map<string, unknown>()
  const context = {
    storage: {
      get: async (key: string) => values.get(key),
      set: async (key: string, value: unknown) => { values.set(key, value) },
      remove: async (key: string) => { values.delete(key) },
    },
  }
  const state: MemoryState = { entries: [{ id: "m1", seqs: [1, 5], note: "note", createdAt: 10, updatedAt: 11 }] }
  const first = storageKey("/a", "ses_1")
  const second = storageKey("/b", "ses_1")
  await writeState(context as never, "/a", "ses_1", state)
  await writeState(context as never, "/b", "ses_1", { entries: [] })
  expect((await readState(context as never, "/a", "ses_1")).entries).toEqual(state.entries)
  expect((await readState(context as never, "/b", "ses_1")).entries).toEqual([])
  await removeState(context as never, "/a", "ses_1")
  expect(await readState(context as never, "/a", "ses_1")).toEqual({ entries: [] })
  expect(values.has(first)).toBe(false)
  expect(values.has(second)).toBe(true)
})

test("expired entries are filtered when reading state", async () => {
  const values = new Map<string, unknown>()
  const context = {
    storage: {
      get: async (key: string) => values.get(key),
      set: async (key: string, value: unknown) => { values.set(key, value) },
      remove: async (key: string) => { values.delete(key) },
    },
  }
  const state: MemoryState = { entries: [
    { id: "live", seqs: [1], createdAt: 1, updatedAt: 1, expiresAt: Date.now() + 60_000 },
    { id: "dead", seqs: [2], createdAt: 1, updatedAt: 1, expiresAt: Date.now() - 1 },
  ] }
  await writeState(context as never, "/a", "ses_1", state)
  expect((await readState(context as never, "/a", "ses_1")).entries.map((entry) => entry.id)).toEqual(["live"])
})

test("budget drops oldest memory blocks first", () => {
  const blocks = ["### Memory a\nold", "### Memory b\nnew"]
  const result = fitBlocks(blocks, 140, "## Important memories\n\n")
  expect(result.blocks).toEqual(["### Memory b\nnew"])
  expect(result.omitted).toBe(1)
})

test("detail aggregates identical tool calls with the same arguments", () => {
  const tool = {
    type: "tool",
    id: "call_same",
    name: "shell",
    state: { status: "completed", input: { command: "bun run check" }, content: [{ type: "text", text: "ok" }] },
  }
  const messages = [
    message("user", 1, "question"),
    message("assistant", 2, "", [tool, tool, { ...tool }]),
    message("user", 4, "next"),
  ]
  const detail = buildDetail(messages, [1])
  expect(detail).toContain("x3")
  expect(detail.match(/shell\(command=bun run check\) x3/g)).toHaveLength(1)
})
