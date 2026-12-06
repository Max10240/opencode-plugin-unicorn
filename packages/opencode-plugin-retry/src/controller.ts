import { DEFAULT_INTERRUPT_TIMEOUT_MS } from "./options.js"

export type RetrySessionStatus = "idle" | "running"
export type RetryInterruptResult = { readonly interrupted: boolean }
export type RetryFailure = "status" | "interrupt" | "wait" | "send" | "queue"
export type RetryOutcome =
  | { readonly status: "ignored" }
  | { readonly status: "sent"; readonly interrupted: boolean }
  | { readonly status: "queued"; readonly interrupted: boolean }
  | { readonly status: "failed"; readonly reason: RetryFailure }

export type RetryControllerOptions = {
  readonly continueText: string
  readonly timeoutMs?: number
  readonly status: (sessionID: string) => RetrySessionStatus
  readonly interrupt: (sessionID: string) => Promise<RetryInterruptResult>
  readonly waitIdle: (sessionID: string, signal: AbortSignal) => Promise<void>
  readonly send: (sessionID: string, text: string) => Promise<void>
  readonly enqueue: (sessionID: string, text: string) => Promise<void>
  readonly onError: (message: string) => void
  readonly onSent?: (interrupted: boolean) => void
  readonly onQueued?: (interrupted: boolean) => void
  readonly createTimeoutSignal?: (timeoutMs: number) => AbortSignal
}

export class RetryController {
  private readonly inFlight = new Set<string>()
  private readonly aborts = new Map<string, AbortController>()
  private readonly deleted = new Set<string>()
  private readonly timeoutMs: number
  private readonly createTimeoutSignal: (timeoutMs: number) => AbortSignal
  private disposed = false

  constructor(private readonly options: RetryControllerOptions) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_INTERRUPT_TIMEOUT_MS
    this.createTimeoutSignal = options.createTimeoutSignal ?? ((timeoutMs) => AbortSignal.timeout(timeoutMs))
  }

  async run(sessionID: string): Promise<RetryOutcome> {
    if (this.disposed || this.deleted.has(sessionID) || this.inFlight.has(sessionID)) return { status: "ignored" }
    this.inFlight.add(sessionID)
    const abort = new AbortController()
    this.aborts.set(sessionID, abort)
    try {
      let running: boolean
      try {
        running = this.options.status(sessionID) === "running"
      } catch {
        return this.fail("status", "Retry failed: could not read the session state")
      }

      if (!running) return await this.send(sessionID, false)

      let interrupted: boolean
      try {
        interrupted = (await this.options.interrupt(sessionID)).interrupted
      } catch {
        return this.fail("interrupt", "Retry failed: could not interrupt the current turn")
      }

      let needsWait = interrupted
      if (!needsWait) {
        // `false` also covers an execution that is already stopping. Only treat it as idle when the
        // session really is idle; otherwise wait for settlement before sending Continue.
        try {
          needsWait = this.options.status(sessionID) === "running"
        } catch {
          return this.fail("status", "Retry failed: could not read the session state")
        }
      }

      if (needsWait) {
        if (abort.signal.aborted || this.deleted.has(sessionID)) return { status: "ignored" }
        const signal = AbortSignal.any([this.createTimeoutSignal(this.timeoutMs), abort.signal])
        try {
          await this.options.waitIdle(sessionID, signal)
        } catch {
          if (abort.signal.aborted || this.deleted.has(sessionID)) return { status: "ignored" }
          if (!signal.aborted) {
            return this.fail("wait", "Retry failed: could not finish interrupting the current turn")
          }
          // A slow interrupt cleanup must not drop Continue. Re-check once: if the turn settled
          // just as the timeout fired, steer now; otherwise queue Continue for the next idle
          // boundary instead of reporting a failure.
          let stillRunning: boolean
          try {
            stillRunning = this.options.status(sessionID) === "running"
          } catch {
            return this.fail("status", "Retry failed: could not read the session state")
          }
          if (stillRunning) {
            if (this.disposed || this.deleted.has(sessionID)) return { status: "ignored" }
            return await this.enqueue(sessionID, interrupted)
          }
        }
      }

      if (this.disposed || this.deleted.has(sessionID)) return { status: "ignored" }
      return await this.send(sessionID, interrupted)
    } finally {
      this.inFlight.delete(sessionID)
      if (this.aborts.get(sessionID) === abort) this.aborts.delete(sessionID)
    }
  }

  /** A deleted session must never receive the queued Continue. */
  sessionDeleted(sessionID: string): void {
    this.deleted.add(sessionID)
    this.aborts.get(sessionID)?.abort()
    this.aborts.delete(sessionID)
  }

  dispose(): void {
    this.disposed = true
    for (const abort of this.aborts.values()) abort.abort()
    this.aborts.clear()
  }

  private async send(sessionID: string, interrupted: boolean): Promise<RetryOutcome> {
    if (this.disposed) return { status: "ignored" }
    try {
      await this.options.send(sessionID, this.options.continueText)
      this.options.onSent?.(interrupted)
      return { status: "sent", interrupted }
    } catch {
      return this.fail("send", "Retry failed: could not send Continue")
    }
  }

  private async enqueue(sessionID: string, interrupted: boolean): Promise<RetryOutcome> {
    if (this.disposed) return { status: "ignored" }
    try {
      await this.options.enqueue(sessionID, this.options.continueText)
      this.options.onQueued?.(interrupted)
      return { status: "queued", interrupted }
    } catch {
      return this.fail("queue", "Retry failed: could not queue Continue")
    }
  }

  private fail(reason: RetryFailure, message: string): RetryOutcome {
    this.options.onError(message)
    return { status: "failed", reason }
  }
}
