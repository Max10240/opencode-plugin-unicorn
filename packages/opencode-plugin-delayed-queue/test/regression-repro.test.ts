import { expect, test } from "bun:test"
import {
  DelayedQueueController,
  type DelayedQueueJob,
  type DelayedQueueStatus,
  type PersistedDelayedQueue,
} from "../src/controller.js"
import { WAIT_KINDS } from "../src/options.js"

const RECHECK = 1_000

type ReproFixtureOptions = {
  /** Simulate a call accepted by the server but reported as failed to the client. */
  readonly throwAfterAccepted?: boolean
  /** Simulate the server inbox: the first prompt admitted with an id wins. */
  readonly dedupeByID?: boolean
  /** Simulate an instance loaded in a different folder. */
  readonly owns?: (sessionID: string) => Promise<boolean>
}

function reproFixture(options: ReproFixtureOptions = {}) {
  let now = 0
  let timer = 0
  const timers = new Map<number, { at: number; run: () => void }>()
  const busy = new Set<string>()
  const delivered: Array<{ sessionID: string; text: string; id: string }> = []
  const admitted = new Set<string>()
  const statuses: DelayedQueueStatus[] = []
  const saved: PersistedDelayedQueue[] = []
  const errors: unknown[] = []
  let accepted = false

  const controller = new DelayedQueueController({
    boot: "boot-repro",
    recheckMs: RECHECK,
    waitKinds: WAIT_KINDS,
    waitDescendants: true,
    pauseOnInterrupt: true,
    pauseOnFailure: true,
    now: () => now,
    timers: {
      setTimeout: (run, delay) => {
        const id = ++timer
        timers.set(id, { at: now + delay, run })
        return id
      },
      clearTimeout: (handle) => {
        timers.delete(handle as number)
      },
    },
    isBusy: async (sessionID) => busy.has(sessionID),
    parentOf: async () => undefined,
    owns: options.owns,
    deliver: async (sessionID, item) => {
      if (options.dedupeByID && admitted.has(item.id)) return
      admitted.add(item.id)
      delivered.push({ sessionID, text: item.text, id: item.id })
      if (options.throwAfterAccepted && !accepted) {
        accepted = true
        throw new Error("timeout after the server accepted the prompt")
      }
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

  return { controller, advance, flush, busy, delivered, saved, statuses, errors }
}

function shellJob(id: string, sessionID: string): DelayedQueueJob {
  return { id, kind: "shell", sessionID, status: "running", shellID: "sh", command: "sleep 1" }
}

test("BUG 1: a prompt accepted by the server but reported failed is not sent twice and leaves the queue", async () => {
  const fx = reproFixture({ throwAfterAccepted: true, dedupeByID: true })
  await fx.controller.enqueue("s1", "send-once", [])
  await fx.advance(RECHECK)
  await fx.advance(RECHECK)

  expect(fx.delivered.map((item) => item.text)).toEqual(["send-once"])
  expect(fx.controller.status("s1").items).toEqual([])
})

test("BUG 2: unrelated job updates and repeated syncJobs polls do not repaint the queue", async () => {
  const fx = reproFixture()
  fx.busy.add("s1")
  await fx.controller.enqueue("s1", "waiting", [])
  const before = fx.statuses.length

  fx.controller.onJob(shellJob("unrelated", "other-session"))
  const afterJob = fx.statuses.length

  await fx.controller.syncJobs("s1", [])
  await fx.controller.syncJobs("s1", [])
  const afterSync = fx.statuses.length

  expect(afterJob).toBe(before)
  expect(afterSync).toBe(afterJob)
})

test("BUG 3: a session owned by another folder is never delivered here", async () => {
  const fx = reproFixture({ owns: async (sessionID) => sessionID === "s1" })
  fx.busy.add("s2")
  await fx.controller.enqueue("s2", "s2-message", [])
  await fx.controller.onIdle("s1", [])
  fx.busy.delete("s2")
  await fx.advance(RECHECK)

  expect(fx.delivered.map((item) => item.text)).not.toContain("s2-message")
})

test("BUG 4: two instances sharing plugin storage deliver a hydrated item only once", async () => {
  const first = reproFixture()
  const second = reproFixture({ owns: async () => false })

  const persisted: PersistedDelayedQueue = {
    version: 1,
    boot: "boot-repro",
    paused: false,
    items: [{ id: "msg_shared", text: "same-prompt", createdAt: 0 }],
    updatedAt: 0,
  }
  first.controller.hydrate("s1", persisted)
  second.controller.hydrate("s1", persisted)

  const firstJob = shellJob("job-1", "s1")
  const secondJob = shellJob("job-2", "s1")
  first.controller.onJob(firstJob)
  second.controller.onJob(secondJob)
  first.controller.onJob({ ...firstJob, status: "completed" })
  second.controller.onJob({ ...secondJob, status: "completed" })
  await first.advance(RECHECK)
  await second.advance(RECHECK)

  expect(first.delivered.length + second.delivered.length).toBe(1)
})

test("a poll between admission and promotion does not deliver the next message", async () => {
  const fx = reproFixture()
  fx.busy.add("s1")
  await fx.controller.enqueue("s1", "first", [])
  await fx.controller.enqueue("s1", "second", [])
  expect(fx.delivered).toEqual([])

  // The turn ends. The idle hook admits "first"; the server has not promoted that prompt into
  // a turn yet, so an isBusy read still reports idle.
  fx.busy.delete("s1")
  await fx.controller.onIdle("s1", [])
  expect(fx.delivered.map((item) => item.text)).toEqual(["first"])

  // The TUI dock polls syncJobs every 1000 ms and lands inside that window.
  await fx.controller.syncJobs("s1", [])
  await fx.controller.syncJobs("s1", [])
  expect(fx.delivered.map((item) => item.text)).toEqual(["first"])

  // The server promotes the admitted prompt, and the turn it started is running.
  fx.busy.add("s1")
  await fx.controller.onExecutionStarted("s1")
  fx.controller.onInboxDelivered("s1", fx.delivered[0]!.id)
  await fx.controller.syncJobs("s1", [])
  expect(fx.delivered.map((item) => item.text)).toEqual(["first"])

  // Only the next idle boundary may take "second".
  fx.busy.delete("s1")
  await fx.controller.onIdle("s1", [])
  expect(fx.delivered.map((item) => item.text)).toEqual(["first", "second"])
})

test("a missed promotion event cannot stall the queue forever", async () => {
  const fx = reproFixture()
  fx.busy.add("s1")
  await fx.controller.enqueue("s1", "first", [])
  await fx.controller.enqueue("s1", "second", [])
  fx.busy.delete("s1")
  await fx.controller.onIdle("s1", [])
  expect(fx.delivered.map((item) => item.text)).toEqual(["first"])

  // No session.inbox.delivered arrives. A poll after the promotion timeout must resume delivery.
  await fx.advance(10_000)
  await fx.controller.syncJobs("s1", [])
  expect(fx.delivered.map((item) => item.text)).toEqual(["first", "second"])
})

test("two messages queued back to back on an idle session are not admitted in one window", async () => {
  const fx = reproFixture()
  // An idle session delivers the first enqueue at once; the second must wait for its turn.
  await fx.controller.enqueue("s1", "first", [])
  await fx.controller.enqueue("s1", "second", [])

  expect(fx.delivered.map((item) => item.text)).toEqual(["first"])
  expect(fx.controller.status("s1").items.map((item) => item.text)).toEqual(["second"])

  fx.busy.add("s1")
  await fx.controller.onExecutionStarted("s1")
  fx.controller.onInboxDelivered("s1", fx.delivered[0]!.id)
  fx.busy.delete("s1")
  await fx.controller.onIdle("s1", [])
  expect(fx.delivered.map((item) => item.text)).toEqual(["first", "second"])
})

test("moving a message changes its delivery order without delivering it", async () => {
  const fx = reproFixture()
  fx.busy.add("s1")
  await fx.controller.enqueue("s1", "a", [])
  await fx.controller.enqueue("s1", "b", [])
  await fx.controller.enqueue("s1", "c", [])
  const [a, b, c] = fx.controller.status("s1").items
  expect([a!.text, b!.text, c!.text]).toEqual(["a", "b", "c"])

  await fx.controller.move("s1", b!.id, "up")
  expect(fx.controller.status("s1").items.map((item) => item.text)).toEqual(["b", "a", "c"])
  // The top boundary is a no-op rather than a wrap.
  await fx.controller.move("s1", b!.id, "up")
  expect(fx.controller.status("s1").items.map((item) => item.text)).toEqual(["b", "a", "c"])
  await fx.controller.move("s1", b!.id, "down")
  expect(fx.controller.status("s1").items.map((item) => item.text)).toEqual(["a", "b", "c"])
  // The bottom boundary is a no-op too.
  await fx.controller.move("s1", c!.id, "down")
  expect(fx.controller.status("s1").items.map((item) => item.text)).toEqual(["a", "b", "c"])
  // An unknown id changes nothing.
  await fx.controller.move("s1", "msg_missing", "up")
  expect(fx.controller.status("s1").items.map((item) => item.text)).toEqual(["a", "b", "c"])
  // Reordering never delivers, even on an idle session.
  expect(fx.delivered).toEqual([])
  expect(fx.controller.status("s1").items).toHaveLength(3)
})

test("a reordered queue keeps its order after hydration", async () => {
  const fx = reproFixture()
  fx.busy.add("s1")
  await fx.controller.enqueue("s1", "a", [])
  await fx.controller.enqueue("s1", "b", [])
  const [a, b] = fx.controller.status("s1").items
  await fx.controller.move("s1", b!.id, "up")
  const saved = fx.saved.at(-1)!
  expect(saved.items.map((item) => item.text)).toEqual(["b", "a"])

  const restored = reproFixture()
  restored.controller.hydrate("s1", saved)
  expect(restored.controller.status("s1").items.map((item) => item.text)).toEqual(["b", "a"])
})
