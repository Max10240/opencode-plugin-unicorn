import { expect, test } from "bun:test"
import { CmuxNotifyController, type BackgroundJob, type BackgroundWork, type CmuxNotifyTimers } from "../src/controller.js"

class Scheduler implements CmuxNotifyTimers {
  private next = 1
  private readonly timers = new Map<number, { readonly run: () => void; readonly delay: number }>()

  setTimeout(run: () => void, delay: number): unknown {
    const id = this.next++
    this.timers.set(id, { run, delay })
    return id
  }

  clearTimeout(timer: unknown): void {
    this.timers.delete(timer as number)
  }

  get size(): number {
    return this.timers.size
  }

  async runNext(): Promise<boolean> {
    const entry = this.timers.entries().next().value as [number, { run: () => void; delay: number }] | undefined
    if (entry === undefined) return false
    this.timers.delete(entry[0])
    entry[1].run()
    await flush()
    return true
  }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function fixture(overrides: Partial<Parameters<typeof controllerFor>[0]> = {}) {
  const calls: string[] = []
  const errors: unknown[] = []
  const scheduler = new Scheduler()
  const parents = new Map<string, string | null>()
  const controller = controllerFor({
    scheduler,
    calls,
    errors,
    parents,
    ...overrides,
  })
  return { controller, scheduler, calls, errors, parents }
}

function controllerFor(input: {
  scheduler: Scheduler
  calls: string[]
  errors: unknown[]
  parents: Map<string, string | null>
  busy?: boolean
  waitKinds?: readonly ("shell" | "subagent" | "image" | "video" | "codemode")[]
  waitDescendants?: boolean
  waitForBackground?: boolean
  interruptReasons?: readonly string[]
  notifyOnFailure?: boolean
  notifyOnSuccess?: boolean
  notifyOnQuestion?: boolean
  allowed?: boolean
}) {
  return new CmuxNotifyController({
    recheckMs: 1_000,
    waitForBackground: input.waitForBackground ?? true,
    waitKinds: input.waitKinds ?? ["shell", "subagent", "image", "video", "codemode"],
    waitDescendants: input.waitDescendants ?? true,
    notifyOnSuccess: input.notifyOnSuccess ?? true,
    notifyOnFailure: input.notifyOnFailure ?? true,
    notifyOnInterrupt: true,
    notifyOnQuestion: input.notifyOnQuestion ?? true,
    interruptReasons: input.interruptReasons ?? ["user", "superseded", "inactivity"],
    now: () => 1_000,
    timers: input.scheduler,
    isBusy: async () => input.busy ?? false,
    parentOf: async (sessionID) => input.parents.get(sessionID) ?? null,
    shouldNotify: async () => input.allowed ?? true,
    notifySuccess: async (sessionID) => {
      input.calls.push(`success:${sessionID}`)
    },
    notifyFailure: async (sessionID, error) => {
      input.calls.push(`failure:${sessionID}:${error?.message ?? ""}`)
    },
    notifyInterrupt: async (sessionID, reason) => {
      input.calls.push(`interrupt:${sessionID}:${reason}`)
    },
    notifyQuestion: async (sessionID) => {
      input.calls.push(`question:${sessionID}`)
    },
    onError: (error) => input.errors.push(error),
  })
}

function shell(sessionID: string): BackgroundWork {
  return { kind: "shell", sessionID, shellID: `shell-${sessionID}` }
}

function job(overrides: Partial<BackgroundJob> = {}): BackgroundJob {
  return { id: "job-1", sessionID: "s1", kind: "shell", status: "running", ...overrides }
}

test("reports success only after the idle boundary and execution succeeded", async () => {
  const fx = fixture()
  await fx.controller.onPrompt("s1")
  await fx.controller.onIdle("s1", [])
  expect(fx.calls).toEqual([])
  expect(fx.scheduler.size).toBe(0)

  await fx.controller.onExecutionSucceeded("s1")
  expect(fx.calls).toEqual(["success:s1"])
  await fx.controller.onExecutionSucceeded("s1")
  await fx.controller.onIdle("s1", [])
  expect(fx.calls).toEqual(["success:s1"])
})

test("waits for the session's own background shell even after execution succeeds", async () => {
  const fx = fixture()
  await fx.controller.onPrompt("s1")
  await fx.controller.onIdle("s1", [shell("s1")])
  expect(fx.calls).toEqual([])
  expect(fx.scheduler.size).toBe(1)

  await fx.controller.onExecutionSucceeded("s1")
  expect(fx.calls).toEqual([])

  await fx.controller.onJob(job())
  expect(await fx.scheduler.runNext()).toBe(true)
  expect(fx.calls).toEqual([])
  expect(fx.scheduler.size).toBe(1)

  await fx.controller.onJob(job({ status: "completed" }))
  expect(await fx.scheduler.runNext()).toBe(true)
  expect(fx.calls).toEqual(["success:s1"])
  expect(fx.scheduler.size).toBe(0)
})

test("waits for descendant-owned work and rechecks when it finishes", async () => {
  const fx = fixture()
  fx.parents.set("child", "s1")
  fx.parents.set("s1", null)
  await fx.controller.onPrompt("s1")
  await fx.controller.onIdle("s1", [shell("child")])
  expect(fx.calls).toEqual([])
  await fx.controller.onExecutionSucceeded("s1")
  expect(fx.calls).toEqual([])

  await fx.controller.onJob(job({ id: "child-job", sessionID: "child" }))
  await fx.scheduler.runNext()
  expect(fx.calls).toEqual([])

  await fx.controller.onJob(job({ id: "child-job", sessionID: "child", status: "completed" }))
  await fx.scheduler.runNext()
  expect(fx.calls).toEqual(["success:s1"])
})

test("a disallowed session never creates a turn", async () => {
  const fx = fixture({ allowed: false })
  await fx.controller.onPrompt("child")
  await fx.controller.onIdle("child", [])
  await fx.controller.onExecutionSucceeded("child")
  expect(fx.calls).toEqual([])
  expect(fx.controller.hasState("child")).toBe(false)
})

test("reports failure immediately and never reports success for that turn", async () => {
  const fx = fixture()
  await fx.controller.onPrompt("s1")
  await fx.controller.onExecutionFailed("s1", { message: "provider exploded" })
  expect(fx.calls).toEqual(["failure:s1:provider exploded"])
  await fx.controller.onIdle("s1", [])
  await fx.controller.onExecutionSucceeded("s1")
  expect(fx.calls).toEqual(["failure:s1:provider exploded"])
})

test("reports only selected interrupt reasons", async () => {
  const fx = fixture({ interruptReasons: ["user"] })
  await fx.controller.onPrompt("s1")
  await fx.controller.onExecutionInterrupted("s1", "shutdown")
  await fx.controller.onIdle("s1", [])
  await fx.controller.onExecutionSucceeded("s1")
  expect(fx.calls).toEqual([])

  await fx.controller.onPrompt("s2")
  await fx.controller.onExecutionInterrupted("s2", "user")
  expect(fx.calls).toEqual(["interrupt:s2:user"])
})

test("does not notify twice for repeated idle or succeeded boundaries", async () => {
  const fx = fixture()
  await fx.controller.onPrompt("s1")
  await fx.controller.onIdle("s1", [])
  await fx.controller.onIdle("s1", [])
  await fx.controller.onExecutionSucceeded("s1")
  await fx.controller.onExecutionSucceeded("s1")
  expect(fx.calls).toEqual(["success:s1"])
})

test("ignores background kinds that are not watched", async () => {
  const fx = fixture({ waitKinds: ["shell"] })
  await fx.controller.onPrompt("s1")
  await fx.controller.onIdle("s1", [{ kind: "subagent", sessionID: "s1", childSessionID: "child" }])
  expect(fx.calls).toEqual([])
  await fx.controller.onExecutionSucceeded("s1")
  expect(fx.calls).toEqual(["success:s1"])
})

test("respects waitForBackground false", async () => {
  const fx = fixture({ waitForBackground: false })
  await fx.controller.onPrompt("s1")
  await fx.controller.onIdle("s1", [shell("s1")])
  expect(fx.calls).toEqual([])
  expect(fx.scheduler.size).toBe(0)
  await fx.controller.onExecutionSucceeded("s1")
  expect(fx.calls).toEqual(["success:s1"])
})

test("a new prompt resets a settled turn", async () => {
  const fx = fixture()
  await fx.controller.onPrompt("s1")
  await fx.controller.onIdle("s1", [])
  await fx.controller.onExecutionSucceeded("s1")
  await fx.controller.onPrompt("s1")
  await fx.controller.onIdle("s1", [])
  await fx.controller.onExecutionSucceeded("s1")
  expect(fx.calls).toEqual(["success:s1", "success:s1"])
})

test("a busy session keeps a pending background success waiting", async () => {
  let busy = true
  const calls: string[] = []
  const scheduler = new Scheduler()
  const controller = new CmuxNotifyController({
    recheckMs: 1_000,
    waitForBackground: true,
    waitKinds: ["shell"],
    waitDescendants: true,
    notifyOnSuccess: true,
    notifyOnFailure: true,
    notifyOnInterrupt: true,
    notifyOnQuestion: true,
    interruptReasons: ["user"],
    now: () => 1_000,
    timers: scheduler,
    isBusy: async () => busy,
    parentOf: async () => null,
    shouldNotify: async () => true,
    notifySuccess: async (sessionID) => {
      calls.push(sessionID)
    },
    notifyFailure: async () => {},
    notifyInterrupt: async () => {},
    notifyQuestion: async () => {},
    onError: () => {},
  })
  await controller.onPrompt("s1")
  await controller.onIdle("s1", [shell("s1")])
  await controller.onExecutionSucceeded("s1")
  await scheduler.runNext()
  expect(calls).toEqual([])
  busy = false
  await scheduler.runNext()
  expect(calls).toEqual(["s1"])
})

test("dispose clears timers and state", async () => {
  const fx = fixture()
  await fx.controller.onPrompt("s1")
  await fx.controller.onIdle("s1", [shell("s1")])
  expect(fx.scheduler.size).toBe(1)
  fx.controller.dispose()
  expect(fx.scheduler.size).toBe(0)
  expect(fx.controller.hasState("s1")).toBe(false)
})

test("seeded busy sessions notify when they later idle and succeed", async () => {
  const fx = fixture()
  await fx.controller.seed("s1")
  expect(fx.scheduler.size).toBe(0)
  await fx.controller.onIdle("s1", [])
  expect(fx.calls).toEqual([])
  await fx.controller.onExecutionSucceeded("s1")
  expect(fx.calls).toEqual(["success:s1"])
})

test("reports each question immediately and does not hold back turn completion", async () => {
  const fx = fixture()
  await fx.controller.onQuestion("s1", "form-1")
  await fx.controller.onQuestion("s1", "form-1")
  expect(fx.calls).toEqual(["question:s1"])

  await fx.controller.onPrompt("s1")
  await fx.controller.onQuestion("s1", "form-2")
  await fx.controller.onIdle("s1", [])
  await fx.controller.onExecutionSucceeded("s1")
  expect(fx.calls).toEqual(["question:s1", "question:s1", "success:s1"])
})

test("question notifications honor notifyOnQuestion, ownership, and session cleanup", async () => {
  const disabled = fixture({ notifyOnQuestion: false })
  await disabled.controller.onQuestion("s1", "form-1")
  expect(disabled.calls).toEqual([])

  const denied = fixture({ allowed: false })
  await denied.controller.onQuestion("child", "form-1")
  expect(denied.calls).toEqual([])

  const fx = fixture()
  await fx.controller.onQuestion("s1", "form-1")
  await fx.controller.onQuestionSettled("s1", "form-1")
  await fx.controller.onQuestion("s1", "form-1")
  expect(fx.calls).toEqual(["question:s1", "question:s1"])

  await fx.controller.onSessionDeleted("s1")
  await fx.controller.onQuestion("s1", "form-1")
  expect(fx.calls).toEqual(["question:s1", "question:s1", "question:s1"])
})

test("a follow-up admitted during the idle boundary waits for the final execution", async () => {
  const fx = fixture()
  await fx.controller.onPrompt("s1")
  // Delayed Queue's idle hook admits the next prompt before cmux-notify's idle hook runs.
  await fx.controller.onPrompt("s1")
  await fx.controller.onIdle("s1", [])
  expect(fx.calls).toEqual([])
  // No execution.succeeded is published for this boundary because the follow-up continues it.
  await fx.controller.onIdle("s1", [])
  expect(fx.calls).toEqual([])
  await fx.controller.onExecutionSucceeded("s1")
  expect(fx.calls).toEqual(["success:s1"])
})

test("pending official inbox prompts suppress success until delivered", async () => {
  const fx = fixture()
  await fx.controller.onPrompt("s1")
  await fx.controller.onInboxEnqueued("s1", "inbox-1", { type: "user", delivery: "queue" })
  await fx.controller.onIdle("s1", [])
  await fx.controller.onExecutionSucceeded("s1")
  expect(fx.calls).toEqual([])

  await fx.controller.onInboxRemoved("s1", "inbox-1")
  await fx.controller.onIdle("s1", [])
  await fx.controller.onExecutionSucceeded("s1")
  expect(fx.calls).toEqual(["success:s1"])
})

test("inbox cancellation clears pending input and non-prompt controls are ignored", async () => {
  const fx = fixture()
  await fx.controller.onPrompt("s1")
  await fx.controller.onInboxEnqueued("s1", "control-1", { type: "compaction", delivery: "queue" })
  await fx.controller.onInboxEnqueued("s1", "inbox-1", { type: "user", delivery: "queue" })
  await fx.controller.onInboxRemoved("s1", "inbox-1")
  await fx.controller.onIdle("s1", [])
  await fx.controller.onExecutionSucceeded("s1")
  expect(fx.calls).toEqual(["success:s1"])
})

test("background waiting survives execution success and is cancelled by a new prompt", async () => {
  const fx = fixture()
  await fx.controller.onPrompt("s1")
  await fx.controller.onIdle("s1", [shell("s1")])
  await fx.controller.onExecutionSucceeded("s1")
  expect(fx.calls).toEqual([])
  expect(fx.scheduler.size).toBe(1)

  // A new turn clears the stale background wait and waits for its own final execution.
  await fx.controller.onPrompt("s1")
  expect(fx.scheduler.size).toBe(0)
  await fx.controller.onIdle("s1", [])
  expect(fx.calls).toEqual([])
  await fx.controller.onExecutionSucceeded("s1")
  expect(fx.calls).toEqual(["success:s1"])
})

test("a background recheck waits for pending inbox input", async () => {
  const fx = fixture()
  await fx.controller.onPrompt("s1")
  await fx.controller.onIdle("s1", [shell("s1")])
  await fx.controller.onInboxEnqueued("s1", "inbox-1", { type: "user", delivery: "queue" })
  expect(await fx.scheduler.runNext()).toBe(true)
  expect(fx.calls).toEqual([])
  expect(fx.scheduler.size).toBe(1)

  await fx.controller.onInboxRemoved("s1", "inbox-1")
  expect(await fx.scheduler.runNext()).toBe(true)
  expect(fx.calls).toEqual(["success:s1"])
})

test("session deletion clears pending inbox input", async () => {
  const fx = fixture()
  await fx.controller.onPrompt("s1")
  await fx.controller.onInboxEnqueued("s1", "inbox-1", { type: "user", delivery: "queue" })
  await fx.controller.onSessionDeleted("s1")
  await fx.controller.onPrompt("s1")
  await fx.controller.onIdle("s1", [])
  await fx.controller.onExecutionSucceeded("s1")
  expect(fx.calls).toEqual(["success:s1"])
})

test("disabled success notifications still settle the turn", async () => {
  const fx = fixture({ notifyOnSuccess: false })
  await fx.controller.onPrompt("s1")
  await fx.controller.onIdle("s1", [])
  await fx.controller.onExecutionSucceeded("s1")
  await fx.controller.onIdle("s1", [])
  await fx.controller.onExecutionSucceeded("s1")
  expect(fx.calls).toEqual([])
  expect(fx.errors).toEqual([])
})
