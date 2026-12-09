import { expect, test } from "bun:test"
import {
  DelayedQueueController,
  type DelayedQueueBackground,
  type DelayedQueueItem,
  type DelayedQueueJob,
  type DelayedQueueStatus,
  type PersistedDelayedQueue,
} from "../src/controller.js"
import { WAIT_KINDS } from "../src/options.js"

const START = 10_000
const RECHECK = 1_000

function fixture(
  options: {
    failDeliveries?: number
    admitFailures?: number
    waitKinds?: readonly (typeof WAIT_KINDS)[number][]
    ownCommands?: readonly string[]
  } = {},
) {
  let now = START
  let nextTimer = 0
  const timers = new Map<number, { at: number; run: () => void }>()
  const busy = new Set<string>()
  const parents = new Map<string, string>()
  const delivered: Array<{ sessionID: string; text: string; id: string; item: DelayedQueueItem }> = []
  const saved: PersistedDelayedQueue[] = []
  const statuses: DelayedQueueStatus[] = []
  const errors: unknown[] = []
  let failures = options.failDeliveries ?? 0
  let admits = options.admitFailures ?? 0

  const controller = new DelayedQueueController({
    boot: "boot-a",
    recheckMs: RECHECK,
    waitKinds: options.waitKinds ?? WAIT_KINDS,
    waitDescendants: true,
    pauseOnInterrupt: true,
    pauseOnFailure: true,
    ownCommands: options.ownCommands,
    now: () => now,
    timers: {
      setTimeout: (run, delay) => {
        const id = ++nextTimer
        timers.set(id, { at: now + delay, run })
        return id
      },
      clearTimeout: (timer) => {
        timers.delete(timer as number)
      },
    },
    isBusy: async (sessionID) => busy.has(sessionID),
    parentOf: async (sessionID) => parents.get(sessionID),
    deliver: async (sessionID, item) => {
      if (failures > 0) {
        failures -= 1
        if (admits > 0) {
          admits -= 1
          controller.onPromptAdmitted(sessionID, item.id)
        }
        throw new Error("delivery failed")
      }
      delivered.push({ sessionID, text: item.text, id: item.id, item })
    },
    save: async (_sessionID, state) => {
      saved.push(state)
    },
    onChange: (status) => {
      statuses.push(status)
    },
    onError: (error) => {
      errors.push(error)
    },
  })

  const flush = async () => {
    for (let index = 0; index < 20; index++) await Promise.resolve()
  }

  const advance = async (ms: number) => {
    const target = now + ms
    for (;;) {
      let pick: [number, { at: number; run: () => void }] | undefined
      for (const entry of timers) {
        if (entry[1].at > target) continue
        if (!pick || entry[1].at < pick[1].at) pick = entry
      }
      if (!pick) break
      now = pick[1].at
      timers.delete(pick[0])
      pick[1].run()
      await flush()
    }
    now = target
    await flush()
  }

  return {
    controller,
    advance,
    flush,
    delivered,
    saved,
    statuses,
    errors,
    busy,
    parents,
    now: () => now,
    job(overrides: Partial<DelayedQueueJob> & Pick<DelayedQueueJob, "id" | "kind" | "sessionID">): DelayedQueueJob {
      return { status: "running", ...overrides }
    },
  }
}

function ownShell(sessionID: string, shellID = "sh1"): DelayedQueueBackground {
  return { kind: "shell", sessionID, shellID, command: "bun test" }
}

function childShell(sessionID: string, shellID = "sh-child"): DelayedQueueBackground {
  return { kind: "shell", sessionID, shellID, command: "bun dev" }
}

test("delivers immediately when the session is idle and the job list is empty", async () => {
  const fx = fixture()
  const status = await fx.controller.enqueue("s1", "later", [])
  expect(fx.delivered).toMatchObject([{ sessionID: "s1", text: "later" }])
  expect(fx.delivered[0]?.id).toMatch(/^msg_/)
  expect(status.items).toEqual([])
  expect(status.observed).toBe(true)
})

test("waits for a busy session and delivers at the idle hook", async () => {
  const fx = fixture()
  fx.busy.add("s1")
  await fx.controller.enqueue("s1", "later", [])
  expect(fx.delivered).toEqual([])
  fx.busy.delete("s1")
  await fx.controller.onIdle("s1", [])
  expect(fx.delivered.map((item) => item.text)).toEqual(["later"])
})

