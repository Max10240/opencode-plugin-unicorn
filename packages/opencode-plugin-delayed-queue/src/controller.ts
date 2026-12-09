import type { WaitKind } from "./options.js"

export type DelayedQueueCommand = {
  readonly name: string
  readonly args: string
}

export type DelayedQueueMention = {
  readonly start: number
  readonly end: number
  readonly text: string
}

export type DelayedQueueFile = {
  readonly uri: string
  readonly source?: { readonly type: "inline" | "uri" }
  readonly name?: string
  readonly description?: string
  readonly mention?: DelayedQueueMention
}

export type DelayedQueueAgent = {
  readonly name: string
  readonly mention?: DelayedQueueMention
}

export type DelayedQueueSkill = {
  readonly id: string
  readonly mention?: DelayedQueueMention
}

/** Composer attachments forwarded to `session.command`, matching the official submit path. */
export type DelayedQueueAttachments = {
  readonly files?: readonly DelayedQueueFile[]
  readonly agents?: readonly DelayedQueueAgent[]
  readonly skills?: readonly DelayedQueueSkill[]
}

export type DelayedQueueItem = DelayedQueueAttachments & {
  readonly id: string
  readonly text: string
  readonly createdAt: number
  /** A slash command captured raw at enqueue time; expanded by the server at delivery. */
  readonly command?: DelayedQueueCommand
}

export type PauseReason = "interrupted" | "failed" | "restart" | "manual" | "delivery"

export type DelayedQueueBackground = {
  readonly kind: string
  readonly sessionID: string
  readonly label?: string
  readonly jobID?: string
  readonly shellID?: string
  readonly command?: string
  readonly childSessionID?: string
  readonly agent?: string
  readonly description?: string
  readonly path?: string
  readonly model?: string
}

export type DelayedQueueJob = {
  readonly id: string
  readonly kind: string
  readonly sessionID: string
  readonly status: string
  readonly childSessionID?: string
  readonly shellID?: string
  readonly command?: string
  readonly description?: string
  readonly title?: string
  readonly path?: string
}

export type DelayedQueueStatus = {
  readonly sessionID: string
  readonly paused: boolean
  readonly pauseReason?: PauseReason
  readonly items: readonly DelayedQueueItem[]
  readonly waitingFor: readonly DelayedQueueBackground[]
  readonly observed: boolean
  readonly delivering: boolean
  readonly lastError?: string
  readonly updatedAt: number
}

export type PersistedDelayedQueue = {
  readonly version: 1
  readonly boot: string
  readonly paused: boolean
  readonly pauseReason?: PauseReason
  readonly items: readonly DelayedQueueItem[]
  readonly updatedAt: number
}

export type DelayedQueueTimers = {
  setTimeout(run: () => void, delay: number): unknown
  clearTimeout(timer: unknown): void
}

export type DelayedQueueControllerOptions = {
  readonly boot: string
  readonly recheckMs: number
  readonly waitKinds: readonly WaitKind[]
  readonly waitDescendants: boolean
  readonly pauseOnInterrupt: boolean
  readonly pauseOnFailure: boolean
  readonly now: () => number
  readonly timers?: DelayedQueueTimers
  readonly isBusy: (sessionID: string) => Promise<boolean>
  readonly parentOf: (sessionID: string) => Promise<string | undefined>
  /** Whether this instance owns the session. Sessions in other folders must never be delivered here. */
  readonly owns?: (sessionID: string) => Promise<boolean>
  readonly deliver: (sessionID: string, item: DelayedQueueItem) => Promise<void>
  readonly save: (sessionID: string, state: PersistedDelayedQueue) => Promise<void>
  readonly onChange: (status: DelayedQueueStatus) => void
  readonly onError: (error: unknown, sessionID: string) => void
  /** Command names owned by this plugin; never expand them back into this queue. */
  readonly ownCommands?: readonly string[]
}

type State = {
  readonly sessionID: string
  boot: string
  paused: boolean
  pauseReason?: PauseReason
  items: DelayedQueueItem[]
  updatedAt: number
  background?: readonly DelayedQueueBackground[]
  observed: boolean
  delivering: boolean
  failures: number
  lastError?: string
  resumePending: boolean
  deliveryAdmitted: boolean
  deliveringID?: string
  deliveringCommand: boolean
  /**
   * Set while an admitted prompt has not been promoted into a turn yet. `isBusy` cannot cover
   * this window: the server reports busy only when the execution starts, one scheduler tick
   * after admission, and a slow or jittery server widens that window. Any trigger that lands in
   * it would admit the next item too, and the runner promotes every steer prompt of one boundary
   * together. `id` is unknown only for a command whose expanded prompt has not been observed.
   */
  pendingDelivery?: { readonly at: number; readonly id?: string }
  lastSnapshot?: string
}

