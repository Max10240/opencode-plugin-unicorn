import { expect, test } from "bun:test"
import { TuiTargetStore } from "../src/targets.js"

function fixture(options: { ttlMs?: number; alive?: (pid: number) => boolean } = {}) {
  let now = 1_000
  const store = new TuiTargetStore({
    ttlMs: options.ttlMs ?? 15_000,
    now: () => now,
    alive: options.alive ?? (() => true),
  })
  return {
    store,
    advance(ms: number) {
      now += ms
    },
  }
}

test("registers and returns a target", () => {
  const fx = fixture()
  fx.store.register("ses_a", { workspace: "workspace-a", surface: "surface-a", pid: 42 })
  expect(fx.store.get("ses_a")).toEqual({
    workspace: "workspace-a",
    surface: "surface-a",
    pid: 42,
    at: 1_000,
  })
})

test("a target expires after its ttl", () => {
  const fx = fixture({ ttlMs: 5_000 })
  fx.store.register("ses_a", { workspace: "workspace-a" })
  fx.advance(5_000)
  expect(fx.store.get("ses_a")?.workspace).toBe("workspace-a")
  fx.advance(1)
  expect(fx.store.get("ses_a")).toBeUndefined()
})

test("a target with a dead pid is rejected", () => {
  const fx = fixture({ alive: (pid) => pid !== 999 })
  fx.store.register("ses_a", { workspace: "workspace-a", pid: 999 })
  expect(fx.store.get("ses_a")).toBeUndefined()
  expect(fx.store.list()).toEqual([])
})

test("clear removes one target and clearAll removes everything", () => {
  const fx = fixture()
  fx.store.register("ses_a", { workspace: "workspace-a" })
  fx.store.register("ses_b", { workspace: "workspace-b" })
  expect(fx.store.clear("ses_a")).toBe(true)
  expect(fx.store.clear("ses_a")).toBe(false)
  expect(fx.store.list().map((entry) => entry.sessionID)).toEqual(["ses_b"])
  fx.store.clearAll()
  expect(fx.store.list()).toEqual([])
})

test("list omits stale and dead targets", () => {
  const fx = fixture({ ttlMs: 5_000, alive: (pid) => pid !== 999 })
  fx.store.register("ses_a", { workspace: "workspace-a" })
  fx.store.register("ses_b", { workspace: "workspace-b", pid: 999 })
  fx.advance(5_001)
  fx.store.register("ses_c", { workspace: "workspace-c" })
  expect(fx.store.list().map((entry) => entry.sessionID)).toEqual(["ses_c"])
})
