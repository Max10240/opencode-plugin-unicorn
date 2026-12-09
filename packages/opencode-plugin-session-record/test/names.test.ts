import { expect, test } from "bun:test"
import path from "node:path"
import { exchangeFolder, isInside, recordingID, safeJoin, safeSegment, slug } from "../src/names.js"

test("recording ids are lowercase, sortable and contain no spaces", () => {
  const id = recordingID(new Date("2026-12-09T14:25:30.123Z"))
  expect(id).toBe("2026-12-09t14-25-30-123z")
  expect(id).not.toContain(" ")
  expect(id).toBe(id.toLowerCase())
})

test("exchange names are kebab case", () => {
  expect(slug("Fix the Login bug!")).toBe("fix-the-login-bug")
  expect(slug("你好")).toBe("prompt")
  expect(exchangeFolder(3, "Read notes/03.md")).toBe("0003-read-notes-03-md")
})

test("safe segments do not escape their directory", () => {
  expect(safeSegment("ses_abc123", "session")).toBe("ses_abc123")
  expect(safeSegment("../../etc/passwd", "session")).not.toContain("..")
  const base = path.join("/tmp", "record")
  expect(safeJoin(base, "exchanges/0001-hello")).toBe(path.join(base, "exchanges/0001-hello"))
  expect(() => safeJoin(base, "../escape")).toThrow()
  expect(isInside(base, path.join(base, "a"))).toBe(true)
  expect(isInside(base, path.join(base, "..", "a"))).toBe(false)
})