test("waits while the session owns background work and the wake re-runs the hook", async () => {
  const fx = fixture()
  fx.busy.add("s1")
  await fx.controller.enqueue("s1", "later", [])
  fx.busy.delete("s1")
  await fx.controller.onIdle("s1", [ownShell("s1")])
  expect(fx.delivered).toEqual([])
  await fx.controller.onIdle("s1", [])
  expect(fx.delivered.map((item) => item.text)).toEqual(["later"])
})

test("waits for descendant background work until the descendant re-idles", async () => {
  const fx = fixture()
  fx.parents.set("child", "s1")
  fx.busy.add("s1")
  await fx.controller.enqueue("s1", "later", [])
  fx.busy.delete("s1")
  await fx.controller.onIdle("s1", [childShell("child")])
  expect(fx.delivered).toEqual([])
  await fx.advance(RECHECK)
  expect(fx.delivered).toEqual([])
  await fx.controller.onIdle("child", [])
  await fx.advance(RECHECK)
  expect(fx.delivered.map((item) => item.text)).toEqual(["later"])
})

test("pauses on a user interrupt and resumes only after a fresh prompt starts", async () => {
  const fx = fixture()
  fx.busy.add("s1")
  await fx.controller.enqueue("s1", "later", [])
  await fx.controller.onExecutionInterrupted("s1", "user")
  expect(fx.controller.status("s1").paused).toBe(true)
  await fx.controller.onPrompt("s1", false)
  expect(fx.controller.status("s1").paused).toBe(true)
  await fx.controller.onExecutionStarted("s1")
  expect(fx.controller.status("s1").paused).toBe(false)
  expect(fx.delivered).toEqual([])
  await fx.controller.onIdle("s1", [])
  expect(fx.delivered.map((item) => item.text)).toEqual(["later"])
})

test("a prompt steered into a running turn releases the pause at the idle boundary", async () => {
  const fx = fixture()
  fx.busy.add("s1")
  await fx.controller.enqueue("s1", "later", [])
  await fx.controller.onExecutionInterrupted("s1", "user")
  await fx.controller.onPrompt("s1", false)
  // The steer joins the turn that is already running, so no new start event follows.
  fx.busy.delete("s1")
  await fx.controller.onIdle("s1", [])
  expect(fx.controller.status("s1").paused).toBe(false)
  expect(fx.delivered.map((item) => item.text)).toEqual(["later"])
})

test("a prompt does not release a manual pause", async () => {
  const fx = fixture()
  fx.busy.add("s1")
  await fx.controller.enqueue("s1", "later", [])
  await fx.controller.pause("s1", "manual")
  fx.busy.delete("s1")
  await fx.controller.onPrompt("s1", false)
  await fx.controller.onExecutionStarted("s1")
  await fx.controller.onIdle("s1", [])
  expect(fx.controller.status("s1")).toMatchObject({ paused: true, pauseReason: "manual", items: [{ text: "later" }] })
  expect(fx.delivered).toEqual([])
})

test("does not pause when no message is waiting", async () => {
  const fx = fixture()
  await fx.controller.onExecutionInterrupted("s1", "user")
  expect(fx.controller.status("s1").paused).toBe(false)
  await fx.controller.onExecutionFailed("s1")
  expect(fx.controller.status("s1").paused).toBe(false)
})

test("pauses on execution failure", async () => {
  const fx = fixture()
  fx.busy.add("s1")
  await fx.controller.enqueue("s1", "later", [])
  await fx.controller.onExecutionFailed("s1")
  expect(fx.controller.status("s1").paused).toBe(true)
  expect(fx.controller.status("s1").pauseReason).toBe("failed")
})

test("delivers one message per idle boundary in FIFO order", async () => {
  const fx = fixture()
  fx.busy.add("s1")
  await fx.controller.enqueue("s1", "first", [])
  await fx.controller.enqueue("s1", "second", [])
  expect(fx.delivered).toEqual([])
  fx.busy.delete("s1")
  await fx.controller.onIdle("s1", [])
  expect(fx.delivered.map((item) => item.text)).toEqual(["first"])
  // The runner promotes the admitted prompt into a turn before the next boundary.
  fx.controller.onInboxDelivered("s1", fx.delivered[0]!.id)
  await fx.controller.onIdle("s1", [])
  expect(fx.delivered.map((item) => item.text)).toEqual(["first", "second"])
})

