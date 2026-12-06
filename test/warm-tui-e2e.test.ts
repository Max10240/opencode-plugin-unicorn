import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createOpenCodeE2E } from "../packages/opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, prompt, showImage } from "../packages/opencode-plugin-show-img/test/e2e-utils.js"
import { commandIsListed } from "../packages/opencode-plugin-prompt-search/test/palette.js"
import { decryptEnvelope, parsePublicKey } from "../packages/opencode-plugin-sensitive-encrypt/src/crypto.js"
import { createTui, waitFor, type Tui } from "./tui-support.js"

setDefaultTimeout(180_000)

const MARKER = "WARM_TUI_NOTE_MARKER"
const SEARCH_MARKER = "WARM_TUI_SEARCH_MARKER"
const LONG_TITLE = "Session-Search-Warm"
const LONG_MARKER = "020"

let e2e: Awaited<ReturnType<typeof createOpenCodeE2E>>
let longSessionID: string
let imageFile: string
let encryptPrivateKey: string
let encryptPublicKey: string
let fixtureRoot: string

beforeAll(async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  fixtureRoot = await mkdtemp(path.join(os.tmpdir(), "unicorn-warm-tui-"))
  imageFile = path.join(fixtureRoot, "warm-image.png")
  await writeFile(imageFile, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"))

  const pluginPackage = path.resolve(import.meta.dir, "../packages/opencode-plugin-unicorn")
  const pluginOptions = {
    features: {
      recommendedOpencodeConfig: false,
      sendMessageAcrossSessions: false,
      imageGen: false,
      showImg: true,
      promptSearch: true,
      sessionSearch: true,
      notepad: true,
      sensitiveEncrypt: true,
      sensitiveProtection: true,
      nonBlocking: false,
    },
    promptSearch: { keybind: "f12", maxPrompts: 2_000 },
    sessionSearch: { keybind: "f11" },
    sensitiveEncrypt: { decrypt: true },
  }
  e2e = await createOpenCodeE2E({ plugin: "unicorn", pluginPackage, pluginOptions })
  encryptPublicKey = await readFile(path.join(e2e.configDirectory, "sensitive-encrypt", "encrypt-public.pem"), "utf8")
  encryptPrivateKey = await readFile(path.join(e2e.configDirectory, "sensitive-encrypt", "encrypt-private.pem"), "utf8")
  const tuiOptions = {
    ...pluginOptions,
    sensitiveEncrypt: { decrypt: true },
  }
  await writeFile(path.join(e2e.configDirectory, "cli.json"), `${JSON.stringify({
    session: { scrollbar: true, image_preview: false },
    prompt: { image_preview: false },
    keybinds: {
      "command.palette.show": "f10",
      "session.list": "f8",
      "session.message.user.next": "f6",
      "session.message.user.previous": "f7",
      "session.last": "f9",
    },
    plugins: [{ package: pluginPackage, options: tuiOptions }],
  }, null, 2)}\n`)

  const history = await createSession(e2e, "Prompt-History-Warm")
  for (let index = 1; index <= 8; index++) {
    await prompt(e2e, history, `history-candidate-${String(index).padStart(2, "0")} from another session`)
  }

  const seeded = await createSession(e2e, "Session-Search-Seed")
  await prompt(e2e, seeded, "SEED_SESSION_SEARCH")
  const original = (await api<any>(e2e, `/api/experimental/session/${seeded}/export`)).data
  const user = original.messages.find((message: any) => message.type === "user")
  const assistant = original.messages.find((message: any) => message.type === "assistant")
  const idle = original.messages.find((message: any) => message.type === "idle")
  const rootID = crypto.randomUUID().replaceAll("-", "")
  const messageID = (index: number) => `msg_00000000${String(index).padStart(6, "0")}${rootID}`
  const messages: any[] = []
  const start = Date.now() - 100_000
  for (let index = 0; index < 30; index++) {
    const mark = String(index).padStart(3, "0")
    messages.push({ ...user, id: messageID(index * 3), time: { created: start + index * 100 }, text: `USER-ANCHOR-${mark} ` + "user transcript line\n".repeat(4) })
    messages.push({ ...assistant, id: messageID(index * 3 + 1), time: { created: start + index * 100 + 1, completed: start + index * 100 + 2 }, content: [
      { type: "text", text: `AGENT-ANCHOR-${mark} ` + "agent transcript line\n".repeat(6) },
    ] })
    messages.push({ ...idle, id: messageID(index * 3 + 2), time: { created: start + index * 100 + 3 } })
  }
  const imported = await api<any>(e2e, "/api/experimental/session/import", {
    info: { ...original.info, id: `ses_warm_${rootID}`, title: LONG_TITLE },
    messages,
    location: { directory: e2e.workspace },
  })
  longSessionID = imported.data.id
})

