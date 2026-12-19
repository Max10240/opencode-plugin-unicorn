import { expect, test } from "bun:test"
import { sessionCostEnabled } from "../src/options.js"

test("session cost is on by default and honors the master and feature switches", () => {
  expect(sessionCostEnabled({})).toBe(true)
  expect(sessionCostEnabled({ enabled: true })).toBe(true)
  expect(sessionCostEnabled({ enabled: false })).toBe(false)
  expect(sessionCostEnabled({ sessionCost: false })).toBe(false)
  expect(sessionCostEnabled({ sessionCost: true })).toBe(true)
  expect(sessionCostEnabled({ features: { sessionCost: false } })).toBe(false)
  expect(sessionCostEnabled({ features: { sessionCost: true } })).toBe(true)
})