test("steer now overrides a pause and background work", async () => {
  const fx = fixture()
  fx.busy.add("s1")
  const status = await fx.controller.enqueue("s1", "first", [])
  const id = status.items[0]!.id
  await fx.controller.onExecutionInterrupted("s1", "user")
  await fx.controller.deliverNow("s1", id)
  expect(fx.delivered.map((item) => item.text)).toEqual(["first"])
  expect(fx.controller.status("s1").items).toEqual([])
})

test("removes and clears messages", async () => {
  const fx = fixture()
  fx.busy.add("s1")
  const status = await fx.controller.enqueue("s1", "first", [])
  await fx.controller.enqueue("s1", "second", [])
  expect(fx.controller.status("s1").items).toHaveLength(2)
  await fx.controller.remove("s1", [status.items[0]!.id])
  expect(fx.controller.status("s1").items.map((item) => item.text)).toEqual(["second"])
  await fx.controller.clear("s1")
  expect(fx.controller.status("s1").items).toEqual([])
})

test("clearing an auto-paused queue releases the pause", async () => {
  const fx = fixture()
  fx.busy.add("s1")
  await fx.controller.enqueue("s1", "later", [])
  await fx.controller.onExecutionInterrupted("s1", "user")
  expect(fx.controller.status("s1").paused).toBe(true)
  await fx.controller.clear("s1")
  const status = fx.controller.status("s1")
  expect(status.paused).toBe(false)
  expect(status.pauseReason).toBeUndefined()
  expect(status.items).toEqual([])
})

test("clearing a manually paused queue keeps the pause", async () => {
  const fx = fixture()
  fx.busy.add("s1")
  await fx.controller.enqueue("s1", "later", [])
  await fx.controller.pause("s1", "manual")
  await fx.controller.clear("s1")
  expect(fx.controller.status("s1")).toMatchObject({ paused: true, pauseReason: "manual", items: [] })
})

test("removing the last item releases an automatic pause", async () => {
  const fx = fixture()
  fx.busy.add("s1")
  const status = await fx.controller.enqueue("s1", "later", [])
  await fx.controller.onExecutionFailed("s1")
  await fx.controller.remove("s1", [status.items[0]!.id])
  expect(fx.controller.status("s1")).toMatchObject({ paused: false, items: [] })
})

test("hydrates a previous process as paused and resumes delivery", async () => {
  const fx = fixture()
  fx.controller.hydrate("s1", {
    version: 1,
    boot: "boot-old",
    paused: false,
    items: [{ id: "msg_old", text: "old", createdAt: START }],
    updatedAt: START,
  })
  expect(fx.controller.status("s1")).toMatchObject({ paused: true, pauseReason: "restart" })
  await fx.controller.resume("s1")
  expect(fx.delivered.map((item) => item.text)).toEqual(["old"])
})

test("does not pause an empty hydrated session from a previous process", async () => {
  const fx = fixture()
  fx.controller.hydrate("s1", {
    version: 1,
    boot: "boot-old",
    paused: false,
    items: [],
    updatedAt: START,
  })
  expect(fx.controller.status("s1")).toMatchObject({ paused: false, items: [] })
  await fx.controller.enqueue("s1", "fresh", [])
  expect(fx.delivered.map((item) => item.text)).toEqual(["fresh"])
})

test("restart pause is scoped to the session that had messages waiting", async () => {
  const fx = fixture()
  fx.controller.hydrate("s1", {
    version: 1,
    boot: "boot-old",
    paused: false,
    items: [{ id: "msg_old", text: "old", createdAt: START }],
    updatedAt: START,
  })
  fx.controller.hydrate("s2", {
    version: 1,
    boot: "boot-old",
    paused: false,
    items: [],
    updatedAt: START,
  })
  expect(fx.controller.status("s1")).toMatchObject({ paused: true, pauseReason: "restart" })
  expect(fx.controller.status("s2")).toMatchObject({ paused: false, items: [] })
  await fx.controller.enqueue("s2", "fresh", [])
  expect(fx.delivered.map((item) => item.text)).toEqual(["fresh"])
  expect(fx.controller.status("s1").items.map((item) => item.text)).toEqual(["old"])
})