afterAll(async () => {
  await e2e?.close()
  if (fixtureRoot) await rm(fixtureRoot, { recursive: true, force: true })
})

/**
 * Each test gets its own session and tmux TUI so no dialog, draft, or note can leak
 * into another test. Pass an existing session ID for the pre-seeded long session.
 */
async function openTui(title: string, existingSessionID?: string) {
  const sessionID = existingSessionID ?? (await createSession(e2e, title))
  const current = await createTui(e2e, sessionID, `warm-${crypto.randomUUID().slice(0, 8)}`)
  await current.waitFor(title, `TUI for ${title} did not start`)
  await waitFor(async () => {
    const pane = current.pane()
    if (pane.includes("Connect an integration")) {
      current.send(["Escape"])
      return false
    }
    return pane.includes("Compaction-E2e · GPT-5.6 Luna")
  }, `session agent and model did not settle for ${title}`, 30_000)
  // The integration dialog can render a tick after the model settles.
  await Bun.sleep(50)
  if (current.pane().includes("Connect an integration")) {
    current.send(["Escape"])
    await current.waitUntil(() => !current.pane().includes("Connect an integration"), "integration dialog did not close", 5_000)
  }
  return { tui: current, sessionID }
}

async function openPalette(current: Tui, query: string) {
  for (let attempt = 0; attempt < 5; attempt++) {
    current.send(["F10"])
    await Bun.sleep(50)
    // The palette keeps its previous filter between openings; start from an empty query.
    current.send(["C-u"])
    current.type(query)
    try {
      // Under parallel E2E load the palette keybind can register a beat later; retry rather
      // than burning a 30s timeout. Each attempt is bounded to 1s.
      await waitFor(async () => commandIsListed(current.pane(), query), `command is missing from the palette: ${query}`, 1_000)
      return
    } catch {
      current.send(["Escape"])
      await Bun.sleep(50)
    }
  }
  throw new Error(`command is missing from the palette: ${query}\n--- ${current.target} ---\n${current.pane()}`)
}

async function closePalette(current: Tui, query: string) {
  current.send(["Escape"])
  // A palette that is still open keeps the typed query on screen; that is the
  // reliable signal that Escape actually closed it (commandIsListed alone can
  // be false for queries with no results).
  await current.waitUntil(() => !commandIsListed(current.pane(), query) && !current.pane().includes(query), `command palette did not close: ${query}`)
}

async function openSlash(current: Tui, query: string, description: string) {
  current.type(query)
  await current.waitFor(description, `slash command is missing: ${query}`)
  current.send(["Enter"])
}

function clearComposer(current: Tui, length: number) {
  current.send(["-N", String(length), "BSpace"])
}

async function createNote(current: Tui, text: string) {
  await openPalette(current, "Open notepad")
  current.send(["Enter"])
  await current.waitFor("No notes in Current Session yet", "empty notepad did not open")
  await Bun.sleep(50)
  current.send(["Tab"])
  await Bun.sleep(50)
  current.type(text)
  current.send(["Enter"])
  await current.waitFor("session ·", "note was not scoped to the current session")
  await current.waitFor(text, "note text did not appear")
  await closeNotepad(current)
}

