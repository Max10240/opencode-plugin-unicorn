import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { useTerminalDimensions } from "@opentui/solid"
import { Show, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import { modelKey, type RawModel, type RawProvider } from "@max10240/opencode-plugin-send-message-across-sessions/composer-model"
import { BODY_MODEL_DIALOG_PLACEHOLDER, BODY_MODEL_DIALOG_TITLE, BODY_MODEL_SET_FAILED, BODY_RECREATED_TOAST, BODY_VARIANT_DEFAULT_VALUE, BODY_VARIANT_DIALOG_PLACEHOLDER, bodyModelSetMessage, bodyVariantDialogTitle, modelVariantIDs, type ModelRef } from "./protocol.js"
import { bodyModelOptions, bodyVariantOptions, effectiveBodyModel, modelDisplayName, type BodyModelState } from "./body-model.js"
import {
  REFRESH_DEBOUNCE_MS,
  RETRY_CALIBRATION_SLACK_MS,
  SPINNER_FRAMES,
  SPINNER_INTERVAL_MS,
  VIEW_RETRY_DELAYS_MS,
  activityGlyph,
  formatPeerFooterParts,
  resolveActivity,
  type FooterRole,
  type LiveRetry,
  type LiveSessionState,
  type SessionActivity,
} from "./footer-state.js"
import { BrainBodyRpc } from "./rpc.js"

type ServerSessionView = {
  readonly role: FooterRole
  readonly brainSessionID: string | null
  readonly bodySessionID: string | null
  readonly hasBody: boolean
  readonly modelState: BodyModelState | null
}
type SessionView = ServerSessionView & { readonly bindingKnown: boolean }

const EMPTY_VIEW: SessionView = { role: "none", brainSessionID: null, bodySessionID: null, hasBody: false, modelState: null, bindingKnown: false }

export default Plugin.define({
  id: "max10240.brain-body.tui",
  setup(context) {
    return setupBrainBodyTui(context)
  },
})

/** Shows the peer Brain/Body status in the prompt footer; Brain also keeps its independent model picker. */
export function setupBrainBodyTui(context: Context) {
  if (typeof context.ui?.slot !== "function") return () => {}
  try {
    return context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => <BodyFooter context={context} sessionID={input.sessionID} />,
    })
  } catch {
    return () => {}
  }
}

