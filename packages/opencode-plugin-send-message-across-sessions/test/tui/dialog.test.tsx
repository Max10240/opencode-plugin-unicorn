/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { InputRenderable, type Renderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal } from "solid-js"
import type { JSX } from "solid-js"
import { SendMessageDialog } from "../../src/tui-dialog.js"
import { DEFAULT_KEYBIND, setupSendMessageTui } from "../../src/tui.js"

const theme = {
  text: { base: "#ffffff", muted: "#aaaaaa", formfield: { base: "#ffffff", focused: "#ffff00" }, feedback: { error: { base: "#ff0000" }, success: { base: "#00ff00" }, warning: { base: "#ffff00" } } },
  background: { base: "#111111", formfield: { base: "#222222", focused: "#333333" }, raised: { base: "#222222", high: "#444444" } },
  surface: () => theme,
}

function createHarness() {
  const now = Date.now()
  let clock = 0
  let nextID = 0
  let sessions: any[] = [
    { id: "ses_origin", title: "Origin secret", directory: "/work/current", status: "idle", createdAt: now - 500_000, updatedAt: now - 1_000 },
    { id: "ses_b", title: "Billing API", directory: "/work/api", status: "running", createdAt: now - 400_000, updatedAt: now - 60_000 },
    { id: "ses_a", title: "Fix auth flow", directory: "/work/web", status: "idle", createdAt: now - 300_000, updatedAt: now - 120_000 },
    { id: "ses_c", title: "Auth docs", directory: "/work/api", status: "idle", createdAt: now - 200_000, updatedAt: now - 300_000 },
    { id: "ses_d", title: "Old legacy billing", directory: "/work/legacy-billing", status: "idle", createdAt: now - 100_000, updatedAt: now - 900_000 },
  ]
  const calls = { create: [] as any[], rename: [] as any[], remove: [] as any[], release: [] as any[] }
  const toasts: any[] = []
  const inserted: string[] = []
  let composerFocus = 0
  const layers: Array<() => any> = []
  const models = [
    { id: "sonnet", providerID: "anthropic", name: "Claude Sonnet", cost: [{ input: 1 }] },
    { id: "gpt", providerID: "openai", name: "GPT Vision", cost: [{ input: 1 }] },
    { id: "deprecated", providerID: "openai", name: "Old Model", status: "deprecated" },
  ]
  const providers = [{ id: "anthropic", name: "Anthropic" }, { id: "openai", name: "OpenAI" }]
  const [open, setOpen] = createSignal(true)
  const rpc = {
    async snapshot() { return { sessions: sessions.map((session) => ({ ...session })) } },
    async createSession(input: any) {
      calls.create.push(input)
      const id = `ses_new_${++nextID}`
      const stamp = now + 1_000 + ++clock
      const session = { id, title: input.title.trim(), directory: input.directory, status: "idle", createdAt: stamp, updatedAt: stamp }
      sessions = [...sessions, session]
      return { ok: true, session }
    },
    async renameSession(input: any) {
      calls.rename.push(input)
      const session = sessions.find((item) => item.id === input.sessionID)
      if (!session) return { ok: false, error: "Not found" }
      const title = input.title.trim()
      if (!title) return { ok: false, error: "Title is required" }
      session.title = title
      return { ok: true, title }
    },
    async removeSession(input: any) {
      calls.remove.push(input)
      sessions = sessions.filter((item) => item.id !== input.sessionID)
      return { ok: true }
    },
    async releaseDialog(input: any) { calls.release.push(input); return { ok: true } },
  }
  const origin = () => sessions.find((item) => item.id === "ses_origin")
  const composer = {
    isDestroyed: false,
    insertText(text: string) { inserted.push(text) },
    focus() { composerFocus += 1 },
  }
  const context = {
    location: { directory: "/work/current" },
    theme,
    keymap: { layer(factory: () => any) { layers.push(factory) } },
    data: {
      listen() { return () => {} },
      session: { get(id: string) { const info = sessions.find((item) => item.id === id); return info ? { ...info, location: { directory: info.directory } } : undefined } },
      location: {
        default: () => ({ directory: "/work/current" }),
        sync: async () => {},
        model: { list: () => models },
        provider: { list: () => providers },
      },
    },
    client: {
      rpc: () => rpc,
      session: { get: async () => ({ ...origin(), location: { directory: origin()?.directory } }) },
    },
    ui: {
      model: { current: () => ({ providerID: "anthropic", modelID: "sonnet", variant: "high" }) },
      toast: { show(input: any) { toasts.push(input) } },
      dialog: { set() {}, clear() { setOpen(false) }, show() {} },
      router: { current: () => ({ type: "session", sessionID: "ses_origin" }) },
    },
  } as unknown as Context
  return { context, calls, toasts, inserted, composer, composerFocus: () => composerFocus, layers, open, sessions: () => sessions, rpc }
}