async function submitSearch(current: Tui, message: string) {
  for (let attempt = 0; attempt < 4; attempt++) {
    current.send(["Enter"])
    try {
      await current.waitUntil(() => !current.pane().includes("Search current session"), message, 2_000)
      return
    } catch (error) {
      if (attempt === 3) throw error
      await Bun.sleep(50)
    }
  }
}

async function pressUntil(current: Tui, key: string, text: string, message: string, timeout = 5_000) {
  for (let attempt = 0; attempt < 4; attempt++) {
    current.send([key])
    try {
      await current.waitFor(text, message, timeout)
      return
    } catch (error) {
      if (attempt === 3) throw error
      await Bun.sleep(50)
    }
  }
}

async function closeNotepad(current: Tui) {
  // Always send Escape. Returning early on a stale capture could leave the panel
  // open and break every later slash command in the same TUI.
  for (let attempt = 0; attempt < 5; attempt++) {
    current.send(["Escape"])
    try {
      await current.waitUntil(
        () => !current.pane().includes("Notepad") && !current.pane().includes("esc close"),
        "notepad did not close",
        1_000,
      )
      return
    } catch {}
  }
  await current.waitUntil(
    () => !current.pane().includes("Notepad") && !current.pane().includes("esc close"),
    "notepad did not close",
  )
}

test("searches previous prompts and inserts the selected draft", async () => {
  const { tui: current } = await openTui("Warm-Prompt-Search")
  try {
    current.send(["F12"])
    await current.waitFor("Search previous prompts", "prompt search dialog did not open")
    await Bun.sleep(50)
    current.type("history-candidate")
    await current.waitFor("history-candidate-08", "prompt search did not filter previous prompts")
    expect(current.pane()).toContain("1. prompt")
    expect(current.pane()).toContain("Preview")
    current.send(["F1"])
    await current.waitFor("close help", "prompt search help did not open")
    current.send(["F1"])
    await current.waitUntil(() => !current.pane().includes("close help"), "prompt search help did not close")
    current.send(["C-y"])
    await current.waitFor("Copied prompt", "prompt search copy did not report success")
    current.send(["M-y"])
    await current.waitFor("Copied prompt details", "prompt details copy did not report success")
    current.send(["Down", "Down"])
    current.send(["Enter"])
    await current.waitUntil(() => !current.pane().includes("Search previous prompts"), "prompt search dialog did not close after selection")
    await current.waitFor("history-candidate-06 from another session", "selected prompt was not inserted into the composer")
    clearComposer(current, "history-candidate-06 from another session".length)
    await current.waitUntil(() => !current.pane().includes("history-candidate-06"), "composer was not cleared")
  } finally {
    await current.close()
  }
})

test("creates, pins, sorts and copies a note through the real notepad panel", async () => {
  const { tui: current } = await openTui("Warm-Note-Create")
  try {
    await openPalette(current, "Open notepad")
    current.send(["Enter"])
    await current.waitFor("No notes in Current Session yet", "empty notepad did not open")
    await Bun.sleep(50)
    current.send(["Tab"])
    await Bun.sleep(50)
    current.type(MARKER)
    current.send(["Enter"])
    await current.waitFor("session ·", "note was not scoped to the current session")
    await current.waitFor(MARKER, "note text did not appear")
    await Bun.sleep(50)
    current.send(["C-p"])
    await current.waitFor("Note pinned", "note was not pinned")
    await current.waitFor("📌 " + MARKER, "pinned note marker did not appear")
    current.send(["C-s"])
    await current.waitFor("sort: created", "sort mode did not change")
    current.send(["C-y"])
    await current.waitFor("Copied note", "copy action did not report success")
    await closeNotepad(current)
  } finally {
    await current.close()
  }
})

