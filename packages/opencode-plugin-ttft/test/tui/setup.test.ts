import { expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { setupTtftTui } from "../../src/tui.js"

test("does not claim a slot when the feature switch is off", () => {
  let slots = 0
  const cleanup = setupTtftTui({
    options: { features: { ttft: false } },
    ui: { slot: () => { slots++; return () => { slots-- } } },
  } as unknown as Context)
  expect(slots).toBe(0)
  cleanup()
  expect(slots).toBe(0)
})

test("claims one slot and releases it on cleanup", () => {
  let slots = 0
  const cleanup = setupTtftTui({
    options: {},
    ui: { slot: () => { slots++; return () => { slots-- } } },
  } as unknown as Context)
  expect(slots).toBe(1)
  cleanup()
  expect(slots).toBe(0)
})
