import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { navigationHost, rendererFrame, SessionNavigator, textOwnsBoundary, type NavigationHost } from "../src/navigation.js"

function fixture() {
  let session = "current"
  let loaded = false
  let loading = false
  let mounted = false
  let aligned = 0
  const calls: string[] = []
  const host: NavigationHost = {
    session: () => session, commands: () => ["session.first", "session.message.next", "session.line.up"],
    loaded: () => loaded, loading: () => loading, reverted: () => false,
    find: () => mounted ? { align() { aligned++ } } : undefined,
    frame: async (signal) => { signal.throwIfAborted(); await Promise.resolve() },
    dispatch(id) { calls.push(id); if (id === "session.first") { loaded = true; loading = false }; if (id === "session.message.next") mounted = true },
  }
  return { host, calls, aligned: () => aligned, mount: () => { mounted = true }, switchSession: () => { session = "other" } }
}

test("assistant text anchors do not accidentally land on a preceding reasoning/tool group", () => {
  expect(textOwnsBoundary({ id: "a", type: "assistant", content: [{ type: "text", text: "" }, { type: "text", text: "first visible" }] }, 1)).toBe(true)
  expect(textOwnsBoundary({ id: "a", type: "assistant", content: [{ type: "reasoning", text: "hidden thoughts" }, { type: "text", text: "answer" }] }, 0)).toBe(false)
  expect(textOwnsBoundary({ id: "a", type: "assistant", content: [{ type: "tool" }, { type: "text", text: "answer" }] }, 0)).toBe(false)
  expect(textOwnsBoundary({ id: "a", type: "assistant", content: [{ type: "text", text: "first" }, { type: "text", text: "second" }] }, 1)).toBe(false)
})

test("unloaded targets use a bounded number of host commands and clear the host cursor before alignment", async () => {
  const current = fixture()
  await new SessionNavigator(current.host).jump("current", { messageID: "old-agent-message" })
  expect(current.calls).toEqual(["session.first", "session.message.next", "session.line.up"])
  expect(current.aligned()).toBe(2)
})

test("already mounted targets clear an old host cursor without loading or walking all history", async () => {
  const current = fixture(); current.mount()
  await new SessionNavigator(current.host).jump("current", { messageID: "visible" })
  expect(current.calls).toEqual(["session.line.up"])
  expect(current.aligned()).toBe(2)
})

test("history loading extends the navigation deadline instead of failing a slow jump", async () => {
  let clock = 0
  let frames = 0
  let mounted = false
  let loaded = false
  const host: NavigationHost = {
    session: () => "current",
    commands: () => ["session.first", "session.message.next", "session.line.up"],
    dispatch(id) {
      if (id === "session.first") loaded = true
    },
    loaded: () => loaded,
    loading: () => frames < 10,
    reverted: () => false,
    frame: async () => {
      frames++
      clock++
      if (frames === 10) mounted = true
    },
    find: () => mounted ? { align() {} } : undefined,
  }
  await new SessionNavigator(host, () => {}, 10, () => clock).jump("current", { messageID: "m" })
})

test("forked message ids use transcript order for revert detection", () => {
  const message = (id: string) => ({ id, type: "user", text: id })
  const messages = [message("msg_fork_2"), message("msg_fork_9"), message("msg_fork_10"), message("msg_fork_100")]
  const context: any = {
    renderer: { root: { findDescendantById: () => undefined, getChildren: () => [] } },
    ui: { router: { current: () => ({ type: "session", sessionID: "s" }) } },
    data: {
      session: {
        get: () => ({ revert: { messageID: "msg_fork_10" } }),
        message: { list: () => messages, get: () => undefined, loading: () => false },
      },
    },
    keymap: { commands: () => [], dispatch() {} },
  }
  const host = navigationHost(context)
  expect(host.reverted("msg_fork_2")).toBe(false)
  expect(host.reverted("msg_fork_9")).toBe(false)
  expect(host.reverted("msg_fork_10")).toBe(true)
  expect(host.reverted("msg_fork_100")).toBe(true)
})

