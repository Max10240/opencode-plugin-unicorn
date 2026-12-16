import { expect, test } from "bun:test"
import { decodePersisted, loadStored, ownsSession } from "../src/index.js"
import type { PersistedInfiniteLoop } from "../src/controller.js"

const OWN_DIRECTORY = "/work/own"
const OTHER_DIRECTORY = "/work/other"

type FakeSession = {
  readonly id: string
  readonly location?: { readonly directory?: string; readonly workspaceID?: string }
}

function persisted(sessionID: string, overrides: Partial<PersistedInfiniteLoop> = {}): PersistedInfiniteLoop {
  const now = Date.now()
  return {
    version: 1,
    sessionID,
    startedAt: now - 60_000,
    deadline: now + 3_600_000,
    cooldownMs: 5_000,
    sentCount: 2,
    ...overrides,
  }
}

function harness(options: {
  readonly sessions?: ReadonlyMap<string, FakeSession>
  readonly failingGets?: ReadonlySet<string>
  readonly stored?: ReadonlyArray<PersistedInfiniteLoop>
} = {}) {
  const sessions = options.sessions ?? new Map<string, FakeSession>()
  const failingGets = options.failingGets ?? new Set<string>()
  const entries = new Map<string, unknown>()
  for (const task of options.stored ?? []) entries.set(`task:${task.sessionID}`, { ...task, updatedAt: Date.now() })
  const remembered: unknown[] = []
  const restored: PersistedInfiniteLoop[] = []
  const storage = {
    get: async (key: string) => entries.get(key),
    set: async (key: string, value: unknown) => { entries.set(key, value) },
    remove: async (key: string) => { entries.delete(key) },
    scan: async (input: { prefix: string; limit?: number; after?: string }) => {
      const keys = [...entries.keys()]
        .filter((key) => key.startsWith(input.prefix) && (input.after === undefined || key > input.after))
        .sort()
      const page = keys.slice(0, input.limit ?? keys.length)
      return {
        entries: page.map((key) => ({ key, value: entries.get(key) })),
        ...(keys.length > page.length ? { next: page[page.length - 1] } : {}),
      }
    },
  }
  const session = {
    get: async ({ sessionID }: { sessionID: string }) => {
      if (failingGets.has(sessionID)) throw new Error("transient read failure")
      const info = sessions.get(sessionID)
      if (!info) throw new Error("session not found")
      return info
    },
    list: async () => ({ data: [...sessions.values()] }),
  }
  const context = { location: { directory: OWN_DIRECTORY }, storage, session }
  const controller = {
    restore: (task: PersistedInfiniteLoop) => {
      restored.push(task)
      return true
    },
  }
  const tracker = { remember: (info: unknown) => remembered.push(info) }
  return { context, controller, tracker, entries, remembered, restored }
}

test("decodePersisted keeps a valid snapshot and the fields that matter", () => {
  const now = Date.now()
  expect(
    decodePersisted({
      version: 1,
      sessionID: "s1",
      startedAt: now - 1_000,
      deadline: now + 1_000,
      cooldownMs: 500,
      sentCount: 3,
      lastSentAt: now - 500,
      lastInputAt: now - 250,
      paused: true,
      updatedAt: now,
    }),
  ).toEqual({
    version: 1,
    sessionID: "s1",
    startedAt: now - 1_000,
    deadline: now + 1_000,
    cooldownMs: 500,
    sentCount: 3,
    lastSentAt: now - 500,
    lastInputAt: now - 250,
    paused: true,
  })
})