test("keeps panel keys out of the composer and other dialogs", async () => {
  const { tui: current } = await openTui("Warm-Panel-Isolation")
  try {
    await createNote(current, MARKER)
    current.type("aedgc")
    await current.waitFor("aedgc", "prompt did not receive panel isolation keys")
    expect(current.pane()).not.toContain("New note")
    expect(current.pane()).not.toContain("Moved to")
    clearComposer(current, 5)
    await current.waitUntil(() => !current.pane().includes("aedgc"), "composer was not cleared")
    current.send(["F10"])
    await Bun.sleep(50)
    current.type("aedgc")
    expect(current.pane()).not.toContain("New note")
    expect(current.pane()).not.toContain("Moved to")
    await closePalette(current, "aedgc")
    await openPalette(current, "Open notepad")
    await closePalette(current, "Open notepad")
    await openSlash(current, "/notepad", "session, folder, and global notes")
    await current.waitFor(MARKER, "note did not persist after reopening")
    expect(current.pane()).toContain("session ·")
    await closeNotepad(current)
  } finally {
    await current.close()
  }
})

test("edits, cancels and deletes a persisted note", async () => {
  const { tui: current } = await openTui("Warm-Note-Edit")
  try {
    await createNote(current, MARKER)
    await openSlash(current, "/notepad", "session, folder, and global notes")
    await current.waitFor(MARKER, "note did not reopen for editing")
    await Bun.sleep(50)
    await pressUntil(current, "C-e", "f2 / ctrl+s save", "note editor did not reopen")
    await Bun.sleep(50)
    current.type(" EDITED")
    await current.waitFor(" EDITED", "edited text did not appear")
    current.send(["C-s"])
    // A quick Esc after saving must not close the notepad while the list refreshes.
    current.send(["Escape"])
    await current.waitFor("Notepad Current Session", "notepad did not return after saving")
    await current.waitFor("EDITED", "note edit was not saved")
    await Bun.sleep(50)
    await pressUntil(current, "C-e", "f2 / ctrl+s save", "note editor did not reopen for cancel")
    await Bun.sleep(50)
    current.send(["Escape"])
    await current.waitUntil(() => !current.pane().includes("f2 / ctrl+s save") && current.pane().includes(MARKER), "cancel did not return to the note list")
    await Bun.sleep(50)
    current.send(["C-d"])
    await current.waitFor("Press ctrl+d again", "delete confirmation did not open")
    current.send(["C-d"])
    await current.waitFor("No notes in Current Session yet", "note was not deleted")
    await Bun.sleep(50)
    await closeNotepad(current)
  } finally {
    await current.close()
  }
})

