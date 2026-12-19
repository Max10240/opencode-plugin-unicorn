import type { WaitKind } from "./options.js"

export type BackgroundWork = {
  readonly kind: string
  readonly sessionID: string
  readonly jobID?: string
  readonly shellID?: string
  readonly childSessionID?: string
}

export type BackgroundJob = {
  readonly id: string
  readonly sessionID: string
  readonly kind: string
  readonly status: string
  readonly childSessionID?: string
}

export type CmuxNotifyTimers = {
  setTimeout(run: () => void, delay: number): unknown
  clearTimeout(timer: unknown): void
}

export type CmuxNotifyInboxItem = {
  readonly type?: string
  readonly delivery?: string
}

export type CmuxNotifyControllerOptions = {
  readonly recheckMs: number
  readonly waitForBackground: boolean
  readonly waitKinds: readonly WaitKind[]
  readonly waitDescendants: boolean
  readonly notifyOnSuccess: boolean
  readonly notifyOnFailure: boolean
  readonly notifyOnInterrupt: boolean
  readonly notifyOnQuestion: boolean
  readonly interruptReasons: readonly string[]
  readonly now: () => number
  readonly timers?: CmuxNotifyTimers
  readonly isBusy: (sessionID: string) => Promise<boolean>
  readonly parentOf: (sessionID: string) => Promise<string | null>
  readonly shouldNotify: (sessionID: string) => Promise<boolean>
  readonly notifySuccess: (sessionID: string) => Promise<void>
  readonly notifyFailure: (sessionID: string, error: { readonly type?: string; readonly message?: string } | undefined) => Promise<void>
  readonly notifyInterrupt: (sessionID: string, reason: string) => Promise<void>
  readonly notifyQuestion: (sessionID: string) => Promise<void>
  readonly onError: (error: unknown, sessionID: string) => void
}

type State = {
  readonly sessionID: string
  active: boolean
  settled: boolean
  waiting: boolean
  background?: readonly BackgroundWork[]
  timer?: unknown
  generation: number
  waitingSince?: number
}

/**
 * Tracks one user turn per session. The `experimental.idle` hook records watched background work
 * and decides whether success must wait for it to drain; success itself is reported only when
 * `session.execution.succeeded` confirms the execution ended with no pending prompt input. Failure
 * and interruption are reported from execution events, because OpenCode does not run the idle hook
 * after either. Questions are reported immediately when the form is created.
 */
export class CmuxNotifyController {
  private readonly states = new Map<string, State>()
  private readonly jobs = new Map<string, BackgroundJob>()
  private readonly pendingInbox = new Map<string, Set<string>>()
  private readonly questions = new Map<string, string>()
  private readonly parents = new Map<string, string | null>()
  private readonly locks = new Map<string, Promise<unknown>>()
  private readonly waitKinds: Set<string>
  private readonly reasons: Set<string>
  private readonly recheckMs: number
  private readonly scheduleTimer: (run: () => void, delay: number) => unknown
  private readonly cancelTimer: (timer: unknown) => void
  private disposed = false

  constructor(private readonly options: CmuxNotifyControllerOptions) {
    this.recheckMs = options.recheckMs
    this.waitKinds = new Set(options.waitKinds)
    this.reasons = new Set(options.interruptReasons)
    this.scheduleTimer = options.timers
      ? (run, delay) => options.timers!.setTimeout(run, delay)
      : (run, delay) => setTimeout(run, delay)
    this.cancelTimer = options.timers
      ? (timer) => options.timers!.clearTimeout(timer)
      : (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>)
  }

  /** A prompt admitted by the server starts (or continues) a turn. Background wakes are synthetic and do not. */
  onPrompt(sessionID: string): Promise<void> {
    if (this.disposed) return Promise.resolve()
    return this.withLock(sessionID, async () => {
      if (!(await this.allowed(sessionID))) return
      const state = this.state(sessionID)
      if (!state.active || state.settled) {
        state.generation += 1
        state.active = true
        state.settled = false
        state.background = undefined
      }
      state.waiting = false
      state.waitingSince = undefined
      this.cancel(state)
    })
  }

  /** Seed a session that was already running when the plugin loaded. */
  seed(sessionID: string): Promise<void> {
    if (this.disposed) return Promise.resolve()
    return this.withLock(sessionID, async () => {
      if (!(await this.allowed(sessionID))) return
      const state = this.state(sessionID)
      if (state.active && !state.settled) return
      state.generation += 1
      state.active = true
      state.settled = false
      state.waiting = false
      state.background = undefined
      state.waitingSince = undefined
      this.cancel(state)
    })
  }

  /** An execution start does not create a turn: a background wake also starts one. */
  onExecutionStarted(sessionID: string): Promise<void> {
    if (this.disposed) return Promise.resolve()
    return this.withLock(sessionID, async () => {
      const state = this.states.get(sessionID)
      if (!state || !state.active || state.settled) return
      // A running execution has work in flight; any old success recheck would see busy.
    })
  }

