import { expect, test } from "bun:test"
import { entriesFor, queuedMessage, TranscriptIndex } from "../src/search.js"

test("indexes only user and visible agent text, preserving empty text ordinals", () => {
  expect(entriesFor({ id: "u", type: "user", text: "hello" })[0].role).toBe("user")
  const entries = entriesFor({ id: "a", type: "assistant", content: [{ type: "reasoning", text: "PRIVATE_REASONING" }, { type: "tool", text: "PRIVATE_TOOL" }, { type: "text", text: "" }, { type: "text", text: "agent answer" }] })
  expect(entries).toHaveLength(1)
  expect(entries[0].ordinal).toBe(1)
  expect(JSON.stringify(entries)).not.toContain("PRIVATE_")
  expect(entriesFor({ id: "s", type: "system", text: "system" })).toEqual([])
  expect(queuedMessage("u", [{ id: "u", type: "user" }])).toBe(true)
  expect(queuedMessage("u", [{ id: "other", type: "user" }, { id: "u", type: "compaction" }])).toBe(false)
})

test("searches all history, including pre-compaction text and reverted entries, without truncating long messages", async () => {
  const index = new TranscriptIndex()
  index.upsert({ id: "a", type: "user", time: { created: 1 }, text: "prefix ".repeat(20_000) + "罕见 TARGET 词语\u001b[31m" })
  index.upsert({ id: "c", type: "compaction", status: "completed", time: { created: 2 } })
  index.upsert({ id: "d", type: "assistant", time: { created: 3 }, content: [{ type: "text", text: "TARGET later" }] })
  index.revertID = "d"
  const found = await index.search("target 罕见")
  expect(found.total).toBe(1)
  expect(found.matches[0].beforeCompaction).toBe(true)
  expect(found.matches[0].preview).toContain("TARGET")
  expect(found.matches[0].preview).not.toContain("\u001b")
  expect((await index.search("target")).matches[0].reverted).toBe(true)
  expect((await index.search("x".repeat(257))).error).toContain("256")
})

test("revert boundaries use transcript time instead of forked id order", async () => {
  const index = new TranscriptIndex()
  index.revertID = "msg_fork_10"
  index.upsert({ id: "msg_fork_10", type: "user", time: { created: 100 }, text: "boundary" })
  index.upsert({ id: "msg_fork_2", type: "user", time: { created: 20 }, text: "early" })
  index.upsert({ id: "msg_fork_9", type: "user", time: { created: 90 }, text: "late" })
  index.upsert({ id: "msg_fork_100", type: "user", time: { created: 110 }, text: "after" })
  expect((await index.search("early")).matches[0].reverted).toBe(false)
  expect((await index.search("late")).matches[0].reverted).toBe(false)
  expect((await index.search("boundary")).matches[0].reverted).toBe(true)
  expect((await index.search("after")).matches[0].reverted).toBe(true)
})

test("requires every term, supports quoted phrases and exclusions, and labels match kind", async () => {
  const index = new TranscriptIndex()
  index.upsert({ id: "u", type: "user", time: { created: 3 }, text: "alpha beta message" })
  index.upsert({ id: "a", type: "assistant", time: { created: 2 }, content: [{ type: "text", text: "alpha beta part" }, { type: "text", text: "alpha gamma part" }] })
  index.upsert({ id: "x", type: "user", time: { created: 1 }, text: "alpha only" })

  expect((await index.search("alpha beta")).total).toBe(2)
  expect((await index.search('"alpha beta"')).total).toBe(2)
  expect((await index.search("alpha beta -message")).total).toBe(1)
  expect((await index.search("alpha -beta -gamma")).total).toBe(1)

  const assistant = (await index.search("gamma")).matches[0]
  expect(assistant.matchKind).toBe("part")
  expect(assistant.ranges[0]).toMatchObject({ start: expect.any(Number) })
  expect((await index.search("message")).matches[0].matchKind).toBe("message-start")
})

test("streaming edits replace text rather than duplicate it, and removals clear entries", async () => {
  const index = new TranscriptIndex()
  index.upsert({ id: "a", type: "assistant", content: [{ type: "text", text: "old" }] })
  index.upsert({ id: "a", type: "assistant", content: [{ type: "text", text: "new" }] })
  expect(index.size).toBe(1)
  expect((await index.search("old")).total).toBe(0)
  expect((await index.search("new")).total).toBe(1)
  index.upsert({ id: "a", type: "assistant", content: [] })
  expect(index.size).toBe(0)
  index.clear()
  expect(index.entries()).toEqual([])
})

test("unchanged text still updates its anchor when an empty text part shifts the ordinal", async () => {
  const index = new TranscriptIndex()
  index.upsert({ id: "a", type: "assistant", content: [{ type: "text", text: "same answer" }] })
  expect(index.upsert({ id: "a", type: "assistant", content: [{ type: "text", text: "" }, { type: "text", text: "same answer" }] })).toBe(true)
  expect((await index.search("answer")).matches[0].ordinal).toBe(1)
  expect(index.size).toBe(1)
})

test("scopes searches to the requested roles before applying the display limit", async () => {
  const index = new TranscriptIndex()
  for (let i = 0; i < 150; i++) {
    index.upsert({ id: `u${i}`, type: "user", time: { created: i * 3 }, text: `common user ${i}` })
    index.upsert({ id: `a${i}`, type: "assistant", time: { created: i * 3 + 1 }, content: [{ type: "text", text: `common agent ${i}` }] })
  }
  const users = await index.search("common", undefined, 100, undefined, ["user"])
  expect(users.total).toBe(150)
  expect(users.matches).toHaveLength(100)
  expect(users.matches.every((match) => match.role === "user")).toBe(true)
  const agents = await index.search("", undefined, 100, undefined, ["assistant"])
  expect(agents.total).toBe(150)
  expect(agents.matches).toHaveLength(100)
  expect(agents.matches.every((match) => match.role === "assistant")).toBe(true)
  const all = await index.search("common", undefined, 100)
  expect(all.total).toBe(300)
  expect((await index.search("common", undefined, 100, undefined, ["user", "assistant"])).total).toBe(300)
})

test("large searches yield work, count matches beyond the display limit and cancel obsolete queries", async () => {
  const index = new TranscriptIndex()
  for (let i = 0; i < 10_000; i++) index.upsert({ id: String(i), type: "user", text: `common message unique-${i}`, time: { created: i } })
  let yields = 0
  const result = await index.search("common", undefined, 100, async () => { yields++ })
  expect(result.total).toBe(10_000)
  expect(result.matches).toHaveLength(100)
  expect(yields).toBeGreaterThan(30)
  let emptyYields = 0
  expect((await index.search("", undefined, 100, async () => { emptyYields++ })).total).toBe(10_000)
  expect(emptyYields).toBe(0)
  expect((await index.search("unique-1234", undefined, 100, async () => {})).matches[0].messageID).toBe("1234")
  const abort = new AbortController()
  await expect(index.search("common", abort.signal, 100, async () => { abort.abort() })).rejects.toThrow()
})