test("clears a stale automatic pause on an empty hydrated session from the same process", async () => {
  const fx = fixture()
  fx.controller.hydrate("s1", {
    version: 1,
    boot: "boot-a",
    paused: true,
    pauseReason: "restart",
    items: [],
    updatedAt: START,
  })
  expect(fx.controller.status("s1").paused).toBe(false)
  await fx.controller.enqueue("s1", "fresh", [])
  expect(fx.delivered.map((item) => item.text)).toEqual(["fresh"])
})

test("clears every automatic pause on an empty hydrated queue but keeps a manual pause", async () => {
  const fx = fixture()
  for (const reason of ["restart", "interrupted", "failed", "delivery"] as const) {
    fx.controller.hydrate(reason, {
      version: 1,
      boot: "boot-old",
      paused: true,
      pauseReason: reason,
      items: [],
      updatedAt: START,
    })
    expect(fx.controller.status(reason)).toMatchObject({ paused: false, items: [] })
  }
  fx.controller.hydrate("manual", {
    version: 1,
    boot: "boot-old",
    paused: true,
    pauseReason: "manual",
    items: [],
    updatedAt: START,
  })
  expect(fx.controller.status("manual")).toMatchObject({ paused: true, pauseReason: "manual", items: [] })
})

test("a new message does not join an empty automatic pause", async () => {
  const fx = fixture()
  await fx.controller.pause("s1", "restart")
  expect(fx.controller.status("s1")).toMatchObject({ paused: true, items: [] })
  await fx.controller.enqueue("s1", "fresh", [])
  expect(fx.controller.status("s1")).toMatchObject({ paused: false, items: [] })
  expect(fx.delivered.map((item) => item.text)).toEqual(["fresh"])
})

test("a new message joins an explicit empty manual pause", async () => {
  const fx = fixture()
  await fx.controller.pause("s1", "manual")
  await fx.controller.enqueue("s1", "later", [])
  expect(fx.controller.status("s1")).toMatchObject({
    paused: true,
    pauseReason: "manual",
    items: [{ text: "later" }],
  })
  expect(fx.delivered).toEqual([])
})

test("syncJobs clears and persists an empty automatic pause", async () => {
  const fx = fixture()
  await fx.controller.pause("s1", "restart")
  await fx.controller.syncJobs("s1", [])
  expect(fx.controller.status("s1")).toMatchObject({ paused: false, items: [] })
  expect(fx.saved.at(-1)).toMatchObject({ paused: false, items: [] })
})

test("a shutdown interrupt pauses a waiting queue but never creates one on an empty queue", async () => {
  const fx = fixture()
  await fx.controller.onExecutionInterrupted("s1", "shutdown")
  expect(fx.controller.status("s1").paused).toBe(false)

  fx.busy.add("s1")
  await fx.controller.enqueue("s1", "later", [])
  await fx.controller.onExecutionInterrupted("s1", "shutdown")
  expect(fx.controller.status("s1")).toMatchObject({
    paused: true,
    pauseReason: "restart",
    items: [{ text: "later" }],
  })
})

test("an interrupt racing a removal never leaves an empty pause", async () => {
  const fx = fixture()
  fx.busy.add("s1")
  const status = await fx.controller.enqueue("s1", "later", [])
  // Queue the removal first, then interrupt before its lock run executes. The interrupt must
  // re-check inside the same lock instead of pausing the queue the removal just emptied.
  const removing = fx.controller.remove("s1", [status.items[0]!.id])
  const interrupting = fx.controller.onExecutionFailed("s1")
  await Promise.all([removing, interrupting])
  expect(fx.controller.status("s1")).toMatchObject({ paused: false, items: [] })
})

test("an admitted delivery that errors does not leave an empty automatic pause", async () => {
  const fx = fixture({ failDeliveries: 1, admitFailures: 1 })
  fx.busy.add("s1")
  const status = await fx.controller.enqueue("s1", "later", [])
  await fx.controller.pause("s1", "restart")
  await fx.controller.deliverNow("s1", status.items[0]!.id)
  expect(fx.controller.status("s1")).toMatchObject({ paused: false, items: [] })
  await fx.controller.enqueue("s1", "fresh", [])
  expect(fx.delivered).toEqual([])
  // The prompt the failed call had already admitted is promoted, releasing the barrier.
  fx.controller.onInboxDelivered("s1", status.items[0]!.id)
  fx.busy.delete("s1")
  await fx.controller.onIdle("s1", [])
  expect(fx.delivered.map((item) => item.text)).toEqual(["fresh"])
})

