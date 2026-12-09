import { describe, expect, test } from "bun:test"
import {
  applyByteDelta,
  canonicalJson,
  humanDiff,
  makeByteDelta,
  protocolTag,
  redactHeaders,
  redactUrl,
} from "../src/wire.js"

describe("byte delta", () => {
  test("replays arbitrary bodies exactly", () => {
    const cases: Array<[Buffer, Buffer]> = [
      [Buffer.from(""), Buffer.from("")],
      [Buffer.from("a"), Buffer.from("b")],
      [Buffer.from('{"messages":[1,2]}'), Buffer.from('{"messages":[1,2,3]}')],
      [Buffer.from("abc"), Buffer.from("abc")],
      [Buffer.from("abcdef"), Buffer.from("abXYef")],
      [Buffer.from("\u4f60\u597d"), Buffer.from("\u4f60\u597d\u4e16\u754c")],
      [Buffer.from([0, 1, 2, 3, 255]), Buffer.from([0, 1, 9, 3, 255])],
    ]
    for (const [base, next] of cases) {
      const delta = makeByteDelta({ seq: 2, baseSeq: 1, base, next })
      expect(applyByteDelta(base, delta).equals(next)).toBe(true)
      expect(delta.resultBytes).toBe(next.length)
    }
  })

  test("keeps an appended message small", () => {
    const base = Buffer.from(JSON.stringify({ messages: [{ role: "user", content: "hello" }] }))
    const next = Buffer.from(
      JSON.stringify({
        messages: [
          { role: "user", content: "hello" },
          { role: "assistant", content: "world" },
        ],
      }),
    )
    const delta = makeByteDelta({ seq: 2, baseSeq: 1, base, next })
    expect(delta.prefixBytes).toBeGreaterThan(0)
    expect(delta.suffixBytes).toBeGreaterThan(0)
    expect(delta.insertBytes).toBeLessThan(next.length)
    expect(applyByteDelta(base, delta).toString()).toBe(next.toString())
  })
})

describe("human diff", () => {
  test("canonicalizes key order", () => {
    const value = canonicalJson(Buffer.from('{"b":1,"a":{"d":2,"c":3}}'))
    expect(value).toBe('{\n  "a": {\n    "c": 3,\n    "d": 2\n  },\n  "b": 1\n}\n')
  })

  test("shows an appended message as an addition", () => {
    const base = Buffer.from(JSON.stringify({ messages: [{ role: "user", content: "hello" }] }, null, 2))
    const next = Buffer.from(
      JSON.stringify(
        { messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "MARKER" }] },
        null,
        2,
      ),
    )
    const diff = humanDiff({ base, next, baseLabel: "seq 000001", nextLabel: "seq 000002", maxBytes: 1_000_000 })
    expect(diff).toContain("+")
    expect(diff).toContain("MARKER")
  })

  test("falls back to a note for binary bodies", () => {
    const diff = humanDiff({
      base: Buffer.from([0xff, 0xfe, 0xfd]),
      next: Buffer.from([0xff, 0xfe, 0xfc]),
      baseLabel: "a",
      nextLabel: "b",
      maxBytes: 1_000,
    })
    expect(diff).toContain("Binary body changed")
  })
})

test("redacts credential headers", () => {
  const headers = new Headers({ authorization: "Bearer secret", "x-api-key": "secret", accept: "application/json" })
  expect(redactHeaders(headers)).toEqual({
    accept: "application/json",
    authorization: "[REDACTED]",
    "x-api-key": "[REDACTED]",
  })
})

test("redacts credentials in query parameters", () => {
  expect(redactUrl("https://example.test/v1?key=secret&model=gpt")).toBe("https://example.test/v1?key=%5BREDACTED%5D&model=gpt")
})

test("tags common provider protocols", () => {
  expect(protocolTag("https://example.test/v1/chat/completions")).toBe("openai-chat")
  expect(protocolTag("https://example.test/v1/responses")).toBe("openai-responses")
  expect(protocolTag("https://example.test/v1/messages")).toBe("anthropic-messages")
  expect(protocolTag("https://example.test/v1beta/models/x:generateContent")).toBe("google-generative")
})
