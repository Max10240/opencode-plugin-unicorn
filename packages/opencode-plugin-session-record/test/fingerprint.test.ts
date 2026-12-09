import { expect, test } from "bun:test"
import {
  detectCompaction,
  isPrefixExtension,
  lastUserMessage,
  messageFingerprint,
  messageFingerprints,
} from "../src/fingerprint.js"

const user = (id: string, text: string) => ({ id, role: "user", content: [{ type: "text", text }] })
const assistant = (id: string, text: string) => ({ id, role: "assistant", content: [{ type: "text", text }] })
const checkpoint = (id: string, text: string) => ({
  id,
  role: "user",
  content: [{ type: "text", text: `<conversation-checkpoint>\n${text}\n</conversation-checkpoint>` }],
})

test("recognizes append-only primary contexts", () => {
  const first = messageFingerprints([user("msg_1", "hello")])
  const second = messageFingerprints([user("msg_1", "hello"), assistant("msg_2", "world")])
  const third = messageFingerprints([user("msg_1", "hello"), assistant("msg_2", "world"), user("msg_3", "again")])
  expect(isPrefixExtension(first, second)).toBe(true)
  expect(isPrefixExtension(second, third)).toBe(true)
  expect(isPrefixExtension(third, second)).toBe(false)
})

test("a compaction checkpoint is a rewrite", () => {
  const previous = messageFingerprints([user("msg_1", "hello"), assistant("msg_2", "world")])
  const next = messageFingerprints([checkpoint("msg_9", "summary"), assistant("msg_2", "world")])
  expect(isPrefixExtension(previous, next)).toBe(false)
  expect(detectCompaction([checkpoint("msg_9", "summary"), assistant("msg_2", "world")])).toBe("summary")
})

test("a native compaction part is a rewrite", () => {
  const messages = [
    { id: "msg_1", role: "assistant", content: [{ type: "compaction", text: "encrypted" }] },
  ]
  expect(detectCompaction(messages)).toBe("native")
})

test("last user message skips checkpoints and synthetic notices", () => {
  const messages = [
    user("msg_1", "real prompt"),
    user("msg_2", "The following shell command was executed by the user:\n\nCommand: ls"),
    checkpoint("msg_3", "summary"),
  ]
  expect(lastUserMessage(messages)).toEqual({ id: "msg_1", text: "real prompt", key: "msg_1" })
})

test("fingerprints ignore provider metadata", () => {
  const left = messageFingerprint({
    id: "msg_1",
    role: "assistant",
    content: [{ type: "text", text: "hi", providerMetadata: { openai: { cache: 1 } } }],
  })
  const right = messageFingerprint({
    id: "msg_1",
    role: "assistant",
    content: [{ type: "text", text: "hi", providerMetadata: { openai: { cache: 2 } } }],
  })
  expect(left).toBe(right)
})
