import { expect, test } from "bun:test"
import { SessionCostStore } from "../src/cost-store.js"

function fakeStorage() {
  const map = new Map<string, unknown>()
  return {
    map,
    get: async (key: string) => map.get(key),
    set: async (key: string, value: unknown) => {
      map.set(key, value)
    },
    remove: async (key: string) => {
      map.delete(key)
    },
  }
}

test("accumulates captures per session and reloads them from storage", async () => {
  const storage = fakeStorage()
  const store = new SessionCostStore(storage)
  await store.add("ses_a", { allowance: 0.0014216, listCost: 0.00236933, cost: 0 }, 1_000)
  await store.add("ses_a", { allowance: 0.0000072, listCost: 0.0000096, cost: 0 }, 2_000)
  await store.add("ses_b", { allowance: 0.5, listCost: 0.8, cost: 0 }, 1_500)
  const totalsA = await store.totalsFor("ses_a")
  expect(totalsA.allowance).toBeCloseTo(0.0014288, 12)
  expect(totalsA.listCost).toBeCloseTo(0.00237893, 12)
  expect(totalsA.cost).toBe(0)
  expect(totalsA.count).toBe(2)
  expect(totalsA.firstCapturedAt).toBe(1_000)
  expect(await store.totalsFor("ses_missing")).toEqual({ allowance: 0, listCost: 0, cost: 0, count: 0, firstCapturedAt: 0, estimated: 0, estSeq: 0, estCapturedCount: 0 })

  const reloaded = new SessionCostStore(storage)
  expect((await reloaded.totalsFor("ses_a")).count).toBe(2)
  await reloaded.removeSession("ses_a")
  expect(await reloaded.totalsFor("ses_a")).toEqual({ allowance: 0, listCost: 0, cost: 0, count: 0, firstCapturedAt: 0, estimated: 0, estSeq: 0, estCapturedCount: 0 })
  expect(storage.map.has("session-cost:ses_a")).toBe(false)
  expect((await reloaded.totalsFor("ses_b")).allowance).toBe(0.5)
})

test("concurrent first loads share one read and preserve stored totals", async () => {
  const storage = fakeStorage()
  storage.map.set("session-cost:ses_load", { allowance: 1, listCost: 2, cost: 0, count: 5, firstCapturedAt: 100 })
  const store = new SessionCostStore(storage)
  const [a, b] = await Promise.all([store.totalsFor("ses_load"), store.totalsFor("ses_load")])
  expect(a.count).toBe(5)
  expect(b.allowance).toBe(1)
  await store.add("ses_load", { allowance: 0.25 }, 200)
  const after = await store.totalsFor("ses_load")
  expect(after.count).toBe(6)
  expect(after.allowance).toBeCloseTo(1.25, 12)
  expect(after.firstCapturedAt).toBe(100)
})

test("title captures add allowance without shifting the step count", async () => {
  const store = new SessionCostStore(fakeStorage())
  await store.add("ses_t", { allowance: 0.1 }, 100, "primary")
  await store.add("ses_t", { allowance: 0.02 }, 200, "title")
  const totals = await store.totalsFor("ses_t")
  expect(totals.count).toBe(1)
  expect(totals.allowance).toBeCloseTo(0.12, 12)
})

test("a title-only record (allowance without a step count) survives reload", async () => {
  const storage = fakeStorage()
  const store = new SessionCostStore(storage)
  await store.add("ses_title", { allowance: 0.0001848, listCost: 0.0000462, cost: 0 }, 1_000, "title")
  const reloaded = new SessionCostStore(storage)
  const totals = await reloaded.totalsFor("ses_title")
  expect(totals.count).toBe(0)
  expect(totals.allowance).toBeCloseTo(0.0001848, 12)
})

test("a failed storage load is retried instead of sticking at zero", async () => {
  let failures = 1
  const store = new SessionCostStore({
    get: async () => {
      if (failures-- > 0) throw new Error("transient")
      return { allowance: 1, listCost: 2, cost: 0, count: 2, firstCapturedAt: 100, estimated: 0, estSeq: 0, estCapturedCount: 0 }
    },
    set: async () => {},
    remove: async () => {},
  })
  expect((await store.totalsFor("ses_retry")).count).toBe(0)
  const retried = await store.totalsFor("ses_retry")
  expect(retried.count).toBe(2)
  expect(retried.allowance).toBe(1)
})

test("removal during a load does not resurrect totals", async () => {
  let releaseGet: (() => void) | undefined
  const gate = new Promise<void>((resolve) => { releaseGet = resolve })
  const stored = { allowance: 3, listCost: 4, cost: 0, count: 3, firstCapturedAt: 50, estimated: 0, estSeq: 0, estCapturedCount: 0 }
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

test("applyEstimated after removal does not resurrect the session", async () => {
  const storage = fakeStorage()
  const store = new SessionCostStore(storage)
  await store.add("ses_z", { allowance: 1 }, 100, "primary")
  await store.removeSession("ses_z")
  await store.applyEstimated("ses_z", 5, 10, 1)
  expect((await store.totalsFor("ses_z")).count).toBe(0)
  expect(storage.map.has("session-cost:ses_z")).toBe(false)
})

test("concurrent adds to one session do not lose increments", async () => {
  const store = new SessionCostStore(fakeStorage())
  await Promise.all(Array.from({ length: 20 }, () => store.add("ses_x", { allowance: 0.1 }, 5_000)))
  const totals = await store.totalsFor("ses_x")
  expect(totals.count).toBe(20)
  expect(totals.allowance).toBeCloseTo(2, 10)
})