  onIdle(sessionID: string, background: readonly BackgroundWork[]): Promise<void> {
    if (this.disposed) return Promise.resolve()
    return this.withLock(sessionID, async () => {
      const state = this.states.get(sessionID)
      if (!state || !state.active || state.settled) return
      state.background = background.map((work) => ({ ...work }))
      if (this.options.waitForBackground && (await this.hasRelevantBackground(sessionID, background))) {
        state.waiting = true
        state.waitingSince = this.options.now()
        this.arm(state)
        return
      }
      state.waiting = false
      state.waitingSince = undefined
      this.cancel(state)
    })
  }

  /** Success is reported only after the runner settles the whole execution, not at each idle boundary. */
  onExecutionSucceeded(sessionID: string): Promise<void> {
    if (this.disposed) return Promise.resolve()
    return this.withLock(sessionID, async () => {
      const state = this.states.get(sessionID)
      if (!state || !state.active || state.settled || state.waiting) return
      if (this.hasPendingInbox(sessionID)) return
      await this.notifySuccess(state)
    })
  }

  /** Inbox prompt input admitted by any client or plugin; cleared when delivered or cancelled. */
  onInboxEnqueued(sessionID: string, inboxID: string, item: CmuxNotifyInboxItem): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (item.type !== "user" && item.type !== "synthetic") return Promise.resolve()
    return this.withLock(sessionID, async () => {
      let pending = this.pendingInbox.get(sessionID)
      if (pending === undefined) {
        pending = new Set()
        this.pendingInbox.set(sessionID, pending)
      }
      pending.add(inboxID)
    })
  }

  onInboxRemoved(sessionID: string, inboxID: string): Promise<void> {
    if (this.disposed) return Promise.resolve()
    return this.withLock(sessionID, async () => {
      const pending = this.pendingInbox.get(sessionID)
      if (pending === undefined) return
      pending.delete(inboxID)
      if (pending.size === 0) this.pendingInbox.delete(sessionID)
    })
  }

  onExecutionFailed(
    sessionID: string,
    error: { readonly type?: string; readonly message?: string } | undefined,
  ): Promise<void> {
    if (this.disposed) return Promise.resolve()
    return this.withLock(sessionID, async () => {
      const state = this.states.get(sessionID)
      if (!state || !state.active || state.settled) return
      this.settle(state)
      if (!this.options.notifyOnFailure) return
      try {
        await this.options.notifyFailure(sessionID, error)
      } catch (cause) {
        this.options.onError(cause, sessionID)
      }
    })
  }

  onExecutionInterrupted(sessionID: string, reason: string): Promise<void> {
    if (this.disposed) return Promise.resolve()
    return this.withLock(sessionID, async () => {
      const state = this.states.get(sessionID)
      if (!state || !state.active || state.settled) return
      this.settle(state)
      if (!this.options.notifyOnInterrupt || !this.reasons.has(reason)) return
      try {
        await this.options.notifyInterrupt(sessionID, reason)
      } catch (cause) {
        this.options.onError(cause, sessionID)
      }
    })
  }

  /** Notify once per question form; answering or dismissing it later does not withdraw or repeat the notification. */
  onQuestion(sessionID: string, formID: string): Promise<void> {
    if (this.disposed || !this.options.notifyOnQuestion) return Promise.resolve()
    return this.withLock(sessionID, async () => {
      if (!(await this.allowed(sessionID))) return
      if (this.questions.has(formID)) return
      this.questions.set(formID, sessionID)
      try {
        await this.options.notifyQuestion(sessionID)
      } catch (error) {
        this.options.onError(error, sessionID)
      }
    })
  }

  onQuestionSettled(sessionID: string, formID: string): Promise<void> {
    if (this.disposed) return Promise.resolve()
    return this.withLock(sessionID, async () => {
      if (this.questions.get(formID) === sessionID) this.questions.delete(formID)
    })
  }

  onJob(job: BackgroundJob): Promise<void> {
    if (this.disposed) return Promise.resolve()
    return this.withLock(`job:${job.id}`, async () => {
      if (job.status === "running") this.jobs.set(job.id, { ...job })
      else this.jobs.delete(job.id)
      for (const state of this.states.values()) {
        if (!state.active || state.settled || !state.waiting) continue
        if (!(await this.jobRelevant(job, state.sessionID))) continue
        this.arm(state)
      }
    })
  }

  onSessionDeleted(sessionID: string): Promise<void> {
    return this.withLock(sessionID, async () => {
      this.clear(sessionID)
    })
  }

  onSessionMoved(sessionID: string): Promise<void> {
    return this.withLock(sessionID, async () => {
      this.clear(sessionID)
    })
  }

  hasState(sessionID: string): boolean {
    return this.states.has(sessionID)
  }

  dispose(): void {
    this.disposed = true
    for (const state of this.states.values()) this.cancel(state)
    this.states.clear()
    this.jobs.clear()
    this.pendingInbox.clear()
    this.questions.clear()
    this.parents.clear()
  }

  private async allowed(sessionID: string): Promise<boolean> {
    try {
      return await this.options.shouldNotify(sessionID)
    } catch (error) {
      this.options.onError(error, sessionID)
      return false
    }
  }

  private state(sessionID: string): State {
    const existing = this.states.get(sessionID)
    if (existing) return existing
    const created: State = {
      sessionID,
      active: false,
      settled: false,
      waiting: false,
      generation: 0,
    }
    this.states.set(sessionID, created)
    return created
  }

  private async notifySuccess(state: State): Promise<void> {
    if (this.disposed || state.settled) return
    this.settle(state)
    if (!this.options.notifyOnSuccess) return
    try {
      await this.options.notifySuccess(state.sessionID)
    } catch (error) {
      this.options.onError(error, state.sessionID)
    }
  }

  private settle(state: State): void {
    state.settled = true
    state.waiting = false
    state.waitingSince = undefined
    this.cancel(state)
  }

  private cancel(state: State): void {
    if (state.timer === undefined) return
    this.cancelTimer(state.timer)
    state.timer = undefined
  }

  private arm(state: State): void {
    if (this.disposed) return
    this.cancel(state)
    const generation = state.generation
    state.timer = this.scheduleTimer(() => {
      state.timer = undefined
      if (this.disposed || state.generation !== generation) return
      void this.recheck(state.sessionID).catch((error) => this.options.onError(error, state.sessionID))
    }, this.recheckMs)
    ;(state.timer as { unref?: () => void } | undefined)?.unref?.()
  }

  private async recheck(sessionID: string): Promise<void> {
    await this.withLock(sessionID, async () => {
      const state = this.states.get(sessionID)
      if (!state || !state.active || state.settled || !state.waiting) return
      if (await this.options.isBusy(sessionID)) {
        this.arm(state)
        return
      }
      if (await this.hasRelevantRunningJobs(sessionID)) {
        this.arm(state)
        return
      }
      if (this.hasPendingInbox(sessionID)) {
        this.arm(state)
        return
      }
      await this.notifySuccess(state)
    })
  }

  private hasPendingInbox(sessionID: string): boolean {
    const pending = this.pendingInbox.get(sessionID)
    return pending !== undefined && pending.size > 0
  }

  private async hasRelevantBackground(sessionID: string, background: readonly BackgroundWork[]): Promise<boolean> {
    for (const work of background) {
      if (!this.waitKinds.has(work.kind)) continue
      if (await this.relevant(work.sessionID, sessionID, work.childSessionID)) return true
    }
    return false
  }

  private async hasRelevantRunningJobs(sessionID: string): Promise<boolean> {
    for (const job of this.jobs.values()) {
      if (job.status !== "running" || !this.waitKinds.has(job.kind)) continue
      if (await this.relevant(job.sessionID, sessionID, job.childSessionID)) return true
    }
    return false
  }

  private async jobRelevant(job: BackgroundJob, sessionID: string): Promise<boolean> {
    if (!this.waitKinds.has(job.kind)) return false
    return this.relevant(job.sessionID, sessionID, job.childSessionID)
  }

  private async relevant(owner: string, ancestor: string, childSessionID?: string): Promise<boolean> {
    if (owner === ancestor) return true
    if (!this.options.waitDescendants) return false
    if (await this.isDescendant(owner, ancestor)) return true
    if (childSessionID !== undefined && childSessionID !== owner) return this.isDescendant(childSessionID, ancestor)
    return false
  }

  private async isDescendant(owner: string, ancestor: string): Promise<boolean> {
    if (owner === ancestor) return false
    const seen = new Set<string>()
    let current: string | null | undefined = owner
    for (let depth = 0; depth < 32; depth++) {
      if (current === null || current === undefined) return false
      if (seen.has(current)) return false
      seen.add(current)
      const known = this.parents.get(current)
      let parent: string | null
      if (known !== undefined) {
        parent = known
      } else {
        try {
          parent = await this.options.parentOf(current)
        } catch {
          return false
        }
        this.parents.set(current, parent)
      }
      if (parent === ancestor) return true
      current = parent
    }
    return false
  }

  private clear(sessionID: string): void {
    const state = this.states.get(sessionID)
    if (state) this.cancel(state)
    this.states.delete(sessionID)
    for (const [id, job] of this.jobs) {
      if (job.sessionID === sessionID || job.childSessionID === sessionID) this.jobs.delete(id)
    }
    this.pendingInbox.delete(sessionID)
    for (const [formID, owner] of this.questions) {
      if (owner === sessionID) this.questions.delete(formID)
    }
    this.parents.delete(sessionID)
  }

  private withLock<T>(sessionID: string, run: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(sessionID) ?? Promise.resolve()
    const next = previous.then(run, run)
    const stored = next.then(
      () => undefined,
      () => undefined,
    )
    this.locks.set(sessionID, stored)
    return next.finally(() => {
      if (this.locks.get(sessionID) === stored) this.locks.delete(sessionID)
    })
  }
}
