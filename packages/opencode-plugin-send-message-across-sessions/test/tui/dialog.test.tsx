/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { InputRenderable, type Renderable, TextareaRenderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal } from "solid-js"
import type { JSX } from "solid-js"
import { SendMessageDialog } from "../../src/tui-dialog.js"

const theme = {
  text: { base: "#ffffff", muted: "#aaaaaa", formfield: { base: "#ffffff", focused: "#ffff00" }, feedback: { error: { base: "#ff0000" }, success: { base: "#00ff00" }, warning: { base: "#ffff00" } } },
  background: { base: "#111111", formfield: { base: "#222222", focused: "#333333" }, raised: { base: "#222222", high: "#444444" } },
  surface: () => theme,
}

function createHarness(options: { failTargets?: Set<string>; sendThrows?: string } = {}) {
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
  const calls = { create: [] as any[], rename: [] as any[], remove: [] as any[], send: [] as any[], release: [] as any[] }
  const toasts: any[] = []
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
    async sendMessage(input: any) {
      calls.send.push(input)
      if (options.sendThrows) throw new Error(options.sendThrows)
      if (options.failTargets?.has(input.targetID)) return { ok: false, error: "Target offline" }
      const session = sessions.find((item) => item.id === input.targetID)
      if (session) session.updatedAt = Date.now() + 10_000
      return { ok: true }
    },
    async releaseDialog(input: any) { calls.release.push(input); return { ok: true } },
  }
  const origin = () => sessions.find((item) => item.id === "ses_origin")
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
      dialog: { set() {}, clear() { setOpen(false) }, show(render: () => JSX.Element) { void render } },
      router: { current: () => ({ type: "session", sessionID: "ses_origin" }) },
    },
  } as unknown as Context
  return { context, calls, toasts, layers, open, sessions: () => sessions, rpc, options }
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
      {harness.open() ? <SendMessageDialog context={harness.context} originSessionID="ses_origin" token="dialog-1" /> : null}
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

function textareaOf(app: Awaited<ReturnType<typeof render>>) {
  const area = collect(app.renderer.root, TextareaRenderable).find((item) => !(item instanceof InputRenderable))
  if (!area) throw new Error(`No textarea\n${app.captureCharFrame()}`)
  return area
}

function inputOf(app: Awaited<ReturnType<typeof render>>) {
  const inputs = collect(app.renderer.root, InputRenderable)
  const input = inputs.at(-1)
  if (!input) throw new Error(`No input\n${app.captureCharFrame()}`)
  return input
}

test("shows root peers newest first, exposes only modifier/navigation shortcuts, and closes on escape", async () => {
  const harness = createHarness()
  const app = await render(harness)
  try {
    await waitFor(app, () => app.captureCharFrame().includes("Billing API") && app.captureCharFrame().includes("Fix auth flow"), "sessions did not render")
    const frame = app.captureCharFrame()
    expect(frame).toContain("Send message to sessions")
    expect(frame).not.toContain("Origin secret")
    expect(frame.indexOf("Billing API")).toBeLessThan(frame.indexOf("Fix auth flow"))
    const layer = harness.layers.at(-1)!()
    expect(layer.mode).toBe("modal")
    for (const item of layer.commands) {
      expect(item.bind).not.toMatch(/^(?:[a-z0-9]|space)$/i)
    }
    expect(layer.commands.map((item: any) => item.bind)).toEqual(expect.arrayContaining(["ctrl+n", "ctrl+r", "ctrl+d", "ctrl+enter"]))
    await command(harness, "Back or close")
    await waitFor(app, () => !harness.open(), "escape did not close")
    expect(harness.calls.remove).toEqual([])
    expect(harness.calls.create).toEqual([])
  } finally { app.renderer.destroy() }
})

test("requires a title, creates with defaults, auto-selects and pins the new session, then sends through RPC", async () => {
  const harness = createHarness()
  const app = await render(harness)
  try {
    await waitFor(app, () => app.captureCharFrame().includes("Billing API"), "sessions did not render")
    command(harness, "New session")
    await waitFor(app, () => app.captureCharFrame().includes("New session") && app.captureCharFrame().includes("/work/current"), "create form did not open")
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("Title is required"), "empty title was not rejected")
    expect(harness.calls.create).toHaveLength(0)

    inputOf(app).value = "Release checklist"
    await waitFor(app, () => inputOf(app).value === "Release checklist", "title input did not accept text")
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("Release checklist") && app.captureCharFrame().includes("1 selected"), "created session did not appear selected")
    expect(harness.calls.create).toHaveLength(1)
    expect(harness.calls.create[0]).toMatchObject({
      dialog: "dialog-1",
      title: "Release checklist",
      directory: "/work/current",
      model: { providerID: "anthropic", modelID: "sonnet", variant: "high" },
    })
    const frame = app.captureCharFrame()
    expect(frame).toContain("── NEW ──")
    expect(frame.indexOf("Release checklist")).toBeLessThan(frame.indexOf("Billing API"))
    expect(frame).toContain("new")

    textareaOf(app).setText("Please review the branch")
    await waitFor(app, () => textareaOf(app).plainText === "Please review the branch", "message input did not update")
    command(harness, "Send message")
    await waitFor(app, () => !harness.open(), "successful send did not close the dialog")
    expect(harness.calls.send).toHaveLength(1)
    expect(harness.calls.send[0]).toMatchObject({ dialog: "dialog-1", senderID: "ses_origin", targetID: "ses_new_1", message: "Please review the branch" })
    expect(harness.toasts.at(-1)).toMatchObject({ variant: "success" })
  } finally { app.renderer.destroy() }
})

