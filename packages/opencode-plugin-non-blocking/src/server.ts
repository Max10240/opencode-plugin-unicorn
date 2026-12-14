import type { Context } from "@opencode/plugin/promise/plugin"
import { DEFAULT_THRESHOLD_MS, nonBlockingEnabled, resolveThreshold } from "./options.js"

export type NonBlockingServerContext = Pick<Context, "options" | "tool">

/**
 * Caps an execute call's timeout at the threshold so full Code Mode moves the script to the
 * background after it. A shorter model timeout wins; background:true already starts there.
 * Outside full Code Mode the timeout field is not in the input schema and is ignored.
 */
export function withExecuteTimeout(input: unknown, thresholdMs: number): unknown {
  if (!isRecord(input)) return input
  if (input.background === true) return input
  const cap = Number.isFinite(thresholdMs)
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.floor(thresholdMs)))
    : DEFAULT_THRESHOLD_MS
  const requested =
    typeof input.timeout === "number" && Number.isFinite(input.timeout) && input.timeout > 0
      ? Math.floor(input.timeout)
      : undefined
  const timeout = requested === undefined ? cap : Math.max(1, Math.min(requested, cap))
  return input.timeout === timeout ? input : { ...input, timeout }
}

export async function setupNonBlockingServer(context: NonBlockingServerContext) {
  const options = isRecord(context.options) ? context.options : {}
  if (!nonBlockingEnabled(options)) return async () => {}
  if (typeof context.tool?.hook !== "function") {
    console.warn(
      "Non-blocking: the running OpenCode does not expose the tool execute.before hook; Code Mode execute keeps its own timeout",
    )
    return async () => {}
  }
  const thresholdMs = resolveThreshold(options.thresholdMs)
  let registration: Awaited<ReturnType<NonBlockingServerContext["tool"]["hook"]>>
  try {
    registration = await context.tool.hook("execute.before", (event) => {
      try {
        if (event.tool !== "execute") return
        event.input = withExecuteTimeout(event.input, thresholdMs)
      } catch {
        // A failed cap must never reject the call; the script keeps its own timeout.
      }
    })
  } catch (error) {
    console.warn(
      `Non-blocking: could not register the execute.before hook: ${error instanceof Error ? error.message : String(error)}`,
    )
    return async () => {}
  }
  return async () => {
    await registration.dispose()
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}