test("revert detection treats an unloaded target as older than a loaded boundary", () => {
  const context: any = {
    renderer: { root: { findDescendantById: () => undefined, getChildren: () => [] } },
    ui: { router: { current: () => ({ type: "session", sessionID: "s" }) } },
    data: {
      session: {
        get: () => ({ revert: { messageID: "msg_x" } }),
        message: { list: () => [{ id: "msg_x", type: "user", text: "boundary" }], get: () => undefined, loading: () => false },
      },
    },
    keymap: { commands: () => [], dispatch() {} },
  }
  const host = navigationHost(context)
  expect(host.reverted("msg_older")).toBe(false)
})

test("renderer navigation ignores hidden duplicate anchors and uses live scroll geometry", () => {
  let top = -1
  const scroll: any = { visible: true, isDestroyed: false, parent: null, scrollTop: 20, viewport: { y: 3, height: 30 }, stickyScroll: true, scrollTo(value: number) { top = value }, getChildren: () => [visible] }
  const hidden: any = { id: "target", visible: false, isDestroyed: false, height: 5, y: 200, parent: null, getChildren: () => [] }
  const visible: any = { id: "target", visible: true, isDestroyed: false, height: 5, y: 14, parent: scroll, getChildren: () => [] }
  const root: any = { id: "root", visible: true, isDestroyed: false, parent: null, findDescendantById: (id: string) => id === "target" ? hidden : undefined, getChildren: () => [hidden, scroll] }
  scroll.parent = root
  const context: any = { renderer: { root }, ui: { router: { current: () => ({ type: "session", sessionID: "s" }) } }, data: { session: { get: () => ({}), message: { get: () => ({ id: "target", type: "user" }) } } }, keymap: { commands: () => [], dispatch() {} } }
  const anchor = navigationHost(context).find({ messageID: "target" })
  expect(anchor).toBeDefined()
  anchor!.align()
  expect(top).toBe(31)
  expect(scroll.stickyScroll).toBe(false)
  scroll.visible = false
  expect(navigationHost(context).find({ messageID: "target" })).toBeUndefined()
})

test("session changes, reverted messages and unsupported hosts cannot jump to the wrong content", async () => {
  const current = fixture()
  current.host.frame = async () => current.switchSession()
  await expect(new SessionNavigator(current.host).jump("current", { messageID: "target" })).rejects.toThrow("Session changed")
  expect(current.aligned()).toBe(0)
  const reverted = fixture(); reverted.host.reverted = () => true
  await expect(new SessionNavigator(reverted.host).jump("current", { messageID: "target" })).rejects.toThrow("reverted")
  const unsupported = fixture(); unsupported.host.commands = () => []
  await expect(new SessionNavigator(unsupported.host).jump("current", { messageID: "target" })).rejects.toThrow("does not expose")
  expect(unsupported.calls).toEqual([])
})

test("cancellation and missing anchors settle instead of leaving navigation active", async () => {
  const current = fixture()
  current.host.frame = async (signal) => { await Promise.resolve(); signal.throwIfAborted() }
  let busy = false
  const navigator = new SessionNavigator(current.host, (value) => { busy = value })
  const pending = navigator.jump("current", { messageID: "target" })
  navigator.cancel()
  await expect(pending).rejects.toThrow()
  expect(busy).toBe(false)
  current.host.loaded = () => true; current.host.find = () => undefined
  await expect(new SessionNavigator(current.host, () => {}, 250).jump("current", { messageID: "missing" })).rejects.toThrow("history may have changed")
  expect(current.calls).toContain("session.line.up")
})

test("cancelling an in-flight host history load dispatches its cancel command only in the owning session", async () => {
  for (const switched of [false, true]) {
    const current = fixture()
    current.host.dispatch = (id) => { current.calls.push(id) }
    current.host.frame = async (signal) => { await Promise.resolve(); signal.throwIfAborted() }
    const navigator = new SessionNavigator(current.host)
    const pending = navigator.jump("current", { messageID: "older" })
    while (!current.calls.length) await Promise.resolve()
    if (switched) current.switchSession()
    navigator.cancel()
    await expect(pending).rejects.toThrow()
    expect(current.calls).toEqual(switched ? ["session.first"] : ["session.first", "session.line.up"])
  }
})

