import { expect, test } from "bun:test"
import {
  catalogCost,
  estimateSessionCost,
  estimateSessionCostDetailed,
  livePriceMap,
  mapPriceResolver,
  subscriptionPriceMap,
  type CostMessage,
  type PriceTier,
} from "../src/session-cost.js"

const goPrice: PriceTier[] = [{ input: 0.07, output: 0.35, cacheRead: 0.002, cacheWrite: 0.25 }]
const gptPrice: PriceTier[] = [{ input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 }]
const resolver = mapPriceResolver(new Map([["opencode-go/muse-ember-1.1", goPrice]]))

function assistant(partial: Partial<CostMessage> & { id: string }): CostMessage {
  return {
    type: "assistant",
    model: { providerID: "opencode-go", id: "muse-ember-1.1" },
    tokens: { input: 100_000, output: 10_000, reasoning: 0, cache: { read: 750_000, write: 0 } },
    time: { created: 1_000, completed: 1_010 },
    ...partial,
  }
}

test("estimates terminal zero-cost history, skips recorded costs, running rows, and empty usage", () => {
  const messages: CostMessage[] = [
    assistant({ id: "a" }),
    assistant({ id: "b", cost: 0.5 }),
    assistant({ id: "empty", tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }),
    assistant({ id: "running", time: { created: 1_000 } }),
  ]
  const detail = estimateSessionCostDetailed(messages, { resolvePrice: resolver })
  expect(detail.amount).toBeCloseTo(0.012, 12)
  expect(detail).toMatchObject({ priced: 1, unpriced: 0 })
})

test("selects the long-context tier from all billed prompt categories", () => {
  const tiers = [...goPrice, { input: 0.14, output: 0.7, cacheRead: 0.004, cacheWrite: 0.5, tierSize: 200_000 }]
  const resolve = mapPriceResolver(new Map([["opencode-go/muse-ember-1.1", tiers]]))
  // context = 100k non-cached input + 750k cache read = 850k > 200k.
  expect(estimateSessionCost([assistant({ id: "a" })], { resolvePrice: resolve })).toBeCloseTo(0.024, 12)
})

test("host catalog cost uses normalized inclusive raw billed tokens exactly like core", () => {
  // OpenAI reports input_tokens=1000 inclusive of cached_tokens=200 and
  // output_tokens=100 inclusive of reasoning. Non-cached input is 800; reasoning
  // is not added again on top of inclusive output.
  const tokens = { input: 800, output: 100, cacheRead: 200, cacheWrite: 0 }
  expect(catalogCost(tokens, gptPrice)).toBeCloseTo((800 * 2 + 100 * 8 + 200 * 0.5) / 1_000_000, 12)
  const long: PriceTier[] = [...gptPrice, { input: 4, output: 16, cacheRead: 1, cacheWrite: 4, tierSize: 500 }]
  expect(catalogCost(tokens, long)).toBeCloseTo((800 * 4 + 100 * 16 + 200 * 1) / 1_000_000, 12)
})

test("subscription prices require an explicit live zeroed cost and immutable raw list price", () => {
  const raw = livePriceMap([
    { id: "gpt-live", providerID: "openai", cost: [{ input: 2, output: 8, cache: { read: 0.5, write: 2 } }] },
    { id: "gpt-api", providerID: "openai", cost: [{ input: 2, output: 8, cache: { read: 0.5, write: 2 } }] },
    { id: "free", providerID: "opencode", cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }] },
    { id: "go-model", providerID: "opencode-go", cost: [{ input: 0.07, output: 0.35, cache: { read: 0.002, write: 0.25 } }] },
  ])
  expect(raw.get("openai/gpt-live")).toEqual(gptPrice)
  const live = subscriptionPriceMap(
    [
      { id: "gpt-live", providerID: "openai", cost: [] },
      { id: "gpt-api", providerID: "openai", cost: [{ input: 2, output: 8, cache: { read: 0.5, write: 2 } }] },
      { id: "gpt-unpriced", providerID: "openai", cost: [] },
      { id: "go-model", providerID: "opencode-go", cost: [] },
    ],
    raw,
  )
  expect([...live.keys()]).toEqual(["openai/gpt-live"])
  expect(mapPriceResolver(live)("openai", "gpt-live")).toEqual(gptPrice)
  expect(mapPriceResolver(live)("opencode-go", "go-model")).toBeUndefined()
})

test("fork creation and live capture boundaries scope historical backfill", () => {
  const forkCreated = 5_000
  const liveObserved = 6_000
  const messages = [
    assistant({ id: "copied", model: { providerID: "openai", id: "gpt" }, time: { created: 100, completed: 200 } }),
    assistant({ id: "new-live", model: { providerID: "openai", id: "gpt" }, time: { created: 5_100, completed: liveObserved } }),
    assistant({ id: "new-historical", model: { providerID: "openai", id: "gpt" }, time: { created: 5_200, completed: liveObserved - 100 } }),
  ]
  const price = mapPriceResolver(new Map([["openai/gpt", gptPrice]]))
  expect(estimateSessionCostDetailed(messages, { since: forkCreated, before: liveObserved, resolvePrice: price })).toMatchObject({
    amount: (100_000 * 2 + 10_000 * 8 + 750_000 * 0.5) / 1_000_000,
    priced: 1,
    unpriced: 0,
  })
  // Without a live capture boundary, all post-fork rows (and only those) are historical.
  expect(estimateSessionCostDetailed(messages, { since: forkCreated, resolvePrice: price }).priced).toBe(2)
})

test("an unknown price is skipped individually and never blocks later priced rows", () => {
  const messages = [
    assistant({
      id: "gone",
      model: { providerID: "custom", id: "removed" },
      time: { created: 1_000, completed: 1_010 },
    }),
    assistant({
      id: "known",
      model: { providerID: "openai", id: "gpt" },
      time: { created: 2_000, completed: 2_010 },
    }),
  ]
  const detail = estimateSessionCostDetailed(messages, { resolvePrice: mapPriceResolver(new Map([["openai/gpt", gptPrice]])) })
  expect(detail.amount).toBeCloseTo(0.655, 12)
  expect(detail).toMatchObject({ priced: 1, unpriced: 1 })
})

test("historical backfill is cumulative, matching official non-refunding session cost", () => {
  // Official session-projector.test keeps session.cost/tokens unchanged across
  // staged, cleared and committed reverts. Deleted rows are cumulative spend,
  // so historical backfill keeps them; there is deliberately no revert cutoff.
  const messages = [assistant({ id: "kept" }), assistant({ id: "reverted" })]
  expect(estimateSessionCost(messages, { resolvePrice: resolver })).toBeCloseTo(0.024, 12)
})