test("encrypts text through the panel and exposes the result shortcuts", async () => {
  const { tui: current } = await openTui("Warm-Encrypt")
  try {
    await openPalette(current, "Encrypt sensitive data")
    current.send(["Enter"])
    await current.waitFor("Encrypt sensitive data", "encryption panel did not open")
    await current.waitFor("Type any text to encrypt", "text mode is not the default")
    await current.waitUntil(
      () => !current.pane().includes("Ciphertext output"),
      "text mode still shows the output path field",
    )
    await Bun.sleep(50)
    current.type(SEARCH_MARKER)
    await current.waitFor("Masked", "encryption text was not masked")
    await current.waitUntil(
      () => current.pane().includes("*"),
      "masked placeholders did not appear",
    )
    current.send(["C-r"])
    await current.waitFor("Visible", "ctrl+r did not reveal the text")
    await current.waitFor(SEARCH_MARKER, "ctrl+r did not reveal the text")
    current.send(["Tab", "Right"])
    await current.waitFor("Key: Encrypt", "tab did not move from the text input to the key")
    current.send(["Enter"])
    await current.waitFor("Encrypted with key", "enter did not encrypt the text")
    expect(current.pane().replace(/[^A-Za-z0-9_-]+/g, "")).toContain(parsePublicKey(encryptPublicKey).kid)
    expect(current.pane()).not.toContain(SEARCH_MARKER)
    expect(current.pane()).not.toContain("Output:")
    const compact = current.pane().replace(/\s+/g, "")
    const ciphertextStart = compact.indexOf("ocsec1:")
    const ciphertextEnd = compact.indexOf("entercopy+close", ciphertextStart)
    expect(ciphertextStart).toBeGreaterThan(-1)
    expect(ciphertextEnd).toBeGreaterThan(ciphertextStart)
    const ciphertext = compact.slice(ciphertextStart, ciphertextEnd)
    expect(ciphertext).not.toContain(SEARCH_MARKER)
    expect(decryptEnvelope(ciphertext, encryptPrivateKey).toString("utf8")).toBe(SEARCH_MARKER)
    current.send(["c"])
    await current.waitFor("Copied ciphertext", "copying the ciphertext did not report success")
    expect(current.pane()).toContain("Encrypted with key")
    const copied = (current.pane().match(/Copied (?:output path|ciphertext)/g) ?? []).length
    current.send(["Enter"])
    await current.waitUntil(() => !current.pane().includes("Encrypted with key"), "enter did not copy and close the result dialog")
    current.type("cp")
    await Bun.sleep(50)
    expect((current.pane().match(/Copied (?:output path|ciphertext)/g) ?? []).length).toBeLessThanOrEqual(copied)
    clearComposer(current, 2)
  } finally {
    await current.close()
  }
})

test("searches the current session dialogue, toggles roles, copies and navigates", async () => {
  const { tui: current } = await openTui(LONG_TITLE, longSessionID)
  try {
    current.send(["F11"])
    await current.waitFor("Search current session", "session search dialog did not open")
    await current.waitFor("user only", "session search did not default to user messages")
    await Bun.sleep(50)
    await current.waitFor("User · message start", "session result metadata did not render")
    current.send(["F1"])
    await current.waitFor("close help", "session search help did not open")
    current.send(["F1"])
    await current.waitUntil(() => !current.pane().includes("close help"), "session search help did not close")
    current.type("AGENT-ANCHOR-02")
    await current.waitFor("No matching dialogue", "agent text leaked into the default user-only search")
    current.send(["C-t"])
    await current.waitFor("10/10 matches", "session search did not reveal agent messages")
    current.type("0")
    await current.waitFor("1/1 matches", "session search input stopped working after toggling roles")
    await submitSearch(current, "session search did not close after selecting the agent match")
    await current.waitUntil(() => current.pane().includes(`AGENT-ANCHOR-${LONG_MARKER}`), "session search did not navigate to the match")

    current.send(["F11"])
    await current.waitFor("Search current session", "session search did not reopen for multi-result navigation")
    await current.waitFor("user only", "session search did not reset to user messages")
    await Bun.sleep(50)
    current.type("USER-ANCHOR-02")
    await current.waitFor("10/10 matches", "multi-result search did not finish")
    current.send(["Down", "Down", "Down"])
    current.send(["C-y"])
    await current.waitFor("Copied user message", "copy shortcut did not report success")
    await current.waitUntil(() => current.pane().includes("Search current session"), "copy closed the session search dialog")
    await submitSearch(current, "session search did not close after selecting a copied result")
    await current.waitUntil(() => current.pane().includes("USER-ANCHOR-026"), "arrow selection did not navigate to a multi-result match")

    current.send(["F11"])
    await current.waitFor("Search current session", "session search did not reopen before the prompt-search coexistence check")
    await Bun.sleep(50)
    current.send(["F12"])
    await current.waitFor("Search previous prompts", "session search interfered with the prompt-search shortcut")
    current.type("history-candidate")
    await current.waitFor("history-candidate-08 from another session", "prompt search did not find its original history")
    current.send(["Escape"])
    await current.waitUntil(() => !current.pane().includes("Search previous prompts"), "prompt search dialog did not close")
  } finally {
    await current.close()
  }
})

