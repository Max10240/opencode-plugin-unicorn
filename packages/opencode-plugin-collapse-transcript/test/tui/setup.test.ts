import { expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { setupCollapseTranscript } from "../../src/tui.js"

function renderer() {
  return {
    root: {},
    height: 24,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    sendMouseEvent: () => {},
  }
}

test("does not claim a slot when the feature switch is off", () => {
  let slots = 0
  const cleanup = setupCollapseTranscript({
    options: { features: { collapseTranscript: false } },
    renderer: renderer(),
    ui: { slot: () => { slots++; return () => { slots-- } } },
  } as unknown as Context)
  expect(slots).toBe(0)
  cleanup()
  expect(slots).toBe(0)
})

test("does not claim a slot on a host without a compatible renderer", () => {
  let slots = 0
  const cleanup = setupCollapseTranscript({
    options: {},
    renderer: undefined,
    ui: { slot: () => { slots++; return () => { slots-- } } },
  } as unknown as Context)
  expect(slots).toBe(0)
  cleanup()
  expect(slots).toBe(0)
})

test("claims one slot and restores the host mouse hook on cleanup", () => {
  let slots = 0
  const base = renderer()
  const original = base.sendMouseEvent
  const cleanup = setupCollapseTranscript({
    options: {},
    renderer: base,
    ui: { slot: () => { slots++; return () => { slots-- } } },
  } as unknown as Context)
  expect(slots).toBe(1)
  expect(base.sendMouseEvent).not.toBe(original)
  cleanup()
  expect(slots).toBe(0)
  expect(base.sendMouseEvent).toBe(original)
})