const MAX_DELIVERY_FAILURES = 3
/** A promotion observed later than this means the event was missed, not that delivery is pending. */
const PROMOTION_TIMEOUT_MS = 10_000

/**
 * Owns the delayed queue per Session. The runner's `experimental.idle` hook is the
 * authoritative boundary. The controller awaits only that hook's admission so the runner can
 * pick the message up in the same execution; it never waits for background work there. It
 * either admits the next item, or returns and lets a wake or a recheck run again.
 */
export class DelayedQueueController {
  private readonly states = new Map<string, State>()
  private readonly jobs = new Map<string, DelayedQueueJob>()
  private readonly timers = new Map<string, unknown>()
  private readonly locks = new Map<string, Promise<unknown>>()
  private readonly parents = new Map<string, string | null>()
  private readonly now: () => number
  private readonly scheduleTimer: (run: () => void, delay: number) => unknown
  private readonly cancelTimer: (timer: unknown) => void
  private readonly waitKinds: Set<WaitKind>
  private readonly ownCommands: Set<string>
  private readonly admitted = new Map<string, number>()
  private disposed = false

  constructor(private readonly options: DelayedQueueControllerOptions) {
    this.now = options.now
    this.scheduleTimer = options.timers?.setTimeout ?? ((run, delay) => setTimeout(run, delay))
    this.cancelTimer =
      options.timers?.clearTimeout ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>))
    this.waitKinds = new Set(options.waitKinds)
    this.ownCommands = new Set(options.ownCommands ?? [])
  }

  hydrate(sessionID: string, stored: PersistedDelayedQueue): void {
    if (this.disposed) return
    // A session that moved back keeps its live state; never overwrite it with an older snapshot.
    if (this.states.has(sessionID)) return
    const restarted = stored.boot !== this.options.boot
    const hasWaiting = stored.items.length > 0
    // A restart only protects sessions that actually had messages waiting: those prompts must
    // not auto-deliver into a fresh process. An empty queue has nothing to protect and must stay
    // usable, so a message queued after the restart is delivered normally. This decision is per
    // session; other sessions are unaffected by this one's stored state.
    // Automatic pauses also have nothing to protect once the queue is empty. Older versions and
    // interrupted deliveries could persist one with no items, so drop every automatic pause on an
    // empty queue regardless of boot. Only an explicit user pause intentionally survives.
    const paused = hasWaiting ? restarted || stored.paused : stored.paused && stored.pauseReason === "manual"
    const pauseReason = paused ? (restarted && hasWaiting ? "restart" : stored.pauseReason) : undefined
    this.states.set(sessionID, {
      sessionID,
      boot: this.options.boot,
      paused,
      ...(pauseReason === undefined ? {} : { pauseReason }),
      items: stored.items.map((item) => ({
        id: item.id,
        text: item.text,
        createdAt: item.createdAt,
        ...(item.command === undefined ? {} : { command: { ...item.command } }),
        ...copyAttachments(item),
      })),
      updatedAt: stored.updatedAt,
      observed: false,
      delivering: false,
      failures: 0,
      resumePending: false,
      deliveryAdmitted: false,
      deliveringCommand: false,
    })
  }

  status(sessionID: string): DelayedQueueStatus {
    const state = this.states.get(sessionID)
    if (!state) return this.emptyStatus(sessionID)
    return this.snapshot(state)
  }

  hasState(sessionID: string): boolean {
    return this.states.has(sessionID)
  }

  /** Runs the normal idle kick without changing the persisted queue. */
  async wake(sessionID: string): Promise<void> {
    await this.withLock(sessionID, async () => {
      const state = this.states.get(sessionID)
      if (state) await this.kickLocked(state)
    })
  }

  async enqueue(
    sessionID: string,
    text: string,
    jobs?: readonly DelayedQueueJob[],
    attachments?: DelayedQueueAttachments,
    expanded?: boolean,
  ): Promise<DelayedQueueStatus> {
    return this.withLock(sessionID, async () => {
      const state = this.state(sessionID)
      const value = text.trim()
      if (!value) return this.snapshot(state)
      // A message queued after an automatic pause emptied the queue must not inherit that pause:
      // the interruption or delivery failure it guarded against happened before this message.
      if (state.items.length === 0) this.releaseEmptyQueuePause(state)
      const command = expanded ? undefined : parseCommand(value, this.ownCommands)
      state.items.push({
        id: messageID(this.now()),
        text: value,
        createdAt: this.now(),
        ...(command === undefined ? {} : { command }),
        ...copyAttachments(attachments ?? {}),
      })
      state.updatedAt = this.now()
      if (jobs !== undefined) {
        state.observed = true
        await this.replaceJobs(sessionID, jobs)
      }
      await this.changed(state)
      await this.kickLocked(state)
      return this.snapshot(state)
    })
  }

  async syncJobs(sessionID: string, jobs: readonly DelayedQueueJob[]): Promise<DelayedQueueStatus> {
    return this.withLock(sessionID, async () => {
      const state = this.state(sessionID)
      const released = this.releaseEmptyQueuePause(state)
      const first = !state.observed
      state.observed = true
      state.updatedAt = this.now()
      await this.replaceJobs(sessionID, jobs)
      if (first || released) await this.changed(state)
      else this.emitIfChanged(state)
      await this.kickLocked(state)
      return this.snapshot(state)
    })
  }

  /** Moves one message by one position. The selection follows the item, not the index. */
  async move(sessionID: string, id: string, direction: "up" | "down"): Promise<DelayedQueueStatus> {
    return this.withLock(sessionID, async () => {
      const state = this.states.get(sessionID)
      if (!state) return this.emptyStatus(sessionID)
      const index = state.items.findIndex((item) => item.id === id)
      if (index < 0) return this.snapshot(state)
      const target = index + (direction === "up" ? -1 : 1)
      if (target < 0 || target >= state.items.length) return this.snapshot(state)
      const next = [...state.items]
      const [item] = next.splice(index, 1)
      next.splice(target, 0, item!)
      state.items = next
      state.updatedAt = this.now()
      await this.changed(state)
      return this.snapshot(state)
    })
  }

  async remove(sessionID: string, ids: readonly string[]): Promise<DelayedQueueStatus> {
    return this.withLock(sessionID, async () => {
      const state = this.states.get(sessionID)
      if (!state) return this.emptyStatus(sessionID)
      const drop = new Set(ids)
      state.items = state.items.filter((item) => !drop.has(item.id))
      state.updatedAt = this.now()
      if (state.items.length === 0) {
        this.cancelRecheck(sessionID)
        state.pendingDelivery = undefined
        this.releaseEmptyQueuePause(state)
      }
      await this.changed(state)
      return this.snapshot(state)
    })
  }

  async clear(sessionID: string): Promise<DelayedQueueStatus> {
    return this.withLock(sessionID, async () => {
      const state = this.states.get(sessionID)
      if (!state) return this.emptyStatus(sessionID)
      state.items = []
      state.updatedAt = this.now()
      this.cancelRecheck(sessionID)
      state.pendingDelivery = undefined
      this.releaseEmptyQueuePause(state)
      await this.changed(state)
      return this.snapshot(state)
    })
  }

  async pause(sessionID: string, reason: PauseReason): Promise<DelayedQueueStatus> {
    return this.withLock(sessionID, async () => {
      const state = this.state(sessionID)
      this.pauseState(state, reason)
      await this.changed(state)
      return this.snapshot(state)
    })
  }

  async resume(sessionID: string): Promise<DelayedQueueStatus> {
    return this.withLock(sessionID, async () => {
      const state = this.state(sessionID)
      state.paused = false
      state.pauseReason = undefined
      state.failures = 0
      state.lastError = undefined
      state.resumePending = false
      state.observed = true
      state.updatedAt = this.now()
      await this.changed(state)
      await this.kickLocked(state)
      return this.snapshot(state)
    })
  }

  async deliverNow(sessionID: string, id: string): Promise<DelayedQueueStatus> {
    return this.withLock(sessionID, async () => {
      const state = this.states.get(sessionID)
      if (!state) return this.emptyStatus(sessionID)
      const item = state.items.find((entry) => entry.id === id)
      if (!item || state.delivering) return this.snapshot(state)
      await this.deliverLocked(state, item, true, true)
      return this.snapshot(state)
    })
  }

  /**
   * The prompt hook fires server-side when a prompt is admitted, before a client error can be
   * reported. Tracking the message id lets delivery tell "accepted but reported failed" from a
   * genuine rejection, so an accepted prompt is never re-queued and sent twice.
   */
  onPromptAdmitted(sessionID: string, messageID: string): void {
    if (this.disposed) return
    this.admitted.set(messageID, this.now())
    const state = this.states.get(sessionID)
    // A command delivery gets a server-generated message id, so any admission during it is
    // ours. A plain delivery must match the stable id it passed to the server.
    if (state?.delivering && (state.deliveringCommand || messageID === state.deliveringID)) {
      state.deliveryAdmitted = true
      // A command's inbox id is only known from the prompt it expanded into. Recording it lets
      // the promotion event release the delivery barrier for that exact item.
      if (state.pendingDelivery !== undefined && state.pendingDelivery.id === undefined) {
        state.pendingDelivery = { at: state.pendingDelivery.at, id: messageID }
      }
    }
    // Bound the set; ids are only needed across a single delivery attempt.
    if (this.admitted.size > 1_000) {
      const cutoff = this.now() - 60_000
      for (const [id, at] of this.admitted) if (at < cutoff) this.admitted.delete(id)
    }
  }

  /**
   * The server promoted a prompt from its inbox into a turn. A delivery that was only admitted
   * is now the work of a running execution, so `isBusy` becomes authoritative again and the
   * next message may wait for the ordinary idle boundary.
   */
  onInboxDelivered(sessionID: string, inboxID: string): void {
    if (this.disposed) return
    const pending = this.states.get(sessionID)?.pendingDelivery
    if (pending === undefined) return
    // A command may not have reported its expanded prompt yet; any promotion then belongs to it.
    if (pending.id !== undefined && pending.id !== inboxID) return
    const state = this.states.get(sessionID)
    if (state !== undefined) state.pendingDelivery = undefined
  }

  /** Runs at the runner's idle boundary. Never awaits background work. */
  async onIdle(sessionID: string, background: readonly DelayedQueueBackground[]): Promise<void> {
    await this.withLock(sessionID, async () => {
      const state = this.state(sessionID)
      this.releaseEmptyQueuePause(state)
      state.observed = true
      state.background = background.map((work) => ({ ...work }))
      state.updatedAt = this.now()
      this.cancelRecheck(sessionID)
      this.releasePromptPause(state)
      for (const other of this.states.values()) {
        if (other.sessionID === sessionID || other.items.length === 0 || other.paused) continue
        // Only an ancestor waiting on this session's work should be rechecked. Scheduling a
        // recheck for every queued session lets an unrelated session's idle boundary deliver
        // another session's message without that session ever becoming idle.
        if (await this.isDescendant(sessionID, other.sessionID)) this.scheduleRecheck(other.sessionID)
      }
      if (state.paused || state.items.length === 0 || state.delivering) {
        await this.changed(state)
        return
      }
      if (this.deliveryBlocked(state)) {
        // The previous message is admitted but has not been promoted into a turn yet. This
        // boundary may precede that promotion, so admitting the next item here would let the
        // runner promote both together. Recheck so a missed promotion event cannot stall.
        await this.changed(state)
        this.scheduleRecheck(sessionID)
        return
      }
      const relevant = this.relevantBackground(state, background)
      if (relevant.some((work) => work.sessionID === sessionID)) {
        // The Session's own work normally wakes it. A recheck covers a missed notice, a
        // recovered notice admitted with resume:false, and a client that reconnects late.
        await this.changed(state)
        this.scheduleRecheck(sessionID)
        return
      }
      if (relevant.length > 0) {
        // Descendant-owned work wakes that descendant, not this Session. Recheck.
        await this.changed(state)
        this.scheduleRecheck(sessionID)
        return
      }
      await this.deliverLocked(state, state.items[0]!, true)
    })
  }

  /**
   * A non-plugin prompt releases an interrupt/failure pause once its execution actually starts,
   * or at the next idle boundary for a prompt steered into a running turn. Releasing on prompt
   * admission would let a recheck deliver ahead of a turn that has not started yet, merging the
   * delayed message into the user's turn.
   */
  async onPrompt(sessionID: string, own: boolean): Promise<void> {
    if (own) return
    await this.withLock(sessionID, async () => {
      const state = this.states.get(sessionID)
      if (!state || !state.paused) return
      if (state.pauseReason !== "interrupted" && state.pauseReason !== "failed") return
      state.resumePending = true
    })
  }

  async onExecutionInterrupted(sessionID: string, reason: string): Promise<void> {
    if (reason === "user" && this.options.pauseOnInterrupt) {
      await this.pauseIfWaiting(sessionID, "interrupted")
      return
    }
    // Keep waiting messages parked while the process goes down. This reason also arrives from
    // interrupts that do not restart the process, so an automatic pause left on an empty queue
    // is released by hydrate, syncJobs, onIdle, and enqueue instead of being preserved.
    if (reason === "shutdown") await this.pauseIfWaiting(sessionID, "restart")
  }

  async onExecutionFailed(sessionID: string): Promise<void> {
    if (this.options.pauseOnFailure) await this.pauseIfWaiting(sessionID, "failed")
  }

  private async pauseIfWaiting(sessionID: string, reason: PauseReason): Promise<void> {
    await this.withLock(sessionID, async () => {
      // Re-check under the lock: a delivery or removal may drain the queue between the event
      // and this pause. That race must not persist a pause with no messages left to protect.
      const state = this.states.get(sessionID)
      if (!state || state.items.length === 0) return
      this.pauseState(state, reason)
      await this.changed(state)
    })
  }

  private pauseState(state: State, reason: PauseReason): void {
    state.paused = true
    state.pauseReason = reason
    state.resumePending = false
    state.updatedAt = this.now()
    this.cancelRecheck(state.sessionID)
  }

  async onExecutionStarted(sessionID: string): Promise<void> {
    await this.withLock(sessionID, async () => {
      this.cancelRecheck(sessionID)
      const state = this.states.get(sessionID)
      if (!state?.resumePending) return
      state.resumePending = false
      if (!state.paused) return
      state.paused = false
      state.pauseReason = undefined
      state.failures = 0
      state.lastError = undefined
      state.updatedAt = this.now()
      await this.changed(state)
    })
  }

  private releasePromptPause(state: State): void {
    if (!state.resumePending) return
    state.resumePending = false
    if (!state.paused) return
    state.paused = false
    state.pauseReason = undefined
    state.failures = 0
    state.lastError = undefined
    state.updatedAt = this.now()
  }

  /** An automatic pause has nothing left to protect once the queue is empty; an explicit pause stays. */
  private releaseEmptyQueuePause(state: State): boolean {
    if (!state.paused || state.items.length > 0 || state.pauseReason === "manual") return false
    state.paused = false
    state.pauseReason = undefined
    state.resumePending = false
    state.failures = 0
    state.lastError = undefined
    state.updatedAt = this.now()
    return true
  }

  onJob(info: DelayedQueueJob): void {
    if (this.disposed) return
    if (info.status === "running") this.jobs.set(info.id, { ...info })
    else this.jobs.delete(info.id)
    for (const state of this.states.values()) {
      if (state.items.length === 0) continue
      state.observed = true
      const relevant =
        info.sessionID === state.sessionID ||
        (this.options.waitDescendants &&
          (this.knownDescendant(info.sessionID, state.sessionID) ||
            (info.childSessionID !== undefined && this.knownDescendant(info.childSessionID, state.sessionID))))
      if (relevant && !state.paused) this.scheduleRecheck(state.sessionID)
      this.emitIfChanged(state)
    }
  }

  async onSessionDeleted(sessionID: string): Promise<void> {
    await this.clearSession(sessionID)
  }

  /** Stops managing a session that moved to another folder without deleting its stored queue. */
  async detach(sessionID: string): Promise<void> {
    await this.clearSession(sessionID)
  }

  private async clearSession(sessionID: string): Promise<void> {
    await this.withLock(sessionID, async () => {
      this.cancelRecheck(sessionID)
      const existed = this.states.delete(sessionID)
      for (const [id, job] of this.jobs) {
        if (job.sessionID === sessionID || job.childSessionID === sessionID) this.jobs.delete(id)
      }
      this.parents.delete(sessionID)
      if (existed) this.options.onChange(this.emptyStatus(sessionID))
    })
  }

  private async replaceJobs(sessionID: string, jobs: readonly DelayedQueueJob[]): Promise<void> {
    for (const [id, job] of this.jobs) {
      if (job.sessionID === sessionID || job.childSessionID === sessionID) {
        this.jobs.delete(id)
        continue
      }
      if (!this.options.waitDescendants) continue
      if (
        (await this.isDescendant(job.sessionID, sessionID)) ||
        (job.childSessionID !== undefined && (await this.isDescendant(job.childSessionID, sessionID)))
      )
        this.jobs.delete(id)
    }
    this.seedJobs(sessionID, jobs)
  }

  seedJobs(sessionID: string, jobs: readonly DelayedQueueJob[]): void {
    const state = this.states.get(sessionID)
    if (state) state.observed = true
    for (const job of jobs) {
      if (job.status === "running") this.jobs.set(job.id, { ...job })
      else this.jobs.delete(job.id)
    }
  }

  dispose(): void {
    this.disposed = true
    for (const sessionID of this.timers.keys()) this.cancelRecheck(sessionID)
    this.states.clear()
    this.jobs.clear()
    this.parents.clear()
  }

  private state(sessionID: string): State {
    const existing = this.states.get(sessionID)
    if (existing) return existing
    const created: State = {
      sessionID,
      boot: this.options.boot,
      paused: false,
      items: [],
      updatedAt: this.now(),
      observed: false,
      delivering: false,
      failures: 0,
      resumePending: false,
      deliveryAdmitted: false,
      deliveringCommand: false,
    }
    this.states.set(sessionID, created)
    return created
  }

  private emptyStatus(sessionID: string): DelayedQueueStatus {
    return {
      sessionID,
      paused: false,
      items: [],
      waitingFor: [],
      observed: false,
      delivering: false,
      updatedAt: this.now(),
    }
  }

  private snapshot(state: State): DelayedQueueStatus {
    return {
      sessionID: state.sessionID,
      paused: state.paused,
      ...(state.pauseReason === undefined ? {} : { pauseReason: state.pauseReason }),
      items: state.items.map((item) => ({ ...item })),
      waitingFor: this.waitingFor(state),
      observed: state.observed,
      delivering: state.delivering,
      ...(state.lastError === undefined ? {} : { lastError: state.lastError }),
      updatedAt: state.updatedAt,
    }
  }

  private waitingFor(state: State): readonly DelayedQueueBackground[] {
    const jobs = [...this.jobs.values()].filter(
      (job) => job.status === "running" && this.waitKinds.has(job.kind as WaitKind),
    )
    const relevant = jobs.filter(
      (job) =>
        job.sessionID === state.sessionID ||
        (this.options.waitDescendants && this.knownDescendant(job.sessionID, state.sessionID)),
    )
    if (relevant.length > 0) {
      return relevant.map((job) => ({
        kind: job.kind,
        sessionID: job.sessionID,
        ...(jobLabel(job) === undefined ? {} : { label: jobLabel(job) }),
        jobID: job.id,
        ...(job.shellID === undefined ? {} : { shellID: job.shellID }),
        ...(job.command === undefined ? {} : { command: job.command }),
        ...(job.childSessionID === undefined ? {} : { childSessionID: job.childSessionID }),
        ...(job.description === undefined ? {} : { description: job.description }),
        ...(job.path === undefined ? {} : { path: job.path }),
      }))
    }
    return state.background === undefined ? [] : this.relevantBackground(state, state.background)
  }

  /** Snapshot-only descendant test. Deep parent chains refresh through `isDescendant`. */
  private knownDescendant(owner: string, ancestor: string): boolean {
    let current = this.parents.get(owner)
    if (current === undefined) return false
    const seen = new Set<string>()
    while (current !== null && !seen.has(current)) {
      if (current === ancestor) return true
      seen.add(current)
      current = this.parents.get(current) ?? null
    }
    return false
  }

  private relevantBackground(
    state: State,
    background: readonly DelayedQueueBackground[],
  ): readonly DelayedQueueBackground[] {
    return background.filter((work) => {
      if (!this.waitKinds.has(work.kind as WaitKind)) return false
      if (work.sessionID === state.sessionID) return true
      return this.options.waitDescendants
    })
  }

  private async kickLocked(state: State): Promise<void> {
    if (this.disposed || state.paused || state.items.length === 0 || state.delivering) return
    if (this.deliveryBlocked(state)) {
      // A poll or recheck landing between admission and promotion must not admit the next item.
      this.scheduleRecheck(state.sessionID)
      return
    }
    if (await this.safeBusy(state.sessionID)) {
      this.scheduleRecheck(state.sessionID)
      return
    }
    if (await this.hasRelevantJobs(state.sessionID) || (await this.backgroundBlocks(state))) {
      this.scheduleRecheck(state.sessionID)
      return
    }
    if (!state.observed) {
      this.scheduleRecheck(state.sessionID)
      return
    }
    await this.deliverLocked(state, state.items[0]!)
  }

  private async deliverLocked(state: State, item: DelayedQueueItem, atIdle = false, manual = false): Promise<void> {
    if (this.disposed || state.delivering) return
    // Only an explicit steer-now action may pass a delivery that is still waiting to be promoted.
    if (!manual && this.deliveryBlocked(state)) return
    if (!(await this.safeOwns(state.sessionID))) {
      // A session opened in another folder is never consumed by this instance.
      this.cancelRecheck(state.sessionID)
      return
    }
    if (!atIdle && (await this.safeBusy(state.sessionID))) {
      this.scheduleRecheck(state.sessionID)
      return
    }
    state.delivering = true
    state.deliveryAdmitted = false
    state.deliveringID = item.id
    state.deliveringCommand = item.command !== undefined
    state.pendingDelivery = {
      at: this.now(),
      ...(item.command === undefined ? { id: item.id } : {}),
    }
    // Claim the item before calling the server. Delivery reuses the stable item id, which the
    // server inbox deduplicates, so a rejected call can never leave an accepted prompt queued
    // for a second send.
    state.items = state.items.filter((entry) => entry.id !== item.id)
    try {
      await this.options.deliver(state.sessionID, item)
      state.failures = 0
      state.lastError = undefined
      state.updatedAt = this.now()
      // Steering the last message of an automatically paused queue has nothing left to protect.
      if (state.items.length === 0) this.releaseEmptyQueuePause(state)
      await this.changed(state)
    } catch (error) {
      // The prompt hook runs synchronously in the server while handling the request, before a
      // response (or a transport error) reaches the client, so this check is already reliable.
      const accepted = state.deliveryAdmitted || this.admitted.has(item.id)
      state.failures += 1
      state.lastError = error instanceof Error ? error.message : String(error)
      state.updatedAt = this.now()
      this.options.onError(error, state.sessionID)
      if (accepted) {
        // Already admitted: leave it claimed so it is never delivered a second time, and do not
        // carry a stale failure count into the next item. It will be promoted like any other
        // admitted prompt, so the delivery barrier stays until that promotion is observed.
        state.failures = 0
        state.lastError = undefined
      } else {
        // Nothing reached the server's inbox, so there is no turn to wait for.
        state.pendingDelivery = undefined
        if (item.command !== undefined) {
          // Not admitted, so re-queuing is safe. Do not auto-retry a command (it has no stable id
          // for dedupe); keep it visible so the user can steer or delete it deliberately.
          state.items.unshift(item)
          state.paused = true
          state.pauseReason = "delivery"
        } else if (state.failures < MAX_DELIVERY_FAILURES) {
          // Retry with the same id so an already-accepted prompt is not sent twice.
          state.items.unshift(item)
          this.scheduleRecheck(state.sessionID)
        } else {
          state.items.unshift(item)
          state.paused = true
          state.pauseReason = "delivery"
        }
      }
      // An admitted delivery that fails on the client side is already claimed above. If that
      // was the last item, an automatic pause must not outlive the queue it was protecting.
      this.releaseEmptyQueuePause(state)
      await this.changed(state)
    } finally {
      state.delivering = false
      state.deliveryAdmitted = false
      state.deliveringID = undefined
      state.deliveringCommand = false
      this.emitIfChanged(state)
    }
  }

  private async safeOwns(sessionID: string): Promise<boolean> {
    if (!this.options.owns) return true
    try {
      return await this.options.owns(sessionID)
    } catch (error) {
      this.options.onError(error, sessionID)
      return false
    }
  }

  private scheduleRecheck(sessionID: string): void {
    if (this.disposed || this.timers.has(sessionID)) return
    const handle = this.scheduleTimer(() => {
      this.timers.delete(sessionID)
      void this.recheck(sessionID)
    }, this.options.recheckMs)
    this.timers.set(sessionID, handle)
  }

  private cancelRecheck(sessionID: string): void {
    const handle = this.timers.get(sessionID)
    if (handle === undefined) return
    this.cancelTimer(handle)
    this.timers.delete(sessionID)
  }

  private async recheck(sessionID: string): Promise<void> {
    await this.withLock(sessionID, async () => {
      const state = this.states.get(sessionID)
      if (this.disposed || !state || state.paused || state.items.length === 0 || state.delivering) return
      if (this.deliveryBlocked(state)) {
        this.scheduleRecheck(sessionID)
        return
      }
      if (await this.safeBusy(sessionID)) {
        this.scheduleRecheck(sessionID)
        return
      }
      if (await this.hasRelevantJobs(sessionID)) {
        this.scheduleRecheck(sessionID)
        return
      }
      const background = state.background
      if (background) {
        for (const work of this.relevantBackground(state, background)) {
          if (work.sessionID === sessionID) {
            // Own work wakes this Session and re-runs the idle hook. A recheck must not
            // deliver ahead of that wake while the snapshot still lists it.
            if (await this.jobRunning(work)) {
              this.scheduleRecheck(sessionID)
              return
            }
            continue
          }
          const owner = this.states.get(work.sessionID)
          if (owner?.background === undefined || owner.background.length > 0) {
            this.scheduleRecheck(sessionID)
            return
          }
          if (await this.safeBusy(work.sessionID)) {
            this.scheduleRecheck(sessionID)
            return
          }
        }
      }
      // No idle hook has run for this Session yet. If no watched job is running and
      // the Session is idle, the recheck is the confirmation and delivery can proceed.
      await this.deliverLocked(state, state.items[0]!)
    })
  }

  private async hasRelevantJobs(sessionID: string): Promise<boolean> {
    for (const job of this.jobs.values()) {
      if (job.status !== "running" || !this.waitKinds.has(job.kind as WaitKind)) continue
      if (job.sessionID === sessionID) return true
      if (!this.options.waitDescendants) continue
      if (await this.isDescendant(job.sessionID, sessionID)) return true
      if (job.childSessionID && (await this.isDescendant(job.childSessionID, sessionID))) return true
    }
    return false
  }

  private async jobRunning(work: DelayedQueueBackground): Promise<boolean> {
    for (const job of this.jobs.values()) {
      if (job.status !== "running" || job.kind !== work.kind) continue
      if (work.kind === "shell" && job.shellID === work.shellID) return true
      if (work.kind === "subagent" && job.childSessionID === work.childSessionID) return true
      if ((work.kind === "image" || work.kind === "video") && job.path === work.path) return true
      if (work.kind === "codemode" && job.id === work.jobID) return true
    }
    return false
  }

  private async backgroundBlocks(state: State): Promise<boolean> {
    if (!state.background) return false
    for (const work of this.relevantBackground(state, state.background)) {
      if (work.sessionID === state.sessionID) return true
      const owner = this.states.get(work.sessionID)
      if (owner?.background === undefined || owner.background.length > 0) return true
      if (await this.safeBusy(work.sessionID)) return true
    }
    return false
  }

  private async isDescendant(owner: string, ancestor: string): Promise<boolean> {
    if (owner === ancestor) return true
    const seen = new Set<string>()
    let current: string | undefined = owner
    while (current !== undefined && !seen.has(current)) {
      if (current === ancestor) return true
      seen.add(current)
      const cached = this.parents.get(current)
      if (cached !== undefined) {
        current = cached ?? undefined
        continue
      }
      try {
        const parent = await this.options.parentOf(current)
        this.parents.set(current, parent ?? null)
        current = parent
      } catch (error) {
        this.options.onError(error, owner)
        return false
      }
    }
    return false
  }

  private async safeBusy(sessionID: string): Promise<boolean> {
    try {
      return await this.options.isBusy(sessionID)
    } catch (error) {
      this.options.onError(error, sessionID)
      return true
    }
  }

  /**
   * True while an admitted delivery has not been promoted into a turn. The timeout only exists so
   * a missed promotion event (a dropped event stream) cannot stop the queue forever.
   */
  private deliveryBlocked(state: State): boolean {
    const pending = state.pendingDelivery
    if (pending === undefined) return false
    if (this.now() - pending.at >= PROMOTION_TIMEOUT_MS) {
      state.pendingDelivery = undefined
      return false
    }
    return true
  }

  private async changed(state: State): Promise<void> {
    const persisted: PersistedDelayedQueue = {
      version: 1,
      boot: state.boot,
      paused: state.paused,
      ...(state.pauseReason === undefined ? {} : { pauseReason: state.pauseReason }),
      items: state.items.map((item) => ({ ...item })),
      updatedAt: state.updatedAt,
    }
    try {
      await this.options.save(state.sessionID, persisted)
    } catch (error) {
      this.options.onError(error, state.sessionID)
    }
    this.emitIfChanged(state)
  }

  /** Repaint only when user-visible status actually changed; identical snapshots cause terminal flicker. */
  private emitIfChanged(state: State): void {
    const status = this.snapshot(state)
    const key = JSON.stringify({
      sessionID: status.sessionID,
      paused: status.paused,
      pauseReason: status.pauseReason,
      items: status.items,
      waitingFor: status.waitingFor,
      observed: status.observed,
      delivering: status.delivering,
      lastError: status.lastError,
    })
    if (state.lastSnapshot === key) return
    state.lastSnapshot = key
    this.options.onChange(status)
  }

  private async withLock<T>(sessionID: string, run: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(sessionID) ?? Promise.resolve()
    const next = previous.then(run, run)
    this.locks.set(sessionID, next)
    const cleanup = () => {
      if (this.locks.get(sessionID) === next) this.locks.delete(sessionID)
    }
    void next.then(cleanup, cleanup)
    return next
  }
}