type Harness = ReturnType<typeof createHarness>

function command(harness: Harness, title: string) {
  const factory = harness.layers.at(-1)
  if (!factory) throw new Error("no keymap layer registered")
  const layer = factory()
  const selected = layer.commands.find((item: any) => item.title === title)
  if (!selected) throw new Error(`Missing command: ${title}`)
  return selected.run()
}

async function render(harness: Harness) {
  return testRender(() => (
    <box width="100%" height="100%">
      {harness.open() ? <SendMessageDialog context={harness.context} originSessionID="ses_origin" token="dialog-1" composer={harness.composer as any} /> : null}
    </box>
  ), { width: 120, height: 42 })
}

async function waitFor(app: Awaited<ReturnType<typeof render>>, check: () => boolean, message: string) {
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    await app.flush()
    if (check()) return
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
  throw new Error(`${message}\n${app.captureCharFrame()}`)
}

function collect<T extends Renderable>(root: Renderable, type: new (...args: any[]) => T, output: T[] = []): T[] {
  if (root instanceof type) output.push(root)
  for (const child of root.getChildren()) collect(child, type, output)
  return output
}

function inputOf(app: Awaited<ReturnType<typeof render>>) {
  const inputs = collect(app.renderer.root, InputRenderable)
  const input = inputs.at(-1)
  if (!input) throw new Error(`No input\n${app.captureCharFrame()}`)
  return input
}

test("registers the global Ctrl+Shift+S shortcut by default and allows changing or disabling it", () => {
  const make = (options: Record<string, unknown>) => {
    const layers: Array<() => any> = []
    const shown: any[] = []
    const composer = { insertText() {}, focus() {} } as any
    const context = {
      options,
      keymap: { layer(factory: () => any) { layers.push(factory) } },
      renderer: { currentFocusedEditor: composer },
      ui: {
        router: { current: () => ({ type: "session", sessionID: "ses_origin" }) },
        toast: { show() {} },
        dialog: { show(render: any, onClose: any) { shown.push({ render, onClose }) } },
      },
      client: { rpc: () => ({ releaseDialog: async () => ({ ok: true }) }) },
    } as unknown as Context
    setupSendMessageTui(context)
    const layer = layers.at(-1)!()
    return { command: layer.commands[0], shown }
  }
  const fallback = make({})
  expect(fallback.command.bind).toBe(DEFAULT_KEYBIND)
  expect(DEFAULT_KEYBIND).toBe("ctrl+shift+s")
  expect(fallback.command.title).toBe("Select target sessions")
  fallback.command.run()
  expect(fallback.shown).toHaveLength(1)
  expect(make({ keybind: "ctrl+shift+l" }).command.bind).toBe("ctrl+shift+l")
  expect(make({ keybind: false }).command.bind).toBe(false)
})

test("shows root peers newest first, exposes only modifier/navigation shortcuts, and closes on escape without side effects", async () => {
  const harness = createHarness()
  const app = await render(harness)
  try {
    await waitFor(app, () => app.captureCharFrame().includes("Billing API") && app.captureCharFrame().includes("Fix auth flow"), "sessions did not render")
    const frame = app.captureCharFrame()
    expect(frame).toContain("Select target sessions")
    expect(frame).not.toContain("Origin secret")
    expect(frame).not.toContain("Write a message")
    expect(frame.indexOf("Billing API")).toBeLessThan(frame.indexOf("Fix auth flow"))
    const layer = harness.layers.at(-1)!()
    expect(layer.mode).toBe("modal")
    for (const item of layer.commands) expect(item.bind).not.toMatch(/^(?:space|[a-z0-9])$/i)
    expect(layer.commands.map((item: any) => item.bind)).toEqual(expect.arrayContaining(["ctrl+n", "ctrl+r", "ctrl+d", "ctrl+enter"]))
    await command(harness, "Back or close")
    await waitFor(app, () => !harness.open(), "escape did not close")
    expect(harness.calls).toEqual({ create: [], rename: [], remove: [], release: [] })
    expect(harness.inserted).toEqual([])
  } finally { app.renderer.destroy() }
})

