import { expect, test } from "bun:test"
import { SessionCostStore, ZERO_TOTALS, type CostStorageLike } from "../src/cost-store.js"

function fakeStorage() {
  const map = new Map<string, unknown>()
  let sets = 0
  let removes = 0
  return {
    map,
    get sets() {
      return sets
    },
    get removes() {
      return removes
    },
    get: async (key: string) => map.get(key),
    set: async (key: string, value: unknown) => {
      sets++
      map.set(key, value)
    },
    remove: async (key: string) => {
      removes++
      map.delete(key)
    },
    scan: async (options: { prefix: string; after?: string; limit?: number }) => {
      const keys = [...map.keys()].filter((key) => key.startsWith(options.prefix) && (options.after === undefined || key > options.after)).sort()
      const limit = options.limit ?? 1000
      const page = keys.slice(0, limit)
      return {
        entries: page.map((key) => ({ key, value: map.get(key) })),
        ...(keys.length > limit ? { next: page.at(-1) } : {}),
      }
    },
  }
}

test("Go allowance is quota and takes priority over list_cost, with isolated session totals", async () => {
  const storage = fakeStorage()
  const store = new SessionCostStore(storage)
  await store.add("ses_a", { allowance: 0.0014216, listCost: 0.00236933, cost: 0, billingSource: "go" }, 1_000)
  await store.add("ses_a", { allowance: 0.0000072, listCost: 0.0000096, cost: 0, billingSource: "go-plus" }, 2_000)
  await store.add("ses_b", { allowance: 0.5, listCost: 0.8, cost: 0, billingSource: "go" }, 1_500)
  const totalsA = await store.totalsFor("ses_a")
  expect(totalsA).toMatchObject({
    version: 4,
    allowance: 0.0014288,
    allowanceCount: 2,
    listCost: 0,
    listCostCount: 0,
    count: 2,
    firstCapturedAt: 1_000,
  })
  expect(await store.totalsFor("ses_missing")).toEqual(ZERO_TOTALS)
  expect((await store.totalsFor("ses_b")).allowance).toBe(0.5)

  const reloaded = new SessionCostStore(storage)
  expect((await reloaded.totalsFor("ses_a")).allowance).toBeCloseTo(0.0014288, 12)
  await reloaded.removeSession("ses_a")
  expect(await reloaded.totalsFor("ses_a")).toEqual(ZERO_TOTALS)
  expect(storage.map.has("session-cost:ses_a")).toBe(false)
  expect((await reloaded.totalsFor("ses_b")).allowance).toBe(0.5)
})

test("missing allowance is kept as a distinctly labelled list-price fallback, never quota", async () => {
  const store = new SessionCostStore(fakeStorage())
  await store.add("ses_q", { allowance: 0.03, listCost: 0.06, billingSource: "go" }, 100)
  await store.add("ses_q", { listCost: 0.02, billingSource: "go" }, 200)
  expect(await store.totalsFor("ses_q")).toMatchObject({
    allowance: 0.03,
    allowanceCount: 1,
    listCost: 0.02,
    listCostCount: 1,
  })
  await store.add("ses_list", { listCost: 0.04, billingSource: "go" }, 300)
  expect(await store.totalsFor("ses_list")).toMatchObject({
    allowance: 0,
    allowanceCount: 0,
    listCost: 0.04,
    listCostCount: 1,
  })
})

test("free, balance, BYOK and cost-only captures never become quota or trigger writes", async () => {
  const storage = fakeStorage()
  const store = new SessionCostStore(storage)
  for (const captured of [
    { cost: 0, listCost: 0.5, billingSource: "free" },
    { cost: 1.2, listCost: 1.2, allowance: 0.4, billingSource: "balance" },
    { cost: 0.3, listCost: 0.3, billingSource: "byok" },
    { cost: 0, billingSource: "go" },
  ]) {
    expect(await store.add("ses_g", captured, 100)).toBe(false)
  }
  expect(await store.totalsFor("ses_g")).toEqual(ZERO_TOTALS)
  expect(storage.sets).toBe(0)
})

