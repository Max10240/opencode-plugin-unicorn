import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { createEffect, createRoot } from "solid-js"
import { CmuxNotifyRpc } from "./rpc.js"

/** Safety refresh only; route changes and reconnects register immediately. */
const RECONCILE_MS = 30_000
/** Retry cadence while the server plugin is not ready yet. */
const RETRY_MS = 1_000

type TuiPlacement = {
  readonly workspace: string
  readonly surface?: string
  readonly pid?: number
}

/** The two Solid primitives this entry needs; injectable so tests drive route changes. */
export type TuiReactivity = {
  readonly root: <T>(fn: (dispose: () => void) => T) => T
  readonly effect: (fn: () => void) => void
}

const solid: TuiReactivity = { root: createRoot, effect: createEffect }

export default Plugin.define({
  id: "max10240.cmux-notify.tui",
  setup(context) {
    return setupCmuxNotifyTui(context)
  },
})

/**
 * Runs inside one TUI process. Its cmux environment is the only authoritative placement for the
 * pane/tab that actually displays the Session; the server's environment belongs to the service.
 */
export function setupCmuxNotifyTui(
  context: Context,
  reactivity: TuiReactivity = solid,
): (() => void) | undefined {
  if (context.options?.enabled === false) return
  if (context.options?.features && (context.options.features as Record<string, unknown>).cmuxNotify === false) return
  const workspace = process.env.CMUX_WORKSPACE_ID?.trim()
  if (!workspace) return
  // The router is the only way to know which Session this TUI displays; without it there is
  // nothing to register.
  if (typeof context.ui?.router?.current !== "function") return
  const surface = process.env.CMUX_SURFACE_ID?.trim()
  const placement: TuiPlacement = {
    workspace,
    ...(surface ? { surface } : {}),
    pid: process.pid,
  }
  const registered = new Set<string>()
  let displayed: string | undefined
  let disposed = false
  let running = false
  let pending: string | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let retryDelay = RETRY_MS

  const clearRetry = () => {
    if (retry === undefined) return
    clearTimeout(retry)
    retry = undefined
  }

  const schedule = (sessionID: string | undefined) => {
    if (disposed || sessionID === undefined) return
    pending = sessionID
    if (running) return
    running = true
    void (async () => {
      try {
        while (!disposed && pending !== undefined) {
          const target = pending
          pending = undefined
          try {
            await syncTuiTargets(context, placement, target, registered)
          } catch {
            // The server plugin may not be loaded yet, the client may be reconnecting, or the
            // Session is gone. Back off so a dead route cannot hammer the RPC.
            if (!disposed) {
              retry ??= setTimeout(() => {
                retry = undefined
                schedule(displayed)
              }, retryDelay)
              retry.unref?.()
              retryDelay = Math.min(retryDelay * 2, RECONCILE_MS)
            }
            return
          }
          clearRetry()
          retryDelay = RETRY_MS
        }
      } finally {
        running = false
      }
    })()
  }

  const route = context.ui?.router?.current()
  if (route?.type === "session") displayed = route.sessionID

  const stop = reactivity.root((dispose) => {
    // `router.current()` reads a Solid store, so this effect re-runs on every route change and
    // registers the new Session immediately instead of waiting for a poll.
    reactivity.effect(() => {
      const current = context.ui?.router?.current()
      if (current?.type === "session") displayed = current.sessionID
      schedule(displayed)
    })
    return dispose
  })

  // A restarted server loses the in-memory target table; re-register as soon as it is back.
  const offConnected = context.data?.on?.("server.connected", () => schedule(displayed)) ?? (() => {})

  // Backstop for anything the events cannot see, such as a plugin hot reload on the server.
  const timer = setInterval(() => schedule(displayed), RECONCILE_MS)
  timer.unref?.()

  return () => {
    disposed = true
    clearInterval(timer)
    clearRetry()
    stop()
    offConnected()
    const rpc = context.client?.rpc?.(CmuxNotifyRpc)
    if (!rpc) return
    for (const sessionID of registered) {
      void rpc.clear({ sessionID }, { location: context.location }).catch(() => undefined)
    }
    registered.clear()
  }
}

export async function syncTuiTargets(
  context: Pick<Context, "client" | "location">,
  placement: TuiPlacement,
  sessionID: string,
  registered: Set<string>,
): Promise<void> {
  const rpc = context.client?.rpc?.(CmuxNotifyRpc)
  if (!rpc) return
  await rpc.register(
    {
      sessionID,
      workspace: placement.workspace,
      ...(placement.surface === undefined ? {} : { surface: placement.surface }),
      ...(placement.pid === undefined ? {} : { pid: placement.pid }),
    },
    { location: context.location },
  )
  registered.add(sessionID)

  for (const other of [...registered]) {
    if (other === sessionID) continue
    registered.delete(other)
    await rpc.clear({ sessionID: other }, { location: context.location })
  }
}