test("creates a required-title session, auto-selects it and inserts the template without sending", async () => {
  const harness = createHarness()
  const app = await render(harness)
  try {
    await waitFor(app, () => app.captureCharFrame().includes("Billing API"), "sessions did not render")
    command(harness, "New session")
    await waitFor(app, () => app.captureCharFrame().includes("Required session title") && app.captureCharFrame().includes("/work/current"), "create form did not open")
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("Title is required"), "empty title was not rejected")
    expect(harness.calls.create).toHaveLength(0)
    inputOf(app).value = "Release checklist"
    await waitFor(app, () => inputOf(app).value === "Release checklist", "title input did not accept text")
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("Release checklist") && app.captureCharFrame().includes("1 selected"), "created session did not appear selected")
    expect(harness.calls.create[0]).toMatchObject({
      dialog: "dialog-1", title: "Release checklist", directory: "/work/current", model: { providerID: "anthropic", modelID: "sonnet", variant: "high" },
    })
    const frame = app.captureCharFrame()
    expect(frame).toContain("── NEW ──")
    expect(frame.indexOf("Release checklist")).toBeLessThan(frame.indexOf("Billing API"))
    command(harness, "Insert target session IDs")
    await waitFor(app, () => !harness.open(), "Ctrl+Enter did not close the selector")
    expect(harness.inserted).toEqual(["Target Session ID(s): ses_new_1\n---\n"])
    expect(harness.composerFocus()).toBe(1)
    expect(harness.calls).toMatchObject({ rename: [], remove: [], release: [] })
  } finally { app.renderer.destroy() }
})

test("requires a selection to insert, deduplicates output order to the displayed list, and puts IDs on one line", async () => {
  const harness = createHarness()
  const app = await render(harness)
  try {
    await waitFor(app, () => app.captureCharFrame().includes("Billing API"), "sessions did not render")
    command(harness, "Insert target session IDs")
    await waitFor(app, () => app.captureCharFrame().includes("Select at least one session."), "empty selection was not rejected")
    expect(harness.open()).toBe(true)
    expect(harness.inserted).toEqual([])

    // Select the second row first, then the first row: output must still follow displayed order.
    command(harness, "Move down")
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("1 selected"), "Fix auth flow was not selected")
    command(harness, "Move up")
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("2 selected"), "Billing API was not selected")
    command(harness, "Insert target session IDs")
    await waitFor(app, () => !harness.open(), "Ctrl+Enter did not close after selection")
    expect(harness.inserted).toEqual(["Target Session ID(s): ses_b, ses_a\n---\n"])
  } finally { app.renderer.destroy() }
})

test("resets the highlight to the first visible session whenever the filter changes", async () => {
  const harness = createHarness()
  const app = await render(harness)
  try {
    await waitFor(app, () => app.captureCharFrame().includes("Billing API"), "sessions did not render")
    command(harness, "Move down")
    // Both rows stay visible, but the old highlighted second row must not stay selected.
    const filter = inputOf(app)
    filter.value = "i"
    await waitFor(app, () => app.captureCharFrame().includes("Billing API") && app.captureCharFrame().includes("Fix auth flow"), "filtered sessions did not render")
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("1 selected"), "highlighted row was not selected")
    command(harness, "Insert target session IDs")
    await waitFor(app, () => !harness.open(), "Ctrl+Enter did not close")
    expect(harness.inserted).toEqual(["Target Session ID(s): ses_b\n---\n"])
  } finally { app.renderer.destroy() }
})

test("renames and deletes only NEW sessions inline, keeps editing on invalid titles, and deletes on the second Ctrl+D", async () => {
  const harness = createHarness()
  const app = await render(harness)
  try {
    await waitFor(app, () => app.captureCharFrame().includes("Billing API"), "sessions did not render")
    command(harness, "Rename new session")
    await waitFor(app, () => app.captureCharFrame().includes("Only NEW sessions created in this dialog can be renamed"), "old rename was not rejected")
    command(harness, "Delete new session")
    await waitFor(app, () => app.captureCharFrame().includes("Only new sessions created in this dialog can be deleted"), "old delete was not rejected")
    expect(harness.calls.rename).toHaveLength(0)
    expect(harness.calls.remove).toHaveLength(0)

    command(harness, "New session")
    await waitFor(app, () => app.captureCharFrame().includes("Required session title"), "create form did not open")
    inputOf(app).value = "Draft title"
    await waitFor(app, () => inputOf(app).value === "Draft title", "title did not update")
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("1 selected") && app.captureCharFrame().includes("Draft title"), "new session missing")

    command(harness, "Rename new session")
    await waitFor(app, () => collect(app.renderer.root, InputRenderable).length >= 2, "rename input did not appear")
    const renameInput = inputOf(app)
    await waitFor(app, () => app.renderer.currentFocusedEditor === renameInput, "rename input did not receive keyboard focus")
    renameInput.value = "   "
    await app.flush()
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("Title is required"), "empty rename was not rejected")
    expect(harness.calls.rename).toHaveLength(0)
    renameInput.value = "Final title"
    await app.flush()
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("Final title") && collect(app.renderer.root, InputRenderable).length === 1, "rename did not save")
    expect(harness.calls.rename.at(-1)).toEqual({ dialog: "dialog-1", sessionID: "ses_new_1", title: "Final title" })
    expect(app.captureCharFrame()).toContain("1 selected")

    command(harness, "Delete new session")
    await waitFor(app, () => app.captureCharFrame().includes("ctrl+d again to delete"), "delete was not armed")
    command(harness, "Delete new session")
    await waitFor(app, () => !app.captureCharFrame().includes("Final title"), "second Ctrl+D did not delete")
    expect(harness.calls.remove).toEqual([{ dialog: "dialog-1", sessionID: "ses_new_1" }])
    expect(app.captureCharFrame()).toContain("0 selected")
  } finally { app.renderer.destroy() }
})