test("live boundary and host-price totals persist across reloads", async () => {
  const storage = fakeStorage()
  const store = new SessionCostStore(storage)
  expect(await store.markLiveBoundary("ses_live", 5_000)).toBe(true)
  expect(await store.markLiveBoundary("ses_live", 5_500)).toBe(false)
  expect(await store.addLive("ses_live", 0.28, 5_100)).toBe(true)
  expect(await store.addLive("ses_live", 0.125, 5_200)).toBe(true)
  expect(await store.totalsFor("ses_live")).toMatchObject({
    liveSince: 5_000,
    liveCost: 0.405,
    liveCount: 2,
    firstCapturedAt: 5_000,
  })
  const reloaded = new SessionCostStore(storage)
  expect(await reloaded.totalsFor("ses_live")).toMatchObject({ liveSince: 5_000, liveCost: 0.405, liveCount: 2 })
  expect(await reloaded.totalsFor("ses_other")).toEqual(ZERO_TOTALS)
})

test("legacy v1 totals keep Go quota and old derived evidence until reliable migration, never mixing list cost into quota", async () => {
  const storage = fakeStorage()
  storage.map.set("session-cost:ses_old", {
    allowance: 0.036,
    listCost: 0.06,
    cost: 0,
    count: 3,
    firstCapturedAt: 500,
    estimated: 9,
    estSeq: 42,
    estCapturedCount: 2,
  })
  storage.map.set("session-cost:ses_legacy_list", {
    allowance: 0,
    listCost: 0.08,
    cost: 0,
    count: 2,
    firstCapturedAt: 600,
    estimated: 0,
    estSeq: 0,
    estCapturedCount: 0,
  })
  const store = new SessionCostStore(storage)
  expect(await store.totalsFor("ses_old")).toMatchObject({
    version: 4,
    allowance: 0.036,
    allowanceCount: 3,
    listCost: 0,
    listCostCount: 0,
    estimated: 9,
    estSeq: 42,
    estClosed: false,
    migration: "required",
    liveCost: 0,
  })
  expect(await store.totalsFor("ses_legacy_list")).toMatchObject({
    allowance: 0,
    allowanceCount: 0,
    listCost: 0.08,
    listCostCount: 2,
  })
  expect(await store.totalsFor("ses_new_absent")).toEqual(ZERO_TOTALS)
})

test("unchanged estimate refresh performs no storage write; closing writes once", async () => {
  const storage = fakeStorage()
  const store = new SessionCostStore(storage)
  await store.applyEstimated("ses_est", 0.25, 10, false)
  expect(storage.sets).toBe(1)
  await store.applyEstimated("ses_est", 0.25, 10, false)
  expect(storage.sets).toBe(1)
  const closed = await store.applyEstimated("ses_est", 0.25, 10, true)
  expect(closed.estClosed).toBe(true)
  expect(storage.sets).toBe(2)
  expect(await store.totalsFor("ses_est")).toMatchObject({ estimated: 0.25, estSeq: 10, estClosed: true })
})

test("concurrent first loads share one read and preserve stored totals", async () => {
  const storage = fakeStorage()
  storage.map.set("session-cost:ses_load", { version: 4, allowance: 1, allowanceCount: 5, count: 5, firstCapturedAt: 100 })
  const store = new SessionCostStore(storage)
  const [a, b] = await Promise.all([store.totalsFor("ses_load"), store.totalsFor("ses_load")])
  expect(a.count).toBe(5)
  expect(b.allowance).toBe(1)
  await store.add("ses_load", { allowance: 0.25, billingSource: "go" }, 200)
  const after = await store.totalsFor("ses_load")
  expect(after.count).toBe(6)
  expect(after.allowance).toBeCloseTo(1.25, 12)
  expect(after.firstCapturedAt).toBe(100)
})

test("title and generate captures add quota without affecting any step mapping", async () => {
  const store = new SessionCostStore(fakeStorage())
  await store.add("ses_t", { allowance: 0.1, billingSource: "go" }, 100)
  await store.add("ses_t", { allowance: 0.02, billingSource: "go" }, 200)
  expect(await store.totalsFor("ses_t")).toMatchObject({ count: 2 })
  expect((await store.totalsFor("ses_t")).allowance).toBeCloseTo(0.12, 12)
})

