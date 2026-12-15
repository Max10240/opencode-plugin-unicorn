import { expect, test } from "bun:test"
import { formatTimeToFirstToken, latestTimeToFirstToken, type TtftMessage } from "../src/ttft.js"

const msg = (type: string, id: string, created: number, firstToken?: number): TtftMessage => ({
  type,
  id,
  time: firstToken === undefined ? { created } : { created, firstToken },
})

test("measures dispatch to first token of the first token-producing step in the latest turn", () => {
  const messages = [
    msg("user", "u1", 0),
    msg("assistant", "a1", 1_000, 1_250),
    msg("assistant", "a2", 2_000, 2_900),
    msg("idle", "i1", 3_000),
  ]
  expect(latestTimeToFirstToken(messages)).toBe(250)
})

test("skips steps of the latest turn that recorded no first token", () => {
  const messages = [
    msg("user", "u1", 0),
    msg("assistant", "a1", 1_000),
    msg("assistant", "a2", 2_000, 2_600),
  ]
  expect(latestTimeToFirstToken(messages)).toBe(600)
})

test("a turn whose steps predate firstToken reports nothing", () => {
  const messages = [msg("user", "u1", 0), msg("assistant", "a1", 1_000)]
  expect(latestTimeToFirstToken(messages)).toBeUndefined()
  expect(latestTimeToFirstToken([])).toBeUndefined()
  expect(latestTimeToFirstToken([msg("user", "u1", 0)])).toBeUndefined()
})

test("in-progress steps with a first token already report, before completion fields exist", () => {
  const messages = [msg("user", "u1", 0), msg("assistant", "a1", 5_000, 6_234)]
  expect(latestTimeToFirstToken(messages)).toBe(1_234)
})

test("legacy sessions without idle markers measure only the nearest input turn", () => {
  const messages = [
    msg("user", "u1", 0),
    msg("assistant", "a1", 1_000, 1_111),
    msg("user", "u2", 2_000),
    msg("assistant", "a2", 3_000, 3_610),
  ]
  expect(latestTimeToFirstToken(messages)).toBe(610)
})

test("a trailing queued input does not replace the last assistant turn", () => {
  const messages = [
    msg("user", "u1", 0),
    msg("assistant", "a1", 1_000, 1_250),
    msg("idle", "i1", 2_000),
    msg("user", "u2", 3_000),
  ]
  expect(latestTimeToFirstToken(messages)).toBe(250)
})

test("a fragment after an idle marker is its own segment, not the whole history", () => {
  const messages = [
    msg("user", "u1", 0),
    msg("assistant", "a1", 1_000, 1_111),
    msg("idle", "i1", 2_000),
    msg("assistant", "a2", 5_000, 5_777),
  ]
  expect(latestTimeToFirstToken(messages)).toBe(777)
})

test("synthetic instruction loads before the prompt stay part of the same turn boundary", () => {
  const messages = [
    msg("user", "u0", 0),
    msg("assistant", "a0", 100, 199),
    msg("idle", "i0", 200),
    msg("synthetic", "s1", 300),
    msg("user", "u1", 400),
    msg("assistant", "a1", 1_000, 1_420),
  ]
  expect(latestTimeToFirstToken(messages)).toBe(420)
})

test("compaction messages inside a turn do not split it", () => {
  const messages = [
    msg("user", "u1", 0),
    msg("assistant", "a1", 1_000, 1_300),
    msg("compaction", "c1", 2_000),
    msg("assistant", "a2", 3_000, 3_900),
  ]
  expect(latestTimeToFirstToken(messages)).toBe(300)
})

test("a staged revert excludes the reverted turn instead of reporting its stale wait", () => {
  const messages = [
    msg("user", "u1", 0),
    msg("assistant", "a1", 1_000, 1_111),
    msg("idle", "i1", 2_000),
    msg("user", "u2", 3_000),
    msg("assistant", "a2", 4_000, 4_222),
  ]
  expect(latestTimeToFirstToken(messages, "u2")).toBe(111)
  expect(latestTimeToFirstToken(messages, "missing")).toBe(222)
})

test("clock skew clamps to zero like the core measurement", () => {
  const messages = [msg("user", "u1", 0), msg("assistant", "a1", 2_000, 1_000)]
  expect(latestTimeToFirstToken(messages)).toBe(0)
})

test("formats milliseconds under a second and seconds above it", () => {
  expect(formatTimeToFirstToken(0)).toBe("0ms")
  expect(formatTimeToFirstToken(Number.NaN)).toBe("0ms")
  expect(formatTimeToFirstToken(1)).toBe("1ms")
  expect(formatTimeToFirstToken(999)).toBe("999ms")
  expect(formatTimeToFirstToken(1_000)).toBe("1s")
  expect(formatTimeToFirstToken(1_500)).toBe("1.5s")
  expect(formatTimeToFirstToken(1_234)).toBe("1.23s")
  expect(formatTimeToFirstToken(60_000)).toBe("60s")
  expect(formatTimeToFirstToken(90_000)).toBe("90s")
})