test("searches every historical directory by session title and changes the selected directory", async () => {
  const harness = createHarness()
  const app = await render(harness)
  try {
    await waitFor(app, () => app.captureCharFrame().includes("Billing API"), "sessions did not render")
    command(harness, "New session")
    await waitFor(app, () => app.captureCharFrame().includes("Required session title"), "create form did not open")
    command(harness, "Next field")
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("Choose working directory"), "directory picker did not open")
    expect(app.captureCharFrame()).toContain("Recent directories")
    const search = inputOf(app)
    search.value = "old legacy billing"
    await waitFor(app, () => app.captureCharFrame().includes("1 of 4 directories"), "directory title search did not update")
    expect(app.captureCharFrame()).toContain("/work/legacy-billing")
    expect(app.captureCharFrame()).not.toContain("/work/api")
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("Required session title") && app.captureCharFrame().includes("/work/legacy-billing"), "selected directory did not return to form")
    command(harness, "Next field")
    command(harness, "Next field")
    inputOf(app).value = "Legacy handoff"
    await waitFor(app, () => inputOf(app).value === "Legacy handoff", "title did not update")
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("Legacy handoff"), "creation from chosen directory failed")
    expect(harness.calls.create[0]).toMatchObject({ title: "Legacy handoff", directory: "/work/legacy-billing" })
  } finally { app.renderer.destroy() }
})

test("model picker is single-select with fuzzy provider/model search and defaults to the current model", async () => {
  const harness = createHarness()
  const app = await render(harness)
  try {
    await waitFor(app, () => app.captureCharFrame().includes("Billing API"), "sessions did not render")
    command(harness, "New session")
    await waitFor(app, () => app.captureCharFrame().includes("Claude Sonnet"), "default current model was not shown")
    command(harness, "Next field")
    command(harness, "Next field")
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("Choose model"), "model picker did not open")
    let frame = app.captureCharFrame()
    expect(frame).toContain("Claude Sonnet")
    expect(frame).toContain("GPT Vision")
    expect(frame).not.toContain("Old Model")
    const search = inputOf(app)
    search.value = "openai vision"
    await waitFor(app, () => app.captureCharFrame().includes("1 of 2 available models"), "model search did not update")
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("Required session title") && app.captureCharFrame().includes("GPT Vision"), "model selection did not return to form")
    command(harness, "Next field")
    inputOf(app).value = "Vision task"
    await waitFor(app, () => inputOf(app).value === "Vision task", "title did not update")
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("Vision task"), "create with chosen model failed")
    expect(harness.calls.create[0]).toMatchObject({ model: { providerID: "openai", modelID: "gpt" } })
    expect(harness.calls.create[0].model.variant).toBeUndefined()
  } finally { app.renderer.destroy() }
})

test("clicking a session row only moves the highlight and does not toggle its checkbox", async () => {
  const harness = createHarness()
  const app = await render(harness)
  try {
    await waitFor(app, () => app.captureCharFrame().includes("Billing API"), "sessions did not render")
    const row = app.renderer.root.findDescendantById("send-msg-session-ses_c")
    expect(row).toBeDefined()
    await app.mockMouse.click(row!.x + 1, row!.y)
    await app.flush()
    expect(app.captureCharFrame()).toContain("0 selected")
    expect(harness.inserted).toEqual([])

    // The clicked row is now highlighted, so Enter toggles it and Ctrl+Enter emits its ID.
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("1 selected"), "clicked row was not the highlighted row")
    command(harness, "Insert target session IDs")
    await waitFor(app, () => !harness.open(), "Ctrl+Enter did not close")
    expect(harness.inserted).toEqual(["Target Session ID(s): ses_c\n---\n"])
  } finally { app.renderer.destroy() }
})