test("shows and enlarges a server image without exposing it to the model", async () => {
  const { tui: current, sessionID } = await openTui("Warm-Image")
  try {
    const tool = await showImage(e2e, sessionID, imageFile)
    expect(tool.state.status).toBe("completed")
    await current.waitFor("Image preview: warm-image.png", "inline image preview did not appear")
    await current.waitFor("1 x 1", "image did not decode in the TUI")
    await current.waitFor("Enter/o enlarge", "image enlarge hint did not appear")
    // The keyboard hint is only active while the preview renderable has focus, and
    // the prompt reclaims focus automatically, so click the hint line to open it.
    const lines = current.pane().split("\n")
    const row = lines.findIndex((line) => line.includes("Enter/o enlarge"))
    expect(row).toBeGreaterThanOrEqual(0)
    const column = lines[row]!.indexOf("Enter/o enlarge") + 1
    current.send(["-l", `\x1b[<0;${column};${row + 1}M\x1b[<0;${column};${row + 1}m`])
    await current.waitFor("Esc to close", "image dialog did not enlarge")
    current.send(["Escape"])
    await current.waitUntil(() => !current.pane().includes("Esc to close"), "image dialog did not close")
    expect(JSON.stringify(e2e.proxy.requests)).not.toContain("iVBORw0KGgo")
  } finally {
    await current.close()
  }
})

test("indexes a queued prompt while its session is busy", async () => {
  const { tui: current } = await openTui("Warm-Queued-Prompt")
  try {
    const queueSession = await createSession(e2e, "Prompt-Queue-Warm")
    const releaseFile = path.join(e2e.workspace, "queue-release.marker")
    const queuedMarker = "QUEUED_PROMPT_MARKER_WARM"
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_QUEUE_BUSY", sequenceIndex: 0 },
      response: {
        toolCalls: [{
          id: "call_queue_wait",
          name: "shell",
          arguments: JSON.stringify({ command: `for i in {1..300}; do [ -f ${releaseFile} ] && break; sleep 0.1; done` }),
        }],
      },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_queue_wait" }, response: { content: "QUEUE_RELEASED" } })

    await api(e2e, `/api/session/${queueSession}/prompt`, { text: "E2E_QUEUE_BUSY", delivery: "queue" })
    await waitFor(
      async () => e2e.proxy.mock.getRequests().some((entry) => JSON.stringify(entry.body).includes("E2E_QUEUE_BUSY")),
      "queue target did not start its busy turn",
    )
    await api(e2e, `/api/session/${queueSession}/prompt`, { text: queuedMarker, delivery: "queue" })
    await waitFor(async () => {
      const inbox = await api<{ data: Array<Record<string, any>> }>(e2e, `/api/session/${queueSession}/inbox`)
      return inbox.data.some((item) => item.type === "user" && item.payload?.text === queuedMarker)
    }, "queued prompt did not stay pending in the inbox")

    current.send(["F12"])
    await current.waitFor("Search previous prompts", "prompt search did not open for the queued prompt")
    await Bun.sleep(50)
    current.type(queuedMarker)
    await current.waitFor(queuedMarker, "queued prompt was not indexed")
    current.send(["Escape"])
    await current.waitUntil(() => !current.pane().includes("Search previous prompts"), "prompt search did not close after the queued prompt check")

    await writeFile(releaseFile, "release")
    await waitFor(async () => {
      const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(e2e, `/api/experimental/session/${queueSession}/export`)
      return exported.data.messages.some((message) => message.type === "user" && message.text === queuedMarker)
    }, "queued prompt was not delivered after releasing the busy turn", 60_000)
  } finally {
    await current.close()
  }
})
