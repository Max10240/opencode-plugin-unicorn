import { expect, test } from "bun:test"
import { ProjectTargetRegistry, type ProjectTarget, type TargetStorage } from "../src/registry.js"

class MemoryStorage implements TargetStorage {
  private readonly values = new Map<string, unknown>()
  async get(key: string) {
    return this.values.get(key)
  }
  async set(key: string, value: unknown) {
    this.values.set(key, value)
  }
  async remove(key: string) {
    this.values.delete(key)
  }
  async scan({ prefix }: { prefix: string }) {
    return {
      entries: [...this.values]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, value })),
    }
  }
}

function target(overrides: Partial<ProjectTarget> & Pick<ProjectTarget, "sessionID">): ProjectTarget {
  return {
    projectID: "project-1",
    directory: "/repo",
    workspace: "workspace-1",
    current: false,
    at: 1,
    ...overrides,
  }
}

test("stores and returns a target by session", async () => {
  const registry = new ProjectTargetRegistry(new MemoryStorage(), { alive: () => true })
  const entry = target({ sessionID: "ses_a", workspace: "workspace-a" })
  await registry.set(entry)
  expect(await registry.get("ses_a")).toEqual(entry)
  await registry.clear("ses_a")
  expect(await registry.get("ses_a")).toBeUndefined()
})

test("shares targets through storage across registry instances", async () => {
  const storage = new MemoryStorage()
  const first = new ProjectTargetRegistry(storage, { alive: () => true })
  const second = new ProjectTargetRegistry(storage, { alive: () => true })
  await first.set(target({ sessionID: "ses_a", projectID: "project-1" }))
  expect((await second.get("ses_a"))?.projectID).toBe("project-1")
})

test("finds a sibling only in the same project", async () => {
  const registry = new ProjectTargetRegistry(new MemoryStorage(), { alive: () => true })
  await registry.set(target({ sessionID: "ses_a", projectID: "project-1" }))
  await registry.set(target({ sessionID: "ses_b", projectID: "project-2", workspace: "workspace-b" }))
  expect((await registry.sibling({ projectID: "project-1", exclude: "ses_missing" }))?.sessionID).toBe("ses_a")
  expect((await registry.sibling({ projectID: "project-2", exclude: "ses_missing" }))?.sessionID).toBe("ses_b")
  expect(await registry.sibling({ projectID: "project-3", exclude: "ses_missing" })).toBeUndefined()
})

test("prefers the TUI that displays a session over one that only visited it", async () => {
  const registry = new ProjectTargetRegistry(new MemoryStorage(), { alive: () => true })
  await registry.set(target({ sessionID: "ses_visited", current: false, at: 99 }))
  await registry.set(target({ sessionID: "ses_current", current: true, at: 1 }))
  expect((await registry.sibling({ projectID: "project-1", exclude: "ses_x" }))?.sessionID).toBe("ses_current")
})

test("prefers the same worktree before the newest registration", async () => {
  const registry = new ProjectTargetRegistry(new MemoryStorage(), { alive: () => true })
  await registry.set(target({ sessionID: "ses_other", current: true, at: 20, directory: "/other" }))
  await registry.set(target({ sessionID: "ses_here", current: true, at: 1, directory: "/repo" }))
  expect(
    (await registry.sibling({ projectID: "project-1", exclude: "ses_x", directory: "/repo" }))?.sessionID,
  ).toBe("ses_here")
  expect((await registry.sibling({ projectID: "project-1", exclude: "ses_x" }))?.sessionID).toBe("ses_other")
})

test("breaks ties by the newest registration", async () => {
  const registry = new ProjectTargetRegistry(new MemoryStorage(), { alive: () => true })
  await registry.set(target({ sessionID: "ses_old", current: true, at: 10 }))
  await registry.set(target({ sessionID: "ses_new", current: true, at: 20 }))
  expect((await registry.sibling({ projectID: "project-1", exclude: "ses_x" }))?.sessionID).toBe("ses_new")
})

test("ignores and prunes siblings whose TUI pid died", async () => {
  const registry = new ProjectTargetRegistry(new MemoryStorage(), { alive: (pid) => pid !== 999 })
  await registry.set(target({ sessionID: "ses_dead", pid: 999 }))
  await registry.set(target({ sessionID: "ses_live", pid: 42 }))
  expect((await registry.sibling({ projectID: "project-1", exclude: "ses_x" }))?.sessionID).toBe("ses_live")
  expect(await registry.get("ses_dead")).toBeUndefined()
})

test("does nothing without storage", async () => {
  const registry = new ProjectTargetRegistry(undefined, { alive: () => true })
  await registry.set(target({ sessionID: "ses_a" }))
  expect(await registry.get("ses_a")).toBeUndefined()
  expect(await registry.sibling({ projectID: "project-1", exclude: "ses_x" })).toBeUndefined()
})