test("renames only NEW sessions inline, keeps editing on invalid/failed titles, and deletes only with two presses", async () => {
  const harness = createHarness()
  const app = await render(harness)
  try {
    await waitFor(app, () => app.captureCharFrame().includes("Billing API"), "sessions did not render")
    // Old sessions reject rename/delete without RPC.
    command(harness, "Next field")
    command(harness, "Rename new session")
    await waitFor(app, () => app.captureCharFrame().includes("Only NEW sessions created in this dialog can be renamed"), "old rename hint missing")
    expect(harness.calls.rename).toHaveLength(0)
    command(harness, "Delete new session")
    await waitFor(app, () => app.captureCharFrame().includes("Only new sessions created in this dialog can be deleted"), "old delete hint missing")
    expect(harness.calls.remove).toHaveLength(0)

    command(harness, "New session")
    await waitFor(app, () => app.captureCharFrame().includes("New session"), "create form did not open")
    inputOf(app).value = "Draft title"
    await waitFor(app, () => inputOf(app).value === "Draft title", "title did not update")
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("Draft title") && app.captureCharFrame().includes("1 selected"), "new session missing")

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
    expect(app.captureCharFrame()).toContain("new")

    command(harness, "Delete new session")
    await waitFor(app, () => app.captureCharFrame().includes("ctrl+d again to delete"), "delete was not armed")
    expect(harness.calls.remove).toHaveLength(0)
    command(harness, "Delete new session")
    await waitFor(app, () => !app.captureCharFrame().includes("Final title"), "second delete did not remove the row")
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
    await waitFor(app, () => app.captureCharFrame().includes("New session"), "create form did not open")
    command(harness, "Next field")
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("Choose working directory"), "directory picker did not open")
    let frame = app.captureCharFrame()
    expect(frame).toContain("Recent directories")
    expect(frame).toContain("/work/current")
    // Legacy dir is outside recent 10? With only four dirs it appears; search by old title still resolves it.
    const search = inputOf(app)
    search.value = "old legacy billing"
    await waitFor(app, () => app.captureCharFrame().includes("1 of 4 directories"), "directory search did not update")
    frame = app.captureCharFrame()
    expect(frame).toContain("/work/legacy-billing")
    expect(frame).not.toContain("/work/api")
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("New session") && app.captureCharFrame().includes("/work/legacy-billing"), "selected directory did not return to the form")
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
    await waitFor(app, () => app.captureCharFrame().includes("New session") && app.captureCharFrame().includes("GPT Vision"), "model selection did not return to the form")
    command(harness, "Next field")
    inputOf(app).value = "Vision task"
    await waitFor(app, () => inputOf(app).value === "Vision task", "title did not update")
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("Vision task"), "create with chosen model failed")
    expect(harness.calls.create[0]).toMatchObject({ model: { providerID: "openai", modelID: "gpt" } })
    expect(harness.calls.create[0].model.variant).toBeUndefined()
  } finally { app.renderer.destroy() }
})

test("partial send failure stays open, highlights failed target, releases successful new sessions, and retries only failures", async () => {
  const harness = createHarness({ failTargets: new Set(["ses_b"]) })
  const app = await render(harness)
  try {
    await waitFor(app, () => app.captureCharFrame().includes("Billing API"), "sessions did not render")
    // Select Billing API (highlighted first old row).
    command(harness, "Next field")
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("1 selected"), "old target was not selected")
    command(harness, "New session")
    await waitFor(app, () => app.captureCharFrame().includes("New session"), "create form did not open")
    inputOf(app).value = "New peer"
    await waitFor(app, () => inputOf(app).value === "New peer", "title did not update")
    command(harness, "Act")
    await waitFor(app, () => app.captureCharFrame().includes("New peer") && app.captureCharFrame().includes("2 selected"), "new session not selected")
    textareaOf(app).setText("Sync findings")
    await waitFor(app, () => textareaOf(app).plainText === "Sync findings", "message did not update")
    command(harness, "Send message")
    await waitFor(app, () => app.captureCharFrame().includes("Sent to 1 of 2") && app.captureCharFrame().includes("Target offline"), "partial failure was not shown")
    expect(harness.open()).toBe(true)
    expect(harness.calls.send.map((item: any) => item.targetID)).toEqual(["ses_b", "ses_new_1"])
    const frame = app.captureCharFrame()
    expect(frame).toContain("1 selected")
    expect(frame).not.toContain("── NEW ──")
    expect(frame).toContain("New peer")
    expect(frame).toContain("Target offline")

    // Retrying must only call the still-selected failed target.
    harness.options.failTargets?.clear()
    command(harness, "Send message")
    await waitFor(app, () => !harness.open(), "successful retry did not close")
    expect(harness.calls.send.map((item: any) => item.targetID)).toEqual(["ses_b", "ses_new_1", "ses_b"])
  } finally { app.renderer.destroy() }
})