function copyAttachments(source: DelayedQueueAttachments): DelayedQueueAttachments {
  return {
    ...(source.files === undefined ? {} : { files: source.files.map((file) => ({ ...file })) }),
    ...(source.agents === undefined ? {} : { agents: source.agents.map((agent) => ({ ...agent })) }),
    ...(source.skills === undefined ? {} : { skills: source.skills.map((skill) => ({ ...skill })) }),
  }
}

/** Detects a slash command in queued text. Shared with the TUI so both paths expand identically. */
export function detectQueuedCommand(text: string): DelayedQueueCommand | undefined {
  // Config commands may be nested (e.g. /team/review), so only whitespace separates the name.
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (!match) return undefined
  return { name: match[1]!, args: match[2]?.trim() ?? "" }
}

function parseCommand(text: string, own: ReadonlySet<string>): DelayedQueueCommand | undefined {
  const command = detectQueuedCommand(text)
  if (!command || own.has(command.name)) return undefined
  return command
}

function messageID(now: number): string {
  const time = now.toString(16).padStart(12, "0")
  const random = crypto.randomUUID().replaceAll("-", "").slice(0, 14)
  return `msg_${time}${random}`
}

function jobLabel(job: DelayedQueueJob): string | undefined {
  if (job.kind === "shell") return job.command
  if (job.kind === "subagent") return job.description ?? job.title
  if (job.kind === "image" || job.kind === "video") return job.path
  if (job.kind === "codemode") return "Code Mode script"
  return job.title
}