test("decodePersisted rejects corrupt snapshots and drops invalid optional fields", () => {
  const now = Date.now()
  const valid = {
    version: 1 as const,
    sessionID: "s1",
    startedAt: now - 1_000,
    deadline: now + 1_000,
    cooldownMs: 0,
    sentCount: 0,
  }
  expect(decodePersisted(undefined)).toBeUndefined()
  expect(decodePersisted("task")).toBeUndefined()
  expect(decodePersisted({ ...valid, version: 2 })).toBeUndefined()
  expect(decodePersisted({ ...valid, sessionID: "" })).toBeUndefined()
  expect(decodePersisted({ ...valid, deadline: now - 2_000 })).toBeUndefined()
  expect(decodePersisted({ ...valid, cooldownMs: -1 })).toBeUndefined()
  expect(decodePersisted({ ...valid, sentCount: 1.5 })).toBeUndefined()
  expect(decodePersisted({ ...valid, lastSentAt: "soon" })).toEqual(valid)
})

test("ownsSession only claims sessions at the exact directory", () => {
  const context = { location: { directory: OWN_DIRECTORY, workspaceID: "ws1" } }
  expect(ownsSession(context as never, { location: { directory: OWN_DIRECTORY, workspaceID: "ws1" } })).toBe(true)
  expect(ownsSession(context as never, { location: { directory: OWN_DIRECTORY } })).toBe(true)
  expect(ownsSession(context as never, { location: { directory: OTHER_DIRECTORY, workspaceID: "ws1" } })).toBe(false)
  expect(ownsSession(context as never, { location: { directory: OWN_DIRECTORY, workspaceID: "ws2" } })).toBe(false)
  expect(ownsSession(context as never, undefined)).toBe(false)
  expect(ownsSession({} as never, { location: { directory: OTHER_DIRECTORY } })).toBe(true)
})

test("loadStored restores only this directory sessions and leaves sibling entries stored", async () => {
  const own = persisted("s-own")
  const sibling = persisted("s-other")
  const fx = harness({
    sessions: new Map([
      ["s-own", { id: "s-own", location: { directory: OWN_DIRECTORY } }],
      ["s-other", { id: "s-other", location: { directory: OTHER_DIRECTORY } }],
    ]),
    stored: [own, sibling],
  })
  const loaded = await loadStored(fx.context as never, fx.controller, fx.tracker)
  expect(loaded).toBe(1)
  expect(fx.restored).toEqual([own])
  expect(fx.remembered).toEqual([{ id: "s-own", location: { directory: OWN_DIRECTORY } }])
  // The other folder keeps its entry for its own location to hydrate.
  expect(fx.entries.has("task:s-other")).toBe(true)
})

test("loadStored removes expired tasks and tasks whose session is provably gone", async () => {
  const now = Date.now()
  const fx = harness({
    sessions: new Map([["s-live", { id: "s-live", location: { directory: OWN_DIRECTORY } }]]),
    stored: [
      persisted("s-expired", { startedAt: now - 7_200_000, deadline: now - 1_000 }),
      persisted("s-deleted"),
    ],
  })
  const loaded = await loadStored(fx.context as never, fx.controller, fx.tracker)
  expect(loaded).toBe(0)
  expect(fx.entries.has("task:s-expired")).toBe(false)
  expect(fx.entries.has("task:s-deleted")).toBe(false)
})

test("loadStored keeps the entry when the session read fails transiently", async () => {
  const fx = harness({
    sessions: new Map([["s-flaky", { id: "s-flaky", location: { directory: OWN_DIRECTORY } }]]),
    failingGets: new Set(["s-flaky"]),
    stored: [persisted("s-flaky")],
  })
  const loaded = await loadStored(fx.context as never, fx.controller, fx.tracker)
  expect(loaded).toBe(0)
  expect(fx.restored).toEqual([])
  expect(fx.entries.has("task:s-flaky")).toBe(true)
})

test("loadStored does nothing without storage", async () => {
  const fx = harness({ stored: [persisted("s1")] })
  const context = { location: { directory: OWN_DIRECTORY }, session: fx.context.session }
  expect(await loadStored(context as never, fx.controller, fx.tracker)).toBe(0)
  expect(fx.restored).toEqual([])
})