test("preserves an explicit pause on an empty hydrated session", async () => {
  const fx = fixture()
  fx.controller.hydrate("s1", {
    version: 1,
    boot: "boot-old",
    paused: true,
    pauseReason: "manual",
    items: [],
    updatedAt: START,
  })
  expect(fx.controller.status("s1")).toMatchObject({ paused: true, pauseReason: "manual", items: [] })
})

test("pauses after three delivery failures", async () => {
  const fx = fixture({ failDeliveries: 3 })
  await fx.controller.enqueue("s1", "later", [])
  expect(fx.delivered).toEqual([])
  await fx.advance(RECHECK)
  await fx.advance(RECHECK)
  expect(fx.controller.status("s1")).toMatchObject({ paused: true, pauseReason: "delivery" })
  expect(fx.errors).toHaveLength(3)
})

test("ignores background kinds outside waitKinds", async () => {
  const fx = fixture({ waitKinds: ["subagent"] })
  fx.busy.add("s1")
  const job = fx.job({ id: "shell-1", kind: "shell", sessionID: "s1", shellID: "sh1", command: "bun dev" })
  fx.controller.onJob(job)
  await fx.controller.enqueue("s1", "later", [job])
  fx.busy.delete("s1")
  await fx.controller.onIdle("s1", [ownShell("s1")])
  expect(fx.delivered.map((item) => item.text)).toEqual(["later"])
})

test("finds a subagent background job owned by a grandchild", async () => {
  const fx = fixture()
  fx.parents.set("child", "s1")
  fx.parents.set("grandchild", "child")
  const child = fx.job({ id: "sub", kind: "subagent", sessionID: "child", childSessionID: "grandchild" })
  fx.controller.onJob(child)
  await fx.controller.enqueue("s1", "later", [child])
  await fx.advance(RECHECK)
  expect(fx.delivered).toEqual([])
  fx.controller.onJob({ ...child, status: "completed" })
  await fx.advance(RECHECK)
  expect(fx.delivered.map((item) => item.text)).toEqual(["later"])
})

test("deletes a session queue", async () => {
  const fx = fixture()
  fx.busy.add("s1")
  await fx.controller.enqueue("s1", "later", [])
  await fx.controller.onSessionDeleted("s1")
  expect(fx.controller.status("s1").items).toEqual([])
})

test("delivers an unobserved idle session after one recheck", async () => {
  const fx = fixture()
  await fx.controller.enqueue("s1", "later")
  expect(fx.delivered).toEqual([])
  await fx.advance(RECHECK)
  expect(fx.delivered.map((item) => item.text)).toEqual(["later"])
})

test("syncJobs releases a queue when the server reports no running jobs", async () => {
  const fx = fixture()
  const job = fx.job({ id: "shell-sync", kind: "shell", sessionID: "s1", shellID: "sh-sync", command: "bun test" })
  await fx.controller.enqueue("s1", "later", [job])
  expect(fx.delivered).toEqual([])
  await fx.controller.syncJobs("s1", [])
  expect(fx.delivered.map((item) => item.text)).toEqual(["later"])
})

test("a recheck releases own background work when the notice is missed", async () => {
  const fx = fixture()
  const job = fx.job({ id: "shell-own", kind: "shell", sessionID: "s1", shellID: "sh1", command: "bun test" })
  await fx.controller.enqueue("s1", "later", [job])
  await fx.controller.onIdle("s1", [ownShell("s1")])
  await fx.advance(RECHECK)
  expect(fx.delivered).toEqual([])
  fx.controller.onJob({ ...job, status: "completed" })
  await fx.advance(RECHECK)
  expect(fx.delivered.map((item) => item.text)).toEqual(["later"])
})

test("queues a slash command with its arguments so delivery can expand the template", async () => {
  const fx = fixture()
  fx.busy.add("s1")
  const status = await fx.controller.enqueue("s1", "/answer-directly sky is blue because of scattering", [])
  expect(status.items[0]?.command).toEqual({ name: "answer-directly", args: "sky is blue because of scattering" })
})