test("live step IDs deduplicate terminal reports in memory and across reload", async () => {
  const storage = fakeStorage()
  const store = new SessionCostStore(storage)
  expect(await store.addLive("ses_steps", 0.28, 1_000, "msg_one")).toBe(true)
  expect(await store.addLive("ses_steps", 0.28, 1_001, "msg_one")).toBe(false)
  expect(storage.sets).toBe(2) // one small totals write + one marker key, never a growing ID array
  expect(storage.map.get("session-cost:ses_steps")).not.toHaveProperty("liveSteps")
  expect(storage.map.has("session-step:ses_steps:msg_one")).toBe(true)
  const reloaded = new SessionCostStore(storage)
  expect(await reloaded.addLive("ses_steps", 0.28, 1_002, "msg_one")).toBe(false)
  expect(await reloaded.addLive("ses_steps", 0.014, 1_003, "msg_two")).toBe(true)
  const totals = await reloaded.totalsFor("ses_steps")
  expect(totals.liveCost).toBeCloseTo(0.294, 12)
  expect(totals).toMatchObject({ liveCount: 2 })
  expect(storage.map.has("session-step:ses_steps:msg_two")).toBe(true)
  expect(JSON.stringify(storage.map.get("session-cost:ses_steps")).length).toBeLessThan(400)
})

test("per-step dedup markers keep totals O(1) instead of rewriting a growing array", async () => {
  const storage = fakeStorage()
  const store = new SessionCostStore(storage)
  for (let index = 0; index < 512; index++) {
    expect(await store.addLive("ses_many", 0.001, index + 1, `msg_${index}`)).toBe(true)
  }
  const totals = await store.totalsFor("ses_many")
  expect(totals.liveCost).toBeCloseTo(0.512, 12)
  expect(totals).toMatchObject({ liveCount: 512 })
  expect(JSON.stringify(totals)).not.toContain("msg_")
  expect(JSON.stringify(storage.map.get("session-cost:ses_many")).length).toBeLessThan(400)
  expect([...storage.map.keys()].filter((key) => key.startsWith("session-step:ses_many:")).length).toBe(512)
  expect(storage.sets).toBe(512 * 2) // small fixed totals + one tiny marker per step
  await store.removeSession("ses_many")
  expect([...storage.map.keys()].filter((key) => key.startsWith("session-step:ses_many:")).length).toBe(0)
  expect(storage.map.size).toBe(0)
})

test("a failed storage load is retried instead of sticking at zero", async () => {
  let failures = 1
  const store = new SessionCostStore({
    get: async () => {
      if (failures-- > 0) throw new Error("transient")
      return { version: 4, allowance: 1, allowanceCount: 2, count: 2, firstCapturedAt: 100 }
    },
    set: async () => {},
    remove: async () => {},
  } satisfies CostStorageLike)
  expect((await store.totalsFor("ses_retry")).count).toBe(0)
  const retried = await store.totalsFor("ses_retry")
  expect(retried.count).toBe(2)
  expect(retried.allowance).toBe(1)
})

test("removal during a load does not resurrect totals", async () => {
  let releaseGet: (() => void) | undefined
  const gate = new Promise<void>((resolve) => { releaseGet = resolve })
  const stored = { version: 4, allowance: 3, allowanceCount: 3, listCost: 0, listCostCount: 0, cost: 0, count: 3, firstCapturedAt: 50 }
  let alive = true
  const store = new SessionCostStore({
    get: async () => { const snapshot = alive ? stored : undefined; await gate; return snapshot },
    set: async () => {},
    remove: async () => { alive = false },
  })
  const pending = store.totalsFor("ses_gone")
  await store.removeSession("ses_gone")
  releaseGet!()
  expect((await pending).count).toBe(0)
  expect((await store.totalsFor("ses_gone")).count).toBe(0)
})

test("applyEstimated, live capture and boundary after removal never resurrect the session", async () => {
  const storage = fakeStorage()
  const store = new SessionCostStore(storage)
  await store.add("ses_z", { allowance: 1, billingSource: "go" }, 100)
  await store.removeSession("ses_z")
  await store.applyEstimated("ses_z", 5, 10, true)
  expect(await store.markLiveBoundary("ses_z", 100)).toBe(false)
  expect(await store.addLive("ses_z", 5, 100)).toBe(false)
  expect(await store.totalsFor("ses_z")).toEqual(ZERO_TOTALS)
  expect(storage.map.has("session-cost:ses_z")).toBe(false)
})

test("concurrent adds to one session do not lose increments", async () => {
  const storage = fakeStorage()
  const store = new SessionCostStore(storage)
  await Promise.all(Array.from({ length: 20 }, (_, index) => store.add("ses_x", { allowance: 0.1, billingSource: "go" }, 5_000 + index)))
  const totals = await store.totalsFor("ses_x")
  expect(totals.count).toBe(20)
  expect(totals.allowance).toBeCloseTo(2, 10)
})
