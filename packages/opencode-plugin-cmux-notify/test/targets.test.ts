import { expect, test } from "bun:test"
import { TuiTargetStore } from "../src/targets.js"

function fixture(options: { alive?: (pid: number) => boolean } = {}) {
  let now = 1_000
  const store = new TuiTargetStore({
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
    current: true,
    at: 1_000,
  })
})

test("a target stays until it is cleared", () => {
  const fx = fixture()
  fx.store.register("ses_a", { workspace: "workspace-a" })
  fx.advance(24 * 60 * 60_000)
  expect(fx.store.get("ses_a")?.workspace).toBe("workspace-a")
})

test("a target with a dead pid is rejected", () => {
  const fx = fixture({ alive: (pid) => pid !== 999 })
  fx.store.register("ses_a", { workspace: "workspace-a", pid: 999 })
  expect(fx.store.get("ses_a")).toBeUndefined()
  expect(fx.store.list()).toEqual([])
})

test("records whether the registering TUI displays the session", () => {
  const fx = fixture()
  fx.store.register("ses_a", { workspace: "workspace-a", current: false })
  expect(fx.store.get("ses_a")?.current).toBe(false)
  fx.store.register("ses_a", { workspace: "workspace-a", current: true })
  expect(fx.store.get("ses_a")?.current).toBe(true)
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

test("list omits targets whose pid died", () => {
  const fx = fixture({ alive: (pid) => pid !== 999 })
  fx.store.register("ses_a", { workspace: "workspace-a" })
  fx.store.register("ses_b", { workspace: "workspace-b", pid: 999 })
  fx.store.register("ses_c", { workspace: "workspace-c" })
  expect(fx.store.list().map((entry) => entry.sessionID)).toEqual(["ses_a", "ses_c"])
})
