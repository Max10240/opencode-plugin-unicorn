export const SLEEP_BLOCK_MESSAGE =
  "Don’t sleep or poll; if you have nothing else to do, briefly update the user and end your turn—you’ll resume automatically when the task finishes."

const SLEEP_COMMAND = /^\s*sleep(?:\s|$|[;&|()<>])/

export function isSleepCommand(command: unknown): boolean {
  return typeof command === "string" && SLEEP_COMMAND.test(command)
}

export function isBashToolName(name: string): boolean {
  return name === "bash" || name === "shell"
}

function bashCommand(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined
  const command = (input as { command?: unknown }).command
  return typeof command === "string" ? command : undefined
}

/**
 * Tracks the previous Bash command per session. A sleep command is allowed once;
 * only a subsequent non-sleep Bash command resets the session so sleep is allowed again.
 */
export class SleepGuard {
  private readonly previousSleep = new Set<string>()

  /** Returns true when the call must be rejected; blocked calls keep the previous sleep state. */
  before(tool: string, sessionID: string, input: unknown): boolean {
    if (!isBashToolName(tool) || typeof sessionID !== "string" || sessionID.length === 0) return false
    const command = bashCommand(input)
    if (command === undefined) return false
    if (isSleepCommand(command)) {
      if (this.previousSleep.has(sessionID)) return true
      this.previousSleep.add(sessionID)
      return false
    }
    this.previousSleep.delete(sessionID)
    return false
  }

  forget(sessionID: string) {
    this.previousSleep.delete(sessionID)
  }

  clear() {
    this.previousSleep.clear()
  }

  get size() {
    return this.previousSleep.size
  }
}
