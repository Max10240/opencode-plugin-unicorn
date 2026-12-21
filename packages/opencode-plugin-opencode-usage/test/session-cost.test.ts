import { expect, test } from "bun:test"
import {
  estimateSessionCost,
  estimateSessionCostDetailed,
  livePriceMap,
  mapPriceResolver,
  type CostMessage,
} from "../src/session-cost.js"

const goPrice = [{ input: 0.07, output: 0.35, cacheRead: 0.002, cacheWrite: 0.25 }]
const resolver = mapPriceResolver(new Map([["opencode-go/muse-ember-1.1", goPrice]]))

function assistant(partial: Partial<CostMessage> & { id: string }): CostMessage {
  return {
    type: "assistant",
    model: { providerID: "opencode-go", id: "muse-ember-1.1" },
    tokens: { input: 100_000, output: 10_000, reasoning: 0, cache: { read: 750_000, write: 0 } },
    time: { created: 1_000 },
    ...partial,
  }
}

test("estimates a zero-cost message as 0.012 and skips recorded costs", () => {
  const messages = [
    assistant({ id: "a" }),
    assistant({ id: "b", cost: 0.5 }),
    assistant({ id: "c", tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }),
  ]
  expect(estimateSessionCost(messages, { resolvePrice: resolver })).toBeCloseTo(0.012, 12)
})

test("selects the long-context tier when the context exceeds its size", () => {
  const tiers = [...goPrice, { input: 0.14, output: 0.7, cacheRead: 0.004, cacheWrite: 0.5, tierSize: 200_000 }]
  const resolve = mapPriceResolver(new Map([["opencode-go/muse-ember-1.1", tiers]]))
  // context = 100k input + 750k cache = 850k > 200k, so estimates double to 0.024.
  expect(estimateSessionCost([assistant({ id: "a" })], { resolvePrice: resolve })).toBeCloseTo(0.024, 12)
})

test("revert truncates the tail and fork boundaries exclude copied segments", () => {
  const messages = [assistant({ id: "m1", time: { created: 1 } }), assistant({ id: "m2", time: { created: 2 } }), assistant({ id: "m3", time: { created: 3 } })]
  expect(estimateSessionCost(messages, { revertMessageID: "m3", resolvePrice: resolver })).toBeCloseTo(0.024, 12)
  expect(estimateSessionCost(messages, { forkBoundary: { type: "through", messageID: "m2" }, resolvePrice: resolver })).toBeCloseTo(0.012, 12)
  expect(estimateSessionCost(messages, { forkBoundary: { type: "before", messageID: "m2" }, resolvePrice: resolver })).toBeCloseTo(0.024, 12)
})

test("captured count excludes the newest eligible messages and compaction counts only when completed", () => {
  const messages: CostMessage[] = [
    assistant({ id: "old", time: { created: 500 } }),
    assistant({ id: "new", time: { created: 1_500 } }),
    { id: "comp", type: "compaction", status: "completed", model: { providerID: "opencode-go", id: "muse-ember-1.1" }, tokens: { input: 100_000, output: 10_000, reasoning: 0, cache: { read: 750_000, write: 0 } }, time: { created: 600 } },
    { id: "comp-run", type: "compaction", status: "running", model: { providerID: "opencode-go", id: "muse-ember-1.1" }, tokens: { input: 100_000, output: 10_000, reasoning: 0, cache: { read: 750_000, write: 0 } }, time: { created: 700 } },
  ]
  // One capture covers the newest eligible message (the completed compaction);
  // the running compaction never counts. Capturing two covers old+new as well.
  expect(estimateSessionCost(messages, { capturedCount: 1, resolvePrice: resolver })).toBeCloseTo(0.024, 12)
  expect(estimateSessionCost(messages, { capturedCount: 2, resolvePrice: resolver })).toBeCloseTo(0.012, 12)
})

test("live and fallback price maps normalize tiers and canonical keys", () => {
  const live = livePriceMap([
    { id: "muse-ember-1.1", providerID: "opencode-go", cost: [{ input: 0.07, output: 0.35, cache: { read: 0.002, write: 0.25 } }] },
    { id: "gpt-5.5", providerID: "openai", cost: [] },
  ])
  expect(live.get("opencode-go/muse-ember-1.1")).toEqual(goPrice)
  expect(live.has("openai/gpt-5.5")).toBe(false)

})

test("unresolved prices are reported so callers do not advance past those messages", () => {
  const detail = estimateSessionCostDetailed([assistant({ id: "a" })], { resolvePrice: () => undefined })
  expect(detail.amount).toBe(0)
  expect(detail.unresolved).toBe(true)
  const resolved = estimateSessionCostDetailed([assistant({ id: "a" })], { resolvePrice: resolver })
  expect(resolved.unresolved).toBe(false)
  expect(resolved.amount).toBeCloseTo(0.012, 12)
})
