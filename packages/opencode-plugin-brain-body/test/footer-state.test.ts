import { expect, test } from "bun:test"
import { ACTIVITY_GLYPHS, SPINNER_FRAMES, activityGlyph, formatPeerFooter, resolveActivity, textColumns, truncateColumns } from "../src/footer-state.js"

const base = { loaded: true, permissions: 0, forms: 0, pending: 0 }

test("unknown, idle and uncreated glyphs are distinct", () => {
  expect(resolveActivity({ ...base, loaded: false })).toBe("unknown")
  expect(resolveActivity({ ...base, loaded: false, dataStatus: "idle" })).toBe("unknown")
  expect(resolveActivity({ ...base, loaded: false, live: { running: true } })).toBe("running")
  expect(resolveActivity({ ...base, loaded: true, dataStatus: "idle" })).toBe("idle")
  expect(ACTIVITY_GLYPHS.unknown).toBe("?")
  expect(ACTIVITY_GLYPHS.idle).toBe("○")
  expect(ACTIVITY_GLYPHS.uncreated).toBe("–")
})

test("failed sync cannot expose stale info as idle or error", () => {
  expect(resolveActivity({ ...base, loaded: false, info: { outcome: "succeeded" }, dataStatus: "idle" })).toBe("unknown")
  expect(resolveActivity({ ...base, loaded: false, info: { outcome: "failed" } })).toBe("unknown")
  expect(resolveActivity({ ...base, loaded: false, messageRetry: { attempt: 1, at: Date.now() } })).toBe("unknown")
  expect(resolveActivity({ ...base, loaded: false, permissions: 1 })).toBe("permission")
  expect(resolveActivity({ ...base, loaded: false, live: { error: "now" } })).toBe("error")
})

test("activity precedence prioritizes live failure then current attention/runtime/waiting over old failure", () => {
  const all = {
    ...base,
    info: { outcome: "failed" },
    dataStatus: "running" as const,
    live: { running: true, error: "boom", retry: { attempt: 2 } },
    permissions: 1,
    forms: 1,
    pending: 1,
  }
  expect(resolveActivity(all)).toBe("error")
  expect(resolveActivity({ ...all, live: { running: true, retry: { attempt: 2 } } })).toBe("permission")
  expect(resolveActivity({ ...all, permissions: 0, live: { running: true, retry: { attempt: 2 } } })).toBe("question")
  expect(resolveActivity({ ...all, permissions: 0, forms: 0, live: { running: true, retry: { attempt: 2 } } })).toBe("retry")
  expect(resolveActivity({ ...all, permissions: 0, forms: 0, live: { running: true } })).toBe("running")
  expect(resolveActivity({ ...all, permissions: 0, forms: 0, live: {}, dataStatus: "running" })).toBe("running")
  expect(resolveActivity({ ...all, permissions: 0, forms: 0, live: { running: false }, dataStatus: "idle" })).toBe("queued")
  // Old persisted failure is shown only when nothing newer is running/waiting.
  expect(resolveActivity({ ...base, info: { outcome: "failed" }, pending: 1 })).toBe("queued")
  expect(resolveActivity({ ...base, info: { outcome: "failed" }, messageRetry: { attempt: 1 } })).toBe("retry")
  expect(resolveActivity({ ...base, info: { outcome: "failed" }, permissions: 1 })).toBe("permission")
  expect(resolveActivity({ ...base, info: { outcome: "failed" } })).toBe("error")
})

test("newer live running/idle event suppresses stale persisted failure", () => {
  expect(resolveActivity({ ...base, info: { outcome: "failed" }, live: { running: true } })).toBe("running")
  expect(resolveActivity({ ...base, info: { outcome: "failed" }, live: { running: false } })).toBe("idle")
})

test("columns, truncation and concise footer keep role and variant while truncating model by terminal width", () => {
  expect(activityGlyph("running", 3)).toBe(SPINNER_FRAMES[3]!)
  expect(textColumns("深寻 Flash")).toBe(Bun.stringWidth("深寻 Flash"))
  expect(textColumns("深寻 Flash")).toBeGreaterThan(Array.from("深寻 Flash").length)
  expect(textColumns(truncateColumns("深寻超长模型名称 Flash 1214", 8))).toBeLessThanOrEqual(8)
  const wide = formatPeerFooter({ role: "brain", activity: "running", spinnerFrame: 0, width: 80, modelName: "DeepSeek Flash 1214", variant: "high" })
  expect(wide).toBe("⠋ Body · DeepSeek Flash 1214 (high)")
  expect(formatPeerFooter({ role: "body", activity: "idle", width: 80 })).toBe("○ Brain")
  expect(formatPeerFooter({ role: "brain", activity: "uncreated", width: 80, modelName: "DeepSeek Flash 1214" })).toBe("– Body · DeepSeek Flash 1214")
  expect(formatPeerFooter({ role: "brain", activity: "unknown", width: 80 })).toBe("? Body")
  for (const width of [24, 28, 32, 40, 42]) {
    const narrow = formatPeerFooter({ role: "brain", activity: "idle", width, modelName: "深寻超长模型名称 Flash 1214", variant: "high" })
    expect(narrow).toContain("Body")
    expect(narrow).toContain("(high)")
    expect(narrow).not.toContain("深寻超长模型名称 Flash 1214")
    expect(textColumns(narrow)).toBeLessThanOrEqual(width)
  }
  expect(formatPeerFooter({ role: "brain", activity: "error", width: 80, modelName: "M", variant: "max" })).toBe("✕ Body · M (max)")
  expect(formatPeerFooter({ role: "body", activity: "uncreated", width: 80 })).toBe("– Brain")
})
