import { expect, test } from "bun:test"
import type { DelayedQueueController, PersistedDelayedQueue } from "../src/controller.js"
import { loadStored, ownsSession } from "../src/index.js"

function state(): PersistedDelayedQueue {
  return { version: 1, boot: "boot", paused: false, items: [], updatedAt: 0 }
}

test("ownership is the exact session directory, not the project root", () => {
  const context = {
    location: { directory: "/repo", workspaceID: "w1", project: { canonical: "/repo" } },
  } as never
  expect(ownsSession(context, { location: { directory: "/repo", workspaceID: "w1" } })).toBe(true)
  expect(ownsSession(context, { location: { directory: "/repo/sub", workspaceID: "w1" } })).toBe(false)
  expect(ownsSession(context, { location: { directory: "/repo", workspaceID: "w2" } })).toBe(false)
  expect(ownsSession(context, { location: { directory: "/other" } })).toBe(false)
})

test("loading removes queues for sessions deleted while the plugin was stopped", async () => {
  const removed: string[] = []
  const hydrated: string[] = []
  const context = {
    location: { directory: "/repo", workspaceID: "w1" },
    storage: {
      scan: async () => ({
        entries: [
          { key: "state:ses_live", value: state() },
          { key: "state:ses_dead", value: state() },
        ],
      }),
      remove: async (key: string) => {
        removed.push(key)
      },
    },
    session: {
      list: async () => ({ data: [{ id: "ses_live" }], cursor: {} }),
      get: async ({ sessionID }: { sessionID: string }) => {
        if (sessionID === "ses_dead") throw new Error("Session not found")
        return { id: sessionID, location: { directory: "/repo", workspaceID: "w1" } }
      },
    },
  } as never
  const controller = {
    hydrate: (sessionID: string) => hydrated.push(sessionID),
  } as unknown as DelayedQueueController

  expect(await loadStored(context, controller)).toBe(1)
  expect(hydrated).toEqual(["ses_live"])
  expect(removed).toEqual(["state:ses_dead"])
})

test("loading keeps another folder's queue", async () => {
  const removed: string[] = []
  const hydrated: string[] = []
  const context = {
    location: { directory: "/repo/a", workspaceID: "w1" },
    storage: {
      scan: async () => ({ entries: [{ key: "state:ses_other", value: state() }] }),
      remove: async (key: string) => {
        removed.push(key)
      },
    },
    session: {
      list: async () => ({ data: [{ id: "ses_other" }], cursor: {} }),
      get: async () => ({ id: "ses_other", location: { directory: "/repo/b", workspaceID: "w1" } }),
    },
  } as never
  const controller = {
    hydrate: (sessionID: string) => hydrated.push(sessionID),
  } as unknown as DelayedQueueController

  expect(await loadStored(context, controller)).toBe(0)
  expect(hydrated).toEqual([])
  expect(removed).toEqual([])
})
