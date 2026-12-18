import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { Show, createEffect, createSignal, on } from "solid-js"
import {
  clickHeader,
  collectHeaders,
  headerAt,
  isExpanded,
  isLive,
  type MouseEventLike,
  type Renderer,
  type RenderNode,
} from "./disclosure.js"
import { collapseTranscriptEnabled } from "./options.js"

const MAX_COLLAPSE = 200
const SEED_INTERVAL_MS = 250

export default Plugin.define({
  id: "max10240.collapse-transcript.tui",
  setup(context) {
    if (!collapseTranscriptEnabled(context.options)) return
    return setupCollapseTranscript(context)
  },
})

/**
 * A bottom-right hint that collapses every expanded thought and tool group in the transcript.
 *
 * OpenCode keeps disclosure state inside the session render tree, so this tracks group headers the
 * user or the verbosity setting opened. A click records the header; collapsing invokes the same
 * mouse-up handler a real header click runs. Offscreen but still-mounted headers collapse too.
 */
export function setupCollapseTranscript(context: Context) {
  if (!collapseTranscriptEnabled(context.options)) return () => {}
  const candidate = context.renderer as unknown as Renderer | undefined
  if (!candidate?.root) {
    return () => {}
  }
  const renderer: Renderer = candidate
  type FrameHandle = { cancel(): void }
  const scheduleFrame = (callback: () => void): FrameHandle => {
    if (typeof renderer.requestAnimationFrame === "function") {
      const handle = renderer.requestAnimationFrame(callback)
      return { cancel: () => renderer.cancelAnimationFrame?.(handle) }
    }
    // OpenTUI 0.5 only emits "frame" to listeners and has no renderer-level frame scheduler.
    if (typeof renderer.on === "function" && typeof renderer.off === "function") {
      let active = true
      const listener = () => {
        if (!active) return
        active = false
        renderer.off?.("frame", listener)
        callback()
      }
      renderer.on("frame", listener)
      renderer.requestRender?.()
      return {
        cancel: () => {
          if (!active) return
          active = false
          renderer.off?.("frame", listener)
        },
      }
    }
    const handle = setTimeout(callback, 16)
    return { cancel: () => clearTimeout(handle) }
  }

  const [count, setCount] = createSignal(0)
  const [busy, setBusy] = createSignal(false)
  const tracked = new Set<RenderNode>()
  const destroyListeners = new Map<RenderNode, () => void>()
  let activeSessionID: string | undefined
  let disposed = false
  let pendingFrame: FrameHandle | undefined
  let trailingSeed: ReturnType<typeof setTimeout> | undefined
  let lastSeedAt = 0
  const seedTimers: ReturnType<typeof setTimeout>[] = []

  function watch(node: RenderNode) {
    if (destroyListeners.has(node)) return
    const onDestroyed = () => {
      destroyListeners.delete(node)
      tracked.delete(node)
      updateCount()
    }
    destroyListeners.set(node, onDestroyed)
    node.once?.("destroyed", onDestroyed)
  }

  function unwatch(node: RenderNode) {
    const listener = destroyListeners.get(node)
    if (!listener) return
    destroyListeners.delete(node)
    node.off?.("destroyed", listener)
  }

  function track(node: RenderNode) {
    tracked.add(node)
    watch(node)
  }

  function untrack(node: RenderNode) {
    tracked.delete(node)
    unwatch(node)
  }

  function clearTracked() {
    for (const node of [...tracked]) untrack(node)
  }

  const nextFrame = () =>
    new Promise<void>((resolve) => {
      if (disposed) return resolve()
      scheduleFrame(() => resolve())
    })

  function prune() {
    for (const node of tracked) {
      if (!isLive(node) || !isExpanded(node)) untrack(node)
    }
  }

  function updateCount() {
    prune()
    setCount(tracked.size)
  }

  /** Seed the mounted expanded groups and drop the ones that collapsed or unmounted. */
  function seed() {
    if (disposed) return
    lastSeedAt = Date.now()
    for (const header of collectHeaders(renderer.root)) {
      if (header.expanded) track(header.node)
    }
    updateCount()
  }

  /**
   * Re-seed on frames without walking the render tree on every frame. High verbosity mounts
   * groups and settles their layout asynchronously, possibly after the startup timers fired.
   */
  function requestSeed() {
    if (disposed || busy() || activeSessionID === undefined) return
    const elapsed = Date.now() - lastSeedAt
    if (elapsed >= SEED_INTERVAL_MS) {
      seed()
      return
    }
    if (trailingSeed !== undefined) return
    trailingSeed = setTimeout(() => {
      trailingSeed = undefined
      if (!disposed && !busy()) seed()
    }, SEED_INTERVAL_MS - elapsed)
  }

  function reconcile(node: RenderNode) {
    if (disposed) return
    if (isLive(node) && isExpanded(node)) track(node)
    else untrack(node)
    updateCount()
  }

  function schedule() {
    if (disposed || pendingFrame !== undefined) return
    pendingFrame = scheduleFrame(() => {
      pendingFrame = undefined
      if (disposed) return
      // The toggle lays out on the next frame; seed after it so parent heights are current.
      scheduleFrame(() => {
        if (!disposed) seed()
      })
    })
  }

  function activateSession(sessionID: string) {
    if (disposed) return
    if (activeSessionID !== sessionID) {
      activeSessionID = sessionID
      clearTracked()
      setCount(0)
      lastSeedAt = 0
      if (trailingSeed !== undefined) {
        clearTimeout(trailingSeed)
        trailingSeed = undefined
      }
    }
    // A remount re-enters the same session after its mounted rows may have been destroyed.
    schedule()
  }

  async function collapseAll(sessionID: string) {
    if (busy() || disposed || sessionID !== activeSessionID) return
    setBusy(true)
    try {
      for (let index = 0; index < MAX_COLLAPSE; index++) {
        if (disposed || sessionID !== activeSessionID) break
        prune()
        const target = [...tracked].find((node) => isExpanded(node))
        if (!target) break
        try {
          clickHeader(target)
        } catch {
          untrack(target)
        }
        await nextFrame()
        await nextFrame()
      }
    } finally {
      clearTracked()
      setCount(0)
      setBusy(false)
    }
  }

  let patched: ((target: RenderNode, event: MouseEventLike) => unknown) | undefined
  const originalSend = renderer.sendMouseEvent
  if (originalSend) {
    patched = function (target, event) {
      const isUp = event.type === "up" && event.button === 0
      const clicked = isUp ? headerAt(target) : undefined
      const result = originalSend.call(renderer, target, event)
      if (clicked) {
        // The toggle renders on the next frames; read the header's new state then. Ignore a
        // click that belonged to a session the user left before the layout settled.
        const session = activeSessionID
        scheduleFrame(() => {
          scheduleFrame(() => {
            if (session === activeSessionID) reconcile(clicked)
          })
        })
      }
      return result
    }
    renderer.sendMouseEvent = patched
  }

  function Hint(props: { sessionID: string }) {
    const [hover, setHover] = createSignal(false)

    createEffect(on(() => props.sessionID, (sessionID) => activateSession(sessionID)))

    return (
      <Show when={count() > 0}>
        <box width="100%" flexDirection="row" justifyContent="flex-end" flexShrink={0}>
          <box
            id="collapse-transcript-hint"
            paddingLeft={1}
            paddingRight={1}
            onMouseOver={() => setHover(true)}
            onMouseOut={() => setHover(false)}
            onMouseUp={(event) => {
              event.stopPropagation()
              void collapseAll(props.sessionID)
            }}
          >
            <text
              fg={
                hover()
                  ? context.theme.text.action.secondary.hovered
                  : context.theme.text.action.secondary.base
              }
              wrapMode="none"
            >
              {busy() ? "Collapsing…" : `Collapse all (${count()})`}
            </text>
          </box>
        </box>
      </Show>
    )
  }

  const stop = context.ui.slot({
    append: "session.composer.top",
    render: (input) => <Hint sessionID={input.sessionID} />,
  })

  // High verbosity opens groups after the first layout pass. Startup timers seed early rows;
  // the frame listener catches groups that mount or finish layout later while the session renders.
  const onFrame = () => requestSeed()
  renderer.on?.("frame", onFrame)
  seedTimers.push(setTimeout(schedule, 250))
  seedTimers.push(setTimeout(schedule, 1000))

  return () => {
    disposed = true
    for (const timer of seedTimers) clearTimeout(timer)
    if (pendingFrame !== undefined) pendingFrame.cancel()
    if (trailingSeed !== undefined) clearTimeout(trailingSeed)
    renderer.off?.("frame", onFrame)
    if (patched && renderer.sendMouseEvent === patched) renderer.sendMouseEvent = originalSend
    clearTracked()
    stop()
  }
}
