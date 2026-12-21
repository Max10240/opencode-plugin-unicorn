import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { createEffect, createRoot } from "solid-js"
import { CmuxNotifyRpc } from "./rpc.js"

/** Retry cadence while the server plugin is not ready yet; this is failure backoff, not polling. */
const RETRY_MS = 1_000
const RETRY_MAX_MS = 30_000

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
 *
 * Session tabs are shared across TUIs in a project, so the tab list cannot attribute a tab to one
 * TUI. Registration therefore follows this process's own route: every Session this TUI has shown
 * stays registered to its surface, so a turn finishing in a background tab still notifies here.
 * Focus events also bring the TUI to the Session behind the latest notification.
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
  const owned = new Set<string>()
  const jumpOnNotify = context.options?.jumpOnNotify !== false
  let currentSession: string | undefined
  let pendingJump: string | undefined
  // Unknown at startup is treated as focused: never surprise-switch a TUI until it has
  // actually been blurred, which also covers a TUI that starts in the active workspace.
  let focused: boolean | undefined
  let pending: string[] = []
  let disposed = false
  let running = false
  let retry: ReturnType<typeof setTimeout> | undefined
  let retryDelay = RETRY_MS

  const rpc = () => context.client?.rpc?.(CmuxNotifyRpc)

  const clearRetry = () => {
    if (retry === undefined) return
    clearTimeout(retry)
    retry = undefined
  }

  const flush = async () => {
    let failed = false
    try {
      while (!disposed && pending.length > 0) {
        const sessionID = pending.shift()
        if (sessionID === undefined || !owned.has(sessionID)) continue
        const client = rpc()
        if (!client) {
          failed = true
          break
        }
        try {
          await client.register(
            {
              sessionID,
              workspace: placement.workspace,
              ...(placement.surface === undefined ? {} : { surface: placement.surface }),
              ...(placement.pid === undefined ? {} : { pid: placement.pid }),
              current: sessionID === currentSession,
            },
            { location: context.location },
          )
        } catch {
          // The server plugin may not be ready, the client may be reconnecting, or the Session is
          // gone. The backoff below re-registers everything owned once it works again.
          failed = true
        }
      }
    } finally {
      running = false
    }
    if (disposed) return
    if (failed) {
      retry ??= setTimeout(() => {
        retry = undefined
        enqueue(owned)
      }, retryDelay)
      retry.unref?.()
      retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS)
      return
    }
    clearRetry()
    retryDelay = RETRY_MS
  }

  const schedule = () => {
    if (disposed || running || pending.length === 0) return
    running = true
    void flush()
  }

  const enqueue = (sessionIDs: Iterable<string>) => {
    if (disposed) return
    for (const sessionID of sessionIDs) {
      if (!owned.has(sessionID) || pending.includes(sessionID)) continue
      pending.push(sessionID)
    }
    schedule()
  }

  const forget = (sessionID: string) => {
    if (pendingJump === sessionID) pendingJump = undefined
    if (!owned.delete(sessionID)) return
    pending = pending.filter((entry) => entry !== sessionID)
    const client = rpc()
    if (client) void client.clear({ sessionID }, { location: context.location }).catch(() => undefined)
  }

  const matchesPlacement = (data: Record<string, unknown>): boolean => {
    const workspaceMatches = data.workspace === workspace
    if (typeof data.pid === "number") return data.pid === process.pid && (data.workspace === undefined || workspaceMatches)
    if (typeof data.surface === "string")
      return surface !== undefined && data.surface === surface && (data.workspace === undefined || workspaceMatches)
    return workspaceMatches
  }

  const onNotified = (event: unknown) => {
    if (disposed || !jumpOnNotify) return
    // Already looking at this TUI: keep the notification, but do not schedule a tab jump.
    if (focused !== false) return
    const payload = typeof event === "object" && event !== null ? (event as { readonly data?: unknown }).data : undefined
    if (typeof payload !== "object" || payload === null) return
    const data = payload as Record<string, unknown>
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
    if (sessionID === undefined || !owned.has(sessionID) || !matchesPlacement(data)) return
    pendingJump = sessionID
  }

  const jumpToPending = () => {
    if (disposed || !jumpOnNotify || pendingJump === undefined) return
    const target = pendingJump
    pendingJump = undefined
    const current = context.ui?.router?.current?.()
    if (current?.type === "session" && current.sessionID === target) return
    const tabs = context.ui?.tabs
    if (tabs?.enabled?.() && tabs.focus(target)) return
    context.ui?.router?.navigate?.({ type: "session", sessionID: target })
  }

  const onFocus = () => {
    focused = true
    jumpToPending()
  }
  const onBlur = () => {
    focused = false
  }
  const onKeypress = () => {
    focused = true
  }

  const stop = reactivity.root((dispose) => {
    // `router.current()` reads a Solid store, so this effect re-runs on every route change and
    // registers the new Session immediately instead of waiting for a poll.
    reactivity.effect(() => {
      const route = context.ui?.router?.current()
      currentSession = route?.type === "session" ? route.sessionID : undefined
      if (currentSession !== undefined) owned.add(currentSession)
      // Refresh every owned Session so a switch both adds the new one and downgrades the previous
      // one from current to visited.
      enqueue(owned)
    })
    return dispose
  })

  // A restarted server loses the in-memory target table; re-register as soon as it is back or the
  // server-side plugin is reloaded.
  const offConnected = context.data?.on?.("server.connected", () => enqueue(owned)) ?? (() => {})
  const offPlugin = context.data?.on?.("plugin.updated", () => enqueue(owned)) ?? (() => {})
  let offNotified: (() => void) | undefined
  if (jumpOnNotify) {
    try {
      offNotified = rpc()?.events?.on?.("notified", onNotified)
    } catch {
      offNotified = undefined
    }
    context.renderer?.on?.("focus", onFocus)
    context.renderer?.on?.("blur", onBlur)
    context.renderer?.keyInput?.on?.("keypress", onKeypress)
  }
  const offDeleted =
    context.data?.on?.("session.deleted", (event) => forget(event.data.sessionID)) ?? (() => {})
  const offMoved =
    context.data?.on?.("session.moved", (event) => {
      const location = event.data.location
      const directory = location?.directory
      const workspaceID = location?.workspaceID
      const movedAway =
        (typeof directory === "string" && directory !== context.location?.directory) ||
        (workspaceID !== undefined &&
          context.location?.workspaceID !== undefined &&
          workspaceID !== context.location.workspaceID)
      if (movedAway) forget(event.data.sessionID)
    }) ?? (() => {})

  return () => {
    disposed = true
    pendingJump = undefined
    clearRetry()
    stop()
    offConnected()
    offPlugin()
    offNotified?.()
    if (jumpOnNotify) {
      context.renderer?.off?.("focus", onFocus)
      context.renderer?.off?.("blur", onBlur)
      context.renderer?.keyInput?.off?.("keypress", onKeypress)
    }
    offDeleted()
    offMoved()
    const client = rpc()
    if (!client) return
    for (const sessionID of owned) {
      void client.clear({ sessionID }, { location: context.location }).catch(() => undefined)
    }
    owned.clear()
    pending = []
  }
}
