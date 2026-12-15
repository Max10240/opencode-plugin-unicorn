import { expect, test } from "bun:test"
import type { Turn } from "../src/types.js"
import { countMemoryBlocks, instructionNeedsRebuild, renderTurn } from "../src/format.js"
import { readState, removeState, storageKey, writeState, type MemoryState } from "../src/store.js"

test("injected turn keeps agent text and hides tool arguments and output", () => {
  const turn: Turn = {
    seq: 12,
    createdAt: 0,
    userText: "USER_TEXT",
    images: [],
    events: [
      { type: "text", text: "AGENT_BEFORE" },
      { type: "tools", calls: [
        { name: "shell", state: { status: "completed", input: { command: "SECRET_INPUT" }, content: [{ type: "text", text: "SECRET_OUTPUT" }] } },
        { name: "read", state: { status: "completed", input: { path: "/secret" } } },
      ] },
      { type: "text", text: "AGENT_AFTER" },
    ],
  }
  const rendered = renderTurn(turn)
  expect(rendered).toContain("USER_TEXT")
  expect(rendered).toContain("AGENT: A12")
  expect(rendered).toContain("AGENT_BEFORE")
  expect(rendered).toContain("AGENT_AFTER")
  expect(rendered).toContain("[2 tool calls]")
  expect(rendered).not.toContain("SECRET_INPUT")
  expect(rendered).not.toContain("SECRET_OUTPUT")
  expect(rendered).not.toContain("shell")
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
  const state: MemoryState = { entries: [{ id: "m1", seqs: [1], createdAt: 10, updatedAt: 11 }] }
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

test("old multi-turn entries split into one memory per turn", async () => {
  const values = new Map<string, unknown>()
  const context = {
    storage: {
      get: async (key: string) => values.get(key),
      set: async (key: string, value: unknown) => { values.set(key, value) },
      remove: async (key: string) => { values.delete(key) },
    },
  }
  values.set(storageKey("/a", "ses_1"), {
    entries: [{ id: "old", seqs: [1, 5], createdAt: 10, updatedAt: 11 }],
  })
  const entries = (await readState(context as never, "/a", "ses_1")).entries
  expect(entries.map((entry) => entry.seqs)).toEqual([[1], [5]])
  expect(entries[0].id).toBe("old")
  expect(entries[1].id).not.toBe("old")
})

test("memory block count ignores the same heading inside user text", () => {
  const text = [
    "## Important memories (curated by user)",
    "### Memory first",
    "--- [U1] 2026-01-01T00:00:00.000Z ---",
    "USER:",
    "### Memory notes pasted by the user",
    "ordinary text",
    "AGENT: A1",
    "### Memory second",
    "--- [U5] 2026-01-01T00:00:00.000Z ---",
    "USER:",
    "third",
  ].join("\n")
  expect(countMemoryBlocks(text)).toBe(2)
})

test("instructions from older releases are rebuilt, current ones are kept", () => {
  const current = "## Important memories (curated by user)\n\nImage placeholders can be recovered with tools.recover_image_for_important_memory_only({ ids: [\"U12.0\"] }).\n"
  const reference = `${current}Agent replies are referenced by A<seq>; read one with tools.read_agent_reply_for_important_memory_only({ ids: ["A12"] }).\n`
  expect(instructionNeedsRebuild(current)).toBe(false)
  expect(instructionNeedsRebuild(reference)).toBe(false)
  expect(instructionNeedsRebuild("Image placeholders can be recovered with recover_image_for_important_memory_only({ ids: [] }).")).toBe(true)
  // The format written before the current normal/reference split.
  expect(instructionNeedsRebuild(
    "## Important memories (curated by user)\nUser messages are verbatim. Agent replies are referenced by A<seq>;\nA truncated user message can be read with read_user_message_for_important_memory_only.\nImage placeholders can be recovered with recover_image_for_important_memory_only.",
  )).toBe(true)
  expect(instructionNeedsRebuild("## Important memories (curated by user)\nOLD")).toBe(true)
  expect(instructionNeedsRebuild("## Important memories\nRead full details with read_agent_reply_for_important_memory_only.\nImage placeholders can be recovered with x.")).toBe(true)
  expect(instructionNeedsRebuild("Agent replies keep their text; tool calls are collapsed to counts.\nImage placeholders can be recovered with x.")).toBe(true)
  expect(instructionNeedsRebuild(undefined)).toBe(true)
  expect(instructionNeedsRebuild(42)).toBe(true)
})

test("reference mode keeps user text and replaces every agent reply with A<seq>", () => {
  const turn: Turn = {
    seq: 12,
    createdAt: 0,
    userText: "USER_TEXT",
    images: [],
    events: [
      { type: "text", text: "AGENT_TEXT" },
      { type: "tools", calls: [{ name: "shell", state: { status: "completed", input: { command: "SECRET" } } }] },
    ],
  }
  const rendered = renderTurn(turn, { agent: "reference" })
  expect(rendered).toContain("USER_TEXT")
  expect(rendered).toContain("AGENT: A12")
  expect(rendered).not.toContain("AGENT_TEXT")
  expect(rendered).not.toContain("SECRET")
  expect(rendered).not.toContain("tool call")
})