test("renderer layout listeners are cleaned on completion, abort and render failure", async () => {
  const events = new EventEmitter()
  const renderer = Object.assign(events, { root: { isDestroyed: false }, requestRender() { events.emit("frame") } })
  await rendererFrame(renderer as any, new AbortController().signal)
  expect(renderer.listenerCount("frame")).toBe(0)
  renderer.requestRender = () => {}
  const request = new AbortController()
  const waiting = rendererFrame(renderer as any, request.signal)
  request.abort()
  await expect(waiting).rejects.toThrow()
  expect(renderer.listenerCount("frame")).toBe(0)
  const active = new AbortController()
  const activeWait = rendererFrame(renderer as any, active.signal)
  for (let pass = 0; pass < 100 && renderer.listenerCount("frame") === 0; pass++) {
    await Promise.resolve()
    // rendererFrame registers its listener in a setTimeout(0) task; yield a full macrotask.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
  expect(renderer.listenerCount("frame")).toBe(1)
  active.abort()
  await expect(activeWait).rejects.toThrow()
  expect(renderer.listenerCount("frame")).toBe(0)
  renderer.requestRender = () => { throw new Error("renderer stopped") }
  await expect(rendererFrame(renderer as any, new AbortController().signal)).rejects.toThrow("renderer stopped")
  expect(renderer.listenerCount("frame")).toBe(0)
})

test("missing assistant part anchors fall back to the message for forced rendering", () => {
  const message = { id: "m", type: "assistant", content: [{ type: "text", text: "first" }, { type: "text", text: "second" }] }
  let top = -1
  const scroll: any = {
    visible: true, isDestroyed: false, parent: null, scrollTop: 20, viewport: { y: 3, height: 30 },
    stickyScroll: true, scrollTo(value: number) { top = value }, getChildren: () => [messageNode],
  }
  const messageNode: any = { id: "m", visible: true, isDestroyed: false, height: 5, y: 14, parent: scroll, getChildren: () => [] }
  const root: any = { visible: true, isDestroyed: false, parent: null, findDescendantById: (id: string) => id === "m" ? messageNode : undefined, getChildren: () => [scroll] }
  scroll.parent = root
  const context: any = {
    renderer: { root },
    ui: { router: { current: () => ({ type: "session", sessionID: "s" }) } },
    data: { session: { message: { get: () => message } } },
    keymap: { commands: () => [], dispatch() {} },
  }
  const anchor = navigationHost(context).find({ messageID: "m", ordinal: 1 })
  expect(anchor).toBeDefined()
  expect(anchor?.exact).toBe(false)
  anchor?.align()
  expect(top).toBe(31)
})

test("a fallback anchor is scrolled into view and then upgraded to the exact part", async () => {
  let frames = 0
  let aligns = 0
  const host: NavigationHost = {
    session: () => "current",
    commands: () => ["session.line.up"],
    dispatch() {},
    loaded: () => true,
    loading: () => false,
    reverted: () => false,
    frame: async () => { frames++ },
    find: () => frames >= 2
      ? { exact: true, align() { aligns++ } }
      : { exact: false, align() { aligns++ } },
  }
  await new SessionNavigator(host).jump("current", { messageID: "m", ordinal: 1 })
  expect(aligns).toBeGreaterThanOrEqual(2)
})

test("navigation fails cleanly when the exact part never renders", async () => {
  let busy = false
  const host: NavigationHost = {
    session: () => "current",
    commands: () => ["session.line.up"],
    dispatch() {},
    loaded: () => true,
    loading: () => false,
    reverted: () => false,
    frame: async () => {},
    find: () => ({ exact: false, align() {} }),
  }
  await expect(new SessionNavigator(host, (value) => { busy = value }, 250).jump("current", { messageID: "m", ordinal: 1 })).rejects.toThrow(
    "Could not render the exact text part",
  )
  expect(busy).toBe(false)
})

test("consecutive frame waits request rendering after the previous scheduler task settles", async () => {
  const events = new EventEmitter()
  let scheduled = false
  let frames = 0
  const renderer = Object.assign(events, { root: { isDestroyed: false }, requestRender() {
    if (scheduled) return
    scheduled = true
    setTimeout(async () => {
      frames++
      events.emit("frame")
      await Promise.resolve()
      scheduled = false
    }, 0)
  } })
  const request = new AbortController()
  await rendererFrame(renderer as any, request.signal)
  await rendererFrame(renderer as any, request.signal)
  expect(frames).toBe(2)
  expect(events.listenerCount("frame")).toBe(0)
})
