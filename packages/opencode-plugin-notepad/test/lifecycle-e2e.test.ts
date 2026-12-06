import { expect, setDefaultTimeout, test } from "bun:test"
import { Database } from "bun:sqlite"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, headers, prompt, waitFor } from "../../opencode-plugin-show-img/test/e2e-utils.js"

setDefaultTimeout(180_000)

const RPC = "max10240.notepad"
const PACKAGE_ROOT = path.resolve(import.meta.dir, "../../opencode-plugin-unicorn")
const GOAL_TEXT = "PARENT_ONLY_GOAL_TEXT"
const SESSION_NOTE = "SESSION_ONLY_NOTE_TEXT"

type E2E = Awaited<ReturnType<typeof createOpenCodeE2E>>

function query(e2e: E2E) {
  return `?location[directory]=${encodeURIComponent(e2e.workspace)}`
}

async function rpc<T>(e2e: E2E, method: string, input: unknown): Promise<T> {
  const response = await api<{ output?: T }>(e2e, `/api/rpc/${RPC}/${method}${query(e2e)}`, { input })
  return response.output as T
}

async function start() {
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: {
      features: {
        recommendedOpencodeConfig: false,
        sendMessageAcrossSessions: false,
        imageGen: false,
        notepad: true,
        showImg: false,
        promptSearch: false,
        sessionSearch: false,
        sensitiveEncrypt: false,
        sensitiveProtection: false,
        nonBlocking: false,
        infiniteLoop: false,
        delayedQueue: false,
        retry: false,
        recall: false,
        memories: false,
      },
    },
  })
  return e2e
}

function pluginStorage(e2e: E2E, suffix: string): unknown {
  const db = new Database(path.join(e2e.root, "opencode.db"), { readonly: true })
  try {
    const row = db
      .query("SELECT value FROM kv WHERE key LIKE ? ORDER BY time_updated DESC LIMIT 1")
      .get(`%${suffix}`) as { value: string } | null
    return row === null ? undefined : JSON.parse(row.value)
  } finally {
    db.close()
  }
}

function activeInstruction(e2e: E2E, sessionID: string, key: string): boolean {
  const db = new Database(path.join(e2e.root, "opencode.db"), { readonly: true })
  try {
    const row = db
      .query("SELECT removed FROM instruction_entry WHERE session_id = ? AND key = ?")
      .get(sessionID, key) as { removed?: unknown } | null
    return row != null && (row.removed === 0 || row.removed === false)
  } finally {
    db.close()
  }
}

async function deleteSession(e2e: E2E, sessionID: string) {
  const response = await fetch(`${e2e.baseURL}/api/session/${sessionID}`, { method: "DELETE", headers: headers() })
  if (!response.ok) throw new Error(`session delete failed: ${response.status} ${await response.text()}`)
}

test("forked child does not inherit the parent's notepad goal instruction", async () => {
  const e2e = await start()
  try {
    const parent = await createSession(e2e, "Notepad-Fork-Parent")
    await prompt(e2e, parent, "NOTEPAD_FORK_BASE")
    const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(
      e2e,
      `/api/experimental/session/${parent}/export`,
    )
    const boundary = exported.data.messages.find((message) => message.type === "user")?.id
    expect(boundary).toBeString()

    const note = (await rpc<{ note: { id: string } }>(e2e, "add", {
      text: GOAL_TEXT,
      scope: "session",
      directory: e2e.workspace,
      session: parent,
    })).note
    await rpc(e2e, "setGoal", { sessionID: parent, noteID: note.id, directory: e2e.workspace })

    const forked = await api<{ data: { id: string } }>(e2e, `/api/session/${parent}/fork`, { before: boundary })
    const child = forked.data.id
    await waitFor(
      async () => !activeInstruction(e2e, child, "notepad.goal"),
      "forked child kept the inherited notepad goal instruction",
      20_000,
    )
    await prompt(e2e, child, "NOTEPAD_FORK_PROBE")

    const probe = e2e.proxy.requests
      .filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("NOTEPAD_FORK_PROBE"))
      .at(-1)
    expect(probe).toBeDefined()
    const childPayload = JSON.stringify(probe!.messages)
    expect(childPayload).not.toContain(GOAL_TEXT)
    expect(childPayload).not.toContain("notepad.goal")

    await prompt(e2e, parent, "NOTEPAD_PARENT_PROBE")
    const parentProbe = e2e.proxy.requests
      .filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("NOTEPAD_PARENT_PROBE"))
      .at(-1)
    expect(JSON.stringify(parentProbe!.messages)).toContain(GOAL_TEXT)
  } finally {
    await e2e.close()
  }
})

test("deleting a session removes its session notes and goal", async () => {
  const e2e = await start()
  try {
    const sessionID = await createSession(e2e, "Notepad-Delete")
    // A first turn activates the location-scoped plugin before its RPC is reachable.
    await prompt(e2e, sessionID, "NOTEPAD_DELETE_BASE")
    const note = (await rpc<{ note: { id: string } }>(e2e, "add", {
      text: SESSION_NOTE,
      scope: "session",
      directory: e2e.workspace,
      session: sessionID,
    })).note
    await rpc(e2e, "setGoal", { sessionID, noteID: note.id, directory: e2e.workspace })

    expect(JSON.stringify(pluginStorage(e2e, "notes"))).toContain(SESSION_NOTE)
    expect(JSON.stringify(pluginStorage(e2e, "goals"))).toContain(sessionID)

    await deleteSession(e2e, sessionID)

    await waitFor(async () => {
      const notes = pluginStorage(e2e, "notes") as { notes?: Array<{ session?: string }> } | undefined
      const goals = pluginStorage(e2e, "goals") as { goals?: Record<string, unknown> } | undefined
      const sessionNotes = notes?.notes?.filter((item) => item.session === sessionID) ?? []
      return sessionNotes.length === 0 && goals?.goals?.[sessionID] === undefined
    }, "session deletion left notepad notes or a goal behind", 20_000)
  } finally {
    await e2e.close()
  }
})