test("does not treat this plugin's own slash commands as queued commands", async () => {
  const fx = fixture({ ownCommands: ["delayed-queue", "delay", "dq"] })
  fx.busy.add("s1")
  const status = await fx.controller.enqueue("s1", "/delay later", [])
  expect(status.items[0]?.command).toBeUndefined()
})

test("keeps composer attachments on the queued item", async () => {
  const fx = fixture()
  fx.busy.add("s1")
  const status = await fx.controller.enqueue("s1", "look at this", [], {
    files: [{ uri: "file:///workspace/a.ts", name: "a.ts" }],
    agents: [{ name: "reviewer" }],
    skills: [{ id: "skill-1" }],
  })
  expect(status.items[0]).toMatchObject({
    files: [{ uri: "file:///workspace/a.ts", name: "a.ts" }],
    agents: [{ name: "reviewer" }],
    skills: [{ id: "skill-1" }],
  })
})

test("forwards attachments to the delivery callback", async () => {
  const fx = fixture()
  await fx.controller.enqueue("s1", "look at this", [], {
    files: [{ uri: "file:///workspace/a.ts" }],
    agents: [{ name: "reviewer" }],
  })
  expect(fx.delivered[0]?.item.files).toEqual([{ uri: "file:///workspace/a.ts" }])
  expect(fx.delivered[0]?.item.agents).toEqual([{ name: "reviewer" }])
})

test("does not re-parse text already expanded by the official path", async () => {
  const fx = fixture()
  fx.busy.add("s1")
  const status = await fx.controller.enqueue("s1", "expanded prompt", [], undefined, true)
  expect(status.items[0]?.command).toBeUndefined()
})

test("parses nested command names", async () => {
  const fx = fixture()
  fx.busy.add("s1")
  const status = await fx.controller.enqueue("s1", "/team/review some code", [])
  expect(status.items[0]?.command).toEqual({ name: "team/review", args: "some code" })
})

test("steering the last message releases an automatic pause", async () => {
  const fx = fixture()
  fx.busy.add("s1")
  const status = await fx.controller.enqueue("s1", "later", [])
  await fx.controller.onExecutionFailed("s1")
  expect(fx.controller.status("s1").paused).toBe(true)
  await fx.controller.deliverNow("s1", status.items[0]!.id)
  const after = fx.controller.status("s1")
  expect(after.paused).toBe(false)
  expect(after.items).toEqual([])
  expect(fx.delivered.map((item) => item.text)).toEqual(["later"])
})

test("an unrelated prompt admitted during delivery does not hide a real failure", async () => {
  const fx = fixture({ failDeliveries: 1 })
  fx.busy.add("s1")
  await fx.controller.enqueue("s1", "later", [])
  fx.controller.onPromptAdmitted("s1", "msg_other_prompt")
  fx.busy.delete("s1")
  await fx.advance(RECHECK)
  await fx.advance(RECHECK)
  // The failure is real, so the item is retried and eventually delivered.
  expect(fx.delivered.map((item) => item.text)).toEqual(["later"])
})

test("an admitted prompt is not re-queued when delivery reports a failure", async () => {
  const fx = fixture({ failDeliveries: 1 })
  fx.busy.add("s1")
  const status = await fx.controller.enqueue("s1", "later", [])
  const id = status.items[0]!.id
  fx.controller.onPromptAdmitted("s1", id)
  fx.busy.delete("s1")
  await fx.advance(RECHECK)
  expect(fx.delivered).toEqual([])
  expect(fx.controller.status("s1").items).toEqual([])
  expect(fx.controller.status("s1").lastError).toBeUndefined()
  expect(fx.errors).toHaveLength(1)
})

test("a failed command delivery stays queued and paused without auto-retry", async () => {
  const fx = fixture({ failDeliveries: 3 })
  fx.busy.add("s1")
  await fx.controller.enqueue("s1", "/answer-directly sky", [])
  fx.busy.delete("s1")
  await fx.advance(RECHECK)
  const status = fx.controller.status("s1")
  expect(status).toMatchObject({ paused: true, pauseReason: "delivery" })
  expect(status.items.map((item) => item.text)).toEqual(["/answer-directly sky"])
  // No auto-retry: the item is still there for a deliberate steer or delete.
  await fx.advance(RECHECK)
  expect(fx.delivered).toEqual([])
  expect(fx.controller.status("s1").items).toHaveLength(1)
})