function BodyFooter(props: { context: Context; sessionID?: string }) {
  const context = props.context
  const dimensions = useTerminalDimensions()
  const [view, setView] = createSignal<SessionView | undefined>(undefined)
  const [viewError, setViewError] = createSignal(false)
  const [live, setLive] = createSignal<Record<string, LiveSessionState>>({})
  const [loaded, setLoaded] = createSignal<Record<string, boolean>>({})
  const [spinnerFrame, setSpinnerFrame] = createSignal(0)
  const [lastToastedRecovery, setLastToastedRecovery] = createSignal<number | undefined>(undefined)

  const sessionID = createMemo(() => {
    if (props.sessionID) return props.sessionID
    try {
      const route = context.ui?.router?.current?.()
      return route?.type === "session" ? route.sessionID : undefined
    } catch {
      return undefined
    }
  })

  const safeGet = (id: string | null | undefined) => {
    if (!id) return undefined
    try {
      return context.data?.session?.get?.(id) as { outcome?: string; agent?: string; location?: { directory?: string } } | undefined
    } catch {
      return undefined
    }
  }
  const safeStatus = (id: string | null | undefined): "idle" | "running" | undefined => {
    if (!id) return undefined
    try {
      return context.data?.session?.status?.(id)
    } catch {
      return undefined
    }
  }
  const safeCount = (fn: (() => unknown) | undefined): number => {
    try {
      const value = fn?.()
      return Array.isArray(value) ? value.length : 0
    } catch {
      return 0
    }
  }
  const messageRetry = (id: string | null | undefined): LiveRetry | undefined => {
    if (!id) return undefined
    try {
      const messages = context.data?.session?.message?.list?.(id) ?? []
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index] as { type?: string; retry?: { attempt?: number; at?: number; error?: { message?: string } } }
        if (message?.type !== "assistant") continue
        if (!message.retry) return undefined
        return { attempt: message.retry.attempt, at: message.retry.at, message: message.retry.error?.message }
      }
    } catch {}
    return undefined
  }

  const directory = createMemo(() => safeGet(sessionID())?.location?.directory ?? context.location?.directory ?? "")
  const models = createMemo(() => {
    try {
      return (context.data?.location?.model?.list?.({ directory: directory() } as any) ?? []) as unknown as RawModel[]
    } catch {
      return [] as RawModel[]
    }
  })

  const role = createMemo<FooterRole>(() => view()?.role ?? "none")
  const bindingKnown = createMemo(() => view()?.bindingKnown === true)
  const brainID = createMemo(() => view()?.brainSessionID ?? null)
  const bodyID = createMemo(() => view()?.bodySessionID ?? null)
  const hasBody = createMemo(() => Boolean(view()?.hasBody && view()?.bodySessionID))
  const displayedPeerID = createMemo(() => (role() === "brain" ? (hasBody() ? bodyID() : null) : role() === "body" ? brainID() : null))

  const trackedIds = (currentView: SessionView | undefined): string[] => {
    const ids = new Set<string>()
    if (currentView?.brainSessionID) ids.add(currentView.brainSessionID)
    if (currentView?.bodySessionID) ids.add(currentView.bodySessionID)
    const current = sessionID()
    if (current) ids.add(current)
    return [...ids]
  }
  const isTracked = (id: string) => {
    const currentView = view()
    return id === sessionID() || id === currentView?.brainSessionID || id === currentView?.bodySessionID
  }

  let disposed = false
  let epoch = 0
  let viewSeq = 0
  let syncSeq = 0
  let pickerSeq = 0
  let viewTimer: ReturnType<typeof setTimeout> | undefined
  let viewRetryTimer: ReturnType<typeof setTimeout> | undefined
  let viewRetryAttempt = 0
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryTimerKey: string | undefined
  const calibratedRetries = new Set<string>()
  const deletedSessions = new Map<string, number>()
  const liveRevisions = new Map<string, number>()

  const clearViewTimer = () => {
    if (viewTimer !== undefined) {
      clearTimeout(viewTimer)
      viewTimer = undefined
    }
  }
  const clearViewRetryTimer = () => {
    if (viewRetryTimer !== undefined) {
      clearTimeout(viewRetryTimer)
      viewRetryTimer = undefined
    }
  }
  const clearRetryTimer = () => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
    retryTimerKey = undefined
  }
  const clearAllTimers = () => {
    clearViewTimer()
    clearViewRetryTimer()
    clearRetryTimer()
  }
  const bumpLive = (id: string) => {
    liveRevisions.set(id, (liveRevisions.get(id) ?? 0) + 1)
  }
  const removeLive = (id: string) => {
    bumpLive(id)
    setLive((previous) => {
      if (!(id in previous)) return previous
      const next = { ...previous }
      delete next[id]
      return next
    })
  }
  const clearLive = (id: string) => {
    bumpLive(id)
    setLive((previous) => {
      if (!(id in previous)) return previous
      const next = { ...previous }
      delete next[id]
      return next
    })
  }
  const updateLive = (id: string, update: (previous: LiveSessionState) => LiveSessionState) => {
    if (!id || !isTracked(id)) return
    bumpLive(id)
    setLive((previous) => {
      const current = previous[id] ?? {}
      const nextValue = update(current)
      const compact: Record<string, unknown> = {}
      if (nextValue.running !== undefined) compact.running = nextValue.running
      if (nextValue.error) compact.error = nextValue.error
      if (nextValue.retry) compact.retry = nextValue.retry
      const next = { ...previous }
      if (Object.keys(compact).length === 0) delete next[id]
      else next[id] = compact as LiveSessionState
      return next
    })
  }
  const resetLive = () => {
    const previous = live()
    for (const key of Object.keys(previous)) bumpLive(key)
    setLive({})
  }
  const tombstone = (id: string) => {
    deletedSessions.set(id, Date.now())
    if (deletedSessions.size > 256) {
      const oldest = deletedSessions.keys().next().value
      if (oldest !== undefined) deletedSessions.delete(oldest)
    }
  }

  const toastIfRecovered = (id: string, result: SessionView) => {
    if (disposed || id !== sessionID()) return
    const recoveredAt = result.modelState?.staleRecoveredAt
    if (typeof recoveredAt === "number" && recoveredAt !== 0 && recoveredAt !== lastToastedRecovery()) {
      setLastToastedRecovery(recoveredAt)
      context.ui.toast.show({ message: BODY_RECREATED_TOAST, variant: "warning", sessionID: id })
    }
  }
  const markLoaded = (id: string, value: boolean) => {
    setLoaded((previous) => ({ ...previous, [id]: value }))
  }
  const ensureLoaded = async (ids: readonly string[], token: number, forceMessage = false) => {
    for (const id of ids) {
      if (disposed || token !== syncSeq) continue
      const session = context.data?.session as any
      const calls: Array<Promise<unknown>> = []
      const add = (fn: (() => unknown) | undefined) => {
        if (typeof fn !== "function") return
        calls.push(Promise.resolve().then(() => fn()))
      }
      const revisionAtStart = liveRevisions.get(id) ?? 0
      add(typeof session?.sync === "function" ? () => session.sync(id) : undefined)
      add(typeof session?.pending?.sync === "function" ? () => session.pending.sync(id) : undefined)
      add(typeof session?.permission?.sync === "function" ? () => session.permission.sync(id) : undefined)
      add(typeof session?.form?.sync === "function" ? () => session.form.sync(id) : undefined)
      if (calls.length === 0) {
        markLoaded(id, Boolean(safeGet(id)))
        continue
      }
      void Promise.allSettled(calls).then((results) => {
        if (disposed || token !== syncSeq || !isTracked(id)) return
        const allFulfilled = results.every((item) => item.status === "fulfilled")
        if (!allFulfilled || !safeGet(id)) {
          markLoaded(id, false)
          return
        }
        markLoaded(id, true)
        if ((liveRevisions.get(id) ?? 0) === revisionAtStart) clearLive(id)
        if ((forceMessage || safeStatus(id) === "running") && typeof session?.message?.sync === "function") {
          void Promise.resolve().then(() => session.message.sync(id)).catch(() => undefined)
        }
      })
    }
  }

  const sanitizeView = (result: ServerSessionView): ServerSessionView => {
    if (result.role === "none") return result
    if ((result.brainSessionID && deletedSessions.has(result.brainSessionID)) || (result.bodySessionID && deletedSessions.has(result.bodySessionID) && result.role === "body")) {
      return { role: "none", brainSessionID: null, bodySessionID: null, hasBody: false, modelState: null }
    }
    if (result.role !== "brain" || !result.bodySessionID || !result.hasBody) return result
    if (!deletedSessions.has(result.bodySessionID)) return result
    return {
      ...result,
      hasBody: false,
      bodySessionID: null,
      modelState: result.modelState ? { ...result.modelState, bodyModel: null } : null,
    }
  }
  const applyView = (id: string, raw: ServerSessionView) => {
    const result = sanitizeView(raw)
    if (result.role === "none") {
      setView({ ...EMPTY_VIEW, bindingKnown: true })
      setViewError(false)
      setLive({})
      setLoaded({})
      syncSeq += 1
      clearViewRetryTimer()
      clearRetryTimer()
      viewRetryAttempt = 0
      return
    }
    const next: SessionView = { ...result, bindingKnown: true }
    setView(next)
    setViewError(false)
    clearViewRetryTimer()
    viewRetryAttempt = 0
    if (next.role === "brain") toastIfRecovered(id, next)
    const ids = trackedIds(next)
    setLive((previous) => {
      const pruned: Record<string, LiveSessionState> = {}
      for (const item of ids) if (previous[item]) pruned[item] = previous[item]!
      for (const key of Object.keys(previous)) if (!ids.includes(key)) bumpLive(key)
      return pruned
    })
    setLoaded((previous) => {
      const nextLoaded: Record<string, boolean> = {}
      for (const item of ids) if (previous[item] !== undefined) nextLoaded[item] = previous[item]!
      return nextLoaded
    })
    const token = ++syncSeq
    void ensureLoaded(ids, token)
  }

  const scheduleViewRetry = (id: string, token: number) => {
    if (disposed || token !== epoch || sessionID() !== id) return
    if (viewRetryAttempt >= VIEW_RETRY_DELAYS_MS.length) return
    clearViewRetryTimer()
    const delay = VIEW_RETRY_DELAYS_MS[viewRetryAttempt++]
    viewRetryTimer = setTimeout(() => {
      viewRetryTimer = undefined
      if (disposed || token !== epoch || sessionID() !== id) return
      void loadView(id, token)
    }, delay)
  }

  const loadView = async (id: string, token: number) => {
    const seq = ++viewSeq
    try {
      const result = await rpcClient(context).getSessionView({ sessionID: id }, { location: context.location })
      if (disposed || token !== epoch || seq !== viewSeq || sessionID() !== id) return
      applyView(id, result)
    } catch {
      if (disposed || token !== epoch || seq !== viewSeq || sessionID() !== id) return
      setViewError(true)
      setLoaded((previous) => {
        const next: Record<string, boolean> = {}
        for (const key of Object.keys(previous)) next[key] = false
        return next
      })
      setView((previous) => {
        if (previous) return { ...previous, bindingKnown: false }
        const info = safeGet(id)
        if (String(info?.agent ?? "") === "brain") {
          return { role: "brain", brainSessionID: id, bodySessionID: null, hasBody: false, modelState: null, bindingKnown: false }
        }
        return previous
      })
      scheduleViewRetry(id, token)
    }
  }

  const scheduleRefresh = (delay = REFRESH_DEBOUNCE_MS) => {
    if (disposed) return
    clearViewTimer()
    clearViewRetryTimer()
    viewRetryAttempt = 0
    const id = sessionID()
    const token = epoch
    if (!id) return
    viewTimer = setTimeout(() => {
      viewTimer = undefined
      if (disposed || token !== epoch || sessionID() !== id) return
      void loadView(id, token)
    }, delay)
  }
  const refreshNow = (resetRetry = true) => {
    if (disposed) return
    clearViewTimer()
    clearViewRetryTimer()
    if (resetRetry) viewRetryAttempt = 0
    const id = sessionID()
    if (!id) return
    void loadView(id, epoch)
  }
  const invalidateAsync = () => {
    epoch += 1
    viewSeq += 1
    syncSeq += 1
    pickerSeq += 1
  }

  const calibrateSession = (id: string) => {
    if (disposed || !isTracked(id)) return
    markLoaded(id, false)
    clearLive(id)
    const token = ++syncSeq
    void ensureLoaded([id], token, true)
  }

  const scheduleRetryTimer = (id: string | null, retry: LiveRetry | undefined) => {
    const due = retry ? (retry.at ?? retry.next) : undefined
    if (!id || !retry || typeof due !== "number" || !Number.isFinite(due) || disposed) {
      clearRetryTimer()
      return
    }
    const now = Date.now()
    const target = due > 100_000_000_000 ? due : now + due
    const key = id + ":" + target
    if (calibratedRetries.has(key)) {
      clearRetryTimer()
      return
    }
    if (retryTimerKey === key && retryTimer !== undefined) return
    clearRetryTimer()
    const delay = Math.max(0, target - now + RETRY_CALIBRATION_SLACK_MS)
    if (delay > 2_147_483_647) return
    retryTimerKey = key
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      retryTimerKey = undefined
      calibratedRetries.add(key)
      if (calibratedRetries.size > 64) {
        const oldest = calibratedRetries.values().next().value
        if (oldest !== undefined) calibratedRetries.delete(oldest)
      }
      if (disposed) return
      calibrateSession(id)
    }, delay)
  }

  const handleEvent = (event: any) => {
    if (disposed) return
    const type = typeof event?.type === "string" ? event.type : ""
    const data = event?.data ?? {}
    const id = typeof data.sessionID === "string" ? data.sessionID : ""
    if (type === "server.connected") {
      resetLive()
      setLoaded((previous) => {
        const next: Record<string, boolean> = {}
        for (const key of Object.keys(previous)) next[key] = false
        return next
      })
      refreshNow(true)
      return
    }
    if (type === "session.created") {
      const currentView = view()
      if (currentView?.role === "brain" && currentView.bindingKnown && !currentView.hasBody && id !== sessionID()) scheduleRefresh()
      return
    }
    if (type === "session.deleted") {
      if (!id) return
      tombstone(id)
      const current = sessionID()
      const currentView = view()
      if (id === current) {
        invalidateAsync()
        clearAllTimers()
        setView(undefined)
        setViewError(false)
        setLive({})
        setLoaded({})
        return
      }
      if (currentView && (id === currentView.brainSessionID || id === currentView.bodySessionID)) {
        invalidateAsync()
        clearViewTimer()
        clearViewRetryTimer()
        if (id === displayedPeerID() || id === currentView.bodySessionID) clearRetryTimer()
        if (id === currentView.bodySessionID) {
          setView({
            ...currentView,
            hasBody: false,
            bodySessionID: null,
            bindingKnown: true,
            modelState: currentView.modelState ? { ...currentView.modelState, bodyModel: null } : null,
          })
          setViewError(false)
        } else if (currentView.role === "body") {
          setView(undefined)
          setViewError(false)
        }
        removeLive(id)
        setLoaded((previous) => {
          if (previous[id] === undefined) return previous
          const next = { ...previous }
          delete next[id]
          return next
        })
        scheduleRefresh()
      }
      return
    }
    if (type === "session.agent.selected") {
      if (!id || id !== sessionID()) return
      invalidateAsync()
      clearAllTimers()
      setView(undefined)
      setViewError(false)
      setLive({})
      setLoaded({})
      void loadView(id, epoch)
      return
    }
    if (type === "session.model.selected") {
      const currentView = view()
      const model = data.model
      if (currentView && id === currentView.bodySessionID && currentView.modelState && model && typeof model.providerID === "string") {
        const modelID = typeof model.id === "string" ? model.id : typeof model.modelID === "string" ? model.modelID : undefined
        if (modelID) {
          const variant = typeof model.variant === "string" && model.variant && model.variant !== "default" ? model.variant : undefined
          setView({
            ...currentView,
            modelState: {
              ...currentView.modelState,
              bodyModel: { providerID: model.providerID, modelID, ...(variant ? { variant } : {}) },
            },
          })
        }
      }
      return
    }
    if (type === "session.moved") {
      if (id && (id === sessionID() || id === brainID() || id === bodyID())) scheduleRefresh()
      return
    }
    if (!id) return
    if (type === "session.execution.started") {
      updateLive(id, () => ({ running: true }))
      return
    }
    if (type === "session.execution.succeeded" || type === "session.execution.interrupted") {
      updateLive(id, () => ({ running: false }))
      if (id === sessionID() && view()?.role === "brain" && !view()?.hasBody) scheduleRefresh()
      return
    }
    if (type === "session.execution.failed") {
      const message = typeof data.error?.message === "string" ? data.error.message : "failed"
      updateLive(id, () => ({ running: false, error: message }))
      if (id === sessionID() && view()?.role === "brain" && !view()?.hasBody) scheduleRefresh()
      return
    }
    if (type === "session.status") {
      const status = data.status
      if (status?.type === "retry") {
        updateLive(id, () => ({
          running: false,
          retry: { attempt: status.attempt, next: status.next, message: typeof status.message === "string" ? status.message : undefined },
        }))
      } else if (status?.type === "idle") {
        updateLive(id, (previous) => ({ ...previous, running: false, retry: undefined }))
      } else if (status?.type === "busy") {
        updateLive(id, (previous) => ({ ...previous, running: true, retry: undefined, error: undefined }))
      }
      return
    }
    if (type === "session.retry.scheduled") {
      updateLive(id, () => ({
        running: false,
        retry: {
          attempt: typeof data.attempt === "number" ? data.attempt : undefined,
          at: typeof data.at === "number" ? data.at : undefined,
          message: typeof data.error?.message === "string" ? data.error.message : undefined,
        },
      }))
    }
  }

  const unlisten = (() => {
    const data = context.data as any
    if (typeof data?.listen === "function") {
      try {
        return data.listen((entry: { details?: unknown }) => handleEvent(entry?.details)) as (() => void) | undefined
      } catch {
        return undefined
      }
    }
    if (typeof data?.on !== "function") return undefined
    const types = [
      "server.connected",
      "session.created",
      "session.deleted",
      "session.agent.selected",
      "session.model.selected",
      "session.moved",
      "session.execution.started",
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
      "session.status",
      "session.retry.scheduled",
    ]
    const offs: Array<() => void> = []
    const release = () => {
      for (const off of offs.splice(0)) {
        try {
          off()
        } catch {}
      }
    }
    try {
      for (const type of types) {
        const off = data.on(type, (event: unknown) => handleEvent(event))
        offs.push(typeof off === "function" ? off : () => {})
      }
      return release
    } catch {
      release()
      return undefined
    }
  })()

  onCleanup(() => {
    disposed = true
    invalidateAsync()
    clearAllTimers()
    try {
      unlisten?.()
    } catch {}
  })

  createEffect(
    on(
      sessionID,
      (id) => {
        invalidateAsync()
        clearAllTimers()
        viewRetryAttempt = 0
        setView(undefined)
        setViewError(false)
        setLive({})
        setLoaded({})
        if (!id) return
        void loadView(id, epoch)
      },
    ),
  )

  const activityFor = (id: string | null, exists: boolean): SessionActivity => {
    if (!exists || !id) return "unknown"
    if (!bindingKnown() || (viewError() && !live()[id])) return "unknown"
    const info = safeGet(id)
    return resolveActivity({
      loaded: loaded()[id] === true,
      info: loaded()[id] === true ? info : undefined,
      dataStatus: safeStatus(id),
      live: live()[id],
      permissions: safeCount(() => context.data?.session?.permission?.list?.(id)),
      forms: safeCount(() => context.data?.session?.form?.list?.(id)),
      pending: safeCount(() => context.data?.session?.pending?.list?.(id)?.filter?.((item: { type?: string }) => item?.type !== "synthetic")),
      messageRetry: loaded()[id] === true ? messageRetry(id) : undefined,
    })
  }
  const brainActivity = createMemo(() => activityFor(brainID(), role() === "body" && Boolean(brainID())))
  const bodyActivity = createMemo<SessionActivity>(() => {
    if (role() !== "brain") return "unknown"
    if (!bindingKnown() || viewError()) return "unknown"
    if (!hasBody() || !bodyID()) return "uncreated"
    return activityFor(bodyID(), true)
  })
  const peerActivity = createMemo<SessionActivity>(() => (role() === "brain" ? bodyActivity() : role() === "body" ? brainActivity() : "unknown"))
  const peerID = displayedPeerID

  createEffect(() => {
    if (role() === "none") {
      scheduleRetryTimer(null, undefined)
      return
    }
    const id = peerID()
    const retry = id ? (live()[id]?.retry ?? (loaded()[id] ? messageRetry(id) : undefined)) : undefined
    scheduleRetryTimer(id, retry)
  })

  createEffect(
    on(
      () => peerActivity() === "running",
      (running) => {
        setSpinnerFrame(0)
        if (!running) return
        const timer = setInterval(() => setSpinnerFrame((value) => (value + 1) % SPINNER_FRAMES.length), SPINNER_INTERVAL_MS)
        onCleanup(() => clearInterval(timer))
      },
    ),
  )

  const width = () => {
    try {
      return dimensions().width
    } catch {
      return 80
    }
  }
  const effective = createMemo(() => effectiveBodyModel(view()?.modelState ?? undefined))
  const footerParts = createMemo(() => {
    const currentRole = role()
    if (currentRole === "none" || !view()) return undefined
    const showModel = currentRole === "brain" && bindingKnown() && !viewError()
    const modelName = showModel ? modelDisplayName(models(), effective()) : undefined
    const variant = showModel ? effective()?.variant : undefined
    return formatPeerFooterParts({
      role: currentRole,
      activity: peerActivity(),
      spinnerFrame: spinnerFrame(),
      width: Math.max(1, width()),
      modelName,
      variant,
    })
  })
  const muted = () => {
    try {
      return context.theme.surface("dialog").text.muted
    } catch {
      return "#aaaaaa"
    }
  }
  const statusColor = () => {
    const theme = context.theme as any
    const activity = peerActivity()
    if (activity === "error") return theme?.text?.feedback?.error?.base ?? muted()
    if (activity === "permission" || activity === "question" || activity === "retry") return theme?.text?.feedback?.warning?.base ?? muted()
    if (activity === "running") return theme?.hue?.accent?.[500] ?? theme?.text?.feedback?.info?.base ?? muted()
    return muted()
  }

  const navigateTo = (targetID: string | null | undefined) => {
    if (!targetID || targetID === sessionID() || !bindingKnown() || viewError()) return
    try {
      const tabs = context.ui?.tabs
      if (tabs?.focus?.(targetID)) return
    } catch {}
    try {
      context.ui?.router?.navigate?.({ type: "session", sessionID: targetID })
    } catch {}
  }
  const click = (handler: () => void) => (event: any) => {
    if (event?.button !== 0) return
    try {
      event?.stopPropagation?.()
    } catch {}
    handler()
  }
  const peerTarget = () => {
    if (role() === "brain") return hasBody() ? bodyID() : null
    if (role() === "body") return brainID()
    return null
  }

  const openPicker = async () => {
    const id = sessionID()
    if (!id || role() !== "brain" || disposed || !bindingKnown() || viewError()) return
    const token = epoch
    const request = ++pickerSeq
    const current = () => !disposed && token === epoch && request === pickerSeq && sessionID() === id && role() === "brain"
    const dir = directory()
    try {
      await (context.data?.location as any)?.sync?.({ directory: dir })
    } catch {}
    if (!current()) return
    const freshState = await rpcClient(context)
      .getBodyModelState({ sessionID: id }, { location: context.location })
      .catch(() => view()?.modelState ?? undefined)
    if (!current()) return
    if (freshState) {
      setView((previous) => {
        if (!previous || previous.role !== "brain" || previous.brainSessionID !== id) return previous
        return { ...previous, modelState: freshState }
      })
      toastIfRecovered(id, { ...(view() ?? EMPTY_VIEW), modelState: freshState })
    }
    let providers: RawProvider[] = []
    try {
      providers = (context.data?.location?.provider?.list?.({ directory: dir } as any) ?? []) as unknown as RawProvider[]
    } catch {}
    const options = bodyModelOptions(models(), providers, freshState?.defaultModel ?? null)
    if (options.length === 0) {
      if (current()) context.ui.toast.show({ message: BODY_MODEL_SET_FAILED, variant: "warning", sessionID: id })
      return
    }
    const pickerEffective = effectiveBodyModel(freshState ?? view()?.modelState ?? undefined)
    const selected = await context.ui.dialog.select({
      title: BODY_MODEL_DIALOG_TITLE,
      placeholder: BODY_MODEL_DIALOG_PLACEHOLDER,
      options,
      current: pickerEffective ? modelKey(pickerEffective.providerID, pickerEffective.modelID) : undefined,
    })
    if (!current() || selected === undefined) return
    const ref = parseModelKey(selected)
    if (!ref) return
    const rawModel = models().find((model) => model.providerID === ref.providerID && model.id === ref.modelID)
    const variantIDs = modelVariantIDs(rawModel)
    let variant: string | undefined
    if (variantIDs.length > 0) {
      const currentVariant =
        pickerEffective && pickerEffective.providerID === ref.providerID && pickerEffective.modelID === ref.modelID
          ? (pickerEffective.variant ?? BODY_VARIANT_DEFAULT_VALUE)
          : BODY_VARIANT_DEFAULT_VALUE
      const selectedVariant = await context.ui.dialog.select({
        title: bodyVariantDialogTitle(modelDisplayName(models(), ref) ?? ref.modelID),
        placeholder: BODY_VARIANT_DIALOG_PLACEHOLDER,
        options: bodyVariantOptions(variantIDs),
        current: currentVariant,
      })
      if (!current() || selectedVariant === undefined) return
      variant = selectedVariant === BODY_VARIANT_DEFAULT_VALUE ? undefined : selectedVariant
    }
    try {
      const result = await rpcClient(context).setBodyModel(
        { sessionID: id, providerID: ref.providerID, modelID: ref.modelID, ...(variant ? { variant } : {}) },
        { location: context.location },
      )
      if (!current()) return
      setView((previous) => {
        if (!previous || previous.role !== "brain" || previous.brainSessionID !== id || !previous.modelState) return previous
        const old = previous.modelState
        const bodyModel =
          old.bodyModel &&
          old.bodyModel.providerID === ref.providerID &&
          old.bodyModel.modelID === ref.modelID &&
          old.bodyModel.variant === result.choice.variant
            ? old.bodyModel
            : result.choice
        return { ...previous, modelState: { ...old, choice: result.choice, bodyModel } }
      })
      context.ui.toast.show({ message: bodyModelSetMessage(modelDisplayName(models(), ref) ?? ref.modelID), variant: "success", sessionID: id })
    } catch {
      if (current()) context.ui.toast.show({ message: BODY_MODEL_SET_FAILED, variant: "warning", sessionID: id })
    }
  }

  return (
    <Show when={footerParts()}>
      {(parts) => (
        <box flexDirection="row" flexShrink={0} alignItems="center">
          <box flexShrink={0} onMouseUp={click(() => navigateTo(peerTarget()))}>
            <text fg={statusColor()} wrapMode="none">{parts().peer}</text>
          </box>
          <Show when={parts().model !== undefined}>
            <text fg={muted()} wrapMode="none">{parts().separator ?? ""}</text>
            <box flexShrink={0} onMouseUp={click(() => { void openPicker() })}>
              <text fg={muted()} wrapMode="none">{parts().model}</text>
            </box>
          </Show>
        </box>
      )}
    </Show>
  )
}

function rpcClient(context: Context) {
  return context.client.rpc(BrainBodyRpc) as unknown as {
    getSessionView: (input: { sessionID: string }, options?: unknown) => Promise<ServerSessionView>
    getBodyModelState: (input: { sessionID: string }, options?: unknown) => Promise<BodyModelState>
    setBodyModel: (input: { sessionID: string; providerID: string; modelID: string; variant?: string }, options?: unknown) => Promise<{ choice: ModelRef }>
  }
}

function parseModelKey(key: string): ModelRef | undefined {
  const slash = key.indexOf("/")
  if (slash <= 0 || slash === key.length - 1) return undefined
  return { providerID: key.slice(0, slash), modelID: key.slice(slash + 1) }
}
