import { expect, setDefaultTimeout, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, headers, prompt, waitFor } from "../../opencode-plugin-show-img/test/e2e-utils.js"
import { seedConversation } from "../../../test/fixtures/conversation.js"

setDefaultTimeout(120_000)

function toolText(part: any): string {
  const items = (part?.state?.content ?? []) as Array<{ type?: string; text?: string }>
  const texts = items.filter((item) => item.type === "text" && typeof item.text === "string").map((item) => item.text as string)
  const actual = texts.filter((text) => !text.startsWith("<tool-repair>"))
  return (actual.length > 0 ? actual : texts).join("\n")
}

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="

function rpcURL(directory: string, method: string) {
  return `/api/rpc/max10240.memories/${method}?${new URLSearchParams({ "location[directory]": directory })}`
}

async function waitForRPC(e2e: Awaited<ReturnType<typeof createOpenCodeE2E>>, directory: string) {
  // The RPC registers while plugins activate. Wait for a deterministic response instead of
  // sleeping/retrying in the test body.
  await waitFor(async () => {
    const response = await fetch(`${e2e.baseURL}${rpcURL(directory, "list")}`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ input: { sessionID: "ses_rpc_ready", directory } }),
      signal: AbortSignal.timeout(30_000),
    })
    if (response.ok) return true
    return !(await response.text()).includes("rpc.unavailable")
  }, `memories RPC for ${directory} did not register`)
}

async function call<T>(e2e: Awaited<ReturnType<typeof createOpenCodeE2E>>, directory: string, method: string, input: Record<string, unknown>): Promise<T> {
  await waitForRPC(e2e, directory)
  const response = await fetch(`${e2e.baseURL}${rpcURL(directory, method)}`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ input }),
    signal: AbortSignal.timeout(30_000),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${method} failed: ${response.status} ${text}`)
  return JSON.parse(text) as T
}

async function compact(e2e: Awaited<ReturnType<typeof createOpenCodeE2E>>, sessionID: string) {
  await api(e2e, `/api/session/${sessionID}/compact`, {})
  await api(e2e, `/api/experimental/session/${sessionID}/wait`, {})
}

async function deleteSession(e2e: Awaited<ReturnType<typeof createOpenCodeE2E>>, sessionID: string) {
  const response = await fetch(`${e2e.baseURL}/api/session/${sessionID}`, { method: "DELETE", headers: headers() })
  if (!response.ok) throw new Error(`session delete failed: ${response.status} ${await response.text()}`)
}

test("memories panel RPC, instruction injection, and isolation across sessions and directories", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist"),
  })
  try {
    const other = path.join(e2e.workspace, "second-folder")
    await fs.mkdir(other, { recursive: true })
    const baseSession = await createSession(e2e, "Memories-E2E-Base")
    await prompt(e2e, baseSession, "MEMORIES_E2E_BASE")
    const base = (await api<any>(e2e, `/api/experimental/session/${baseSession}/export`)).data
    const user = base.messages.find((message: any) => message.type === "user")
    const assistant = base.messages.find((message: any) => message.type === "assistant")
    const idle = base.messages.find((message: any) => message.type === "idle")

    const seed = async (title: string, directory: string, marker: string) => {
      const root = crypto.randomUUID().replaceAll("-", "")
      const messages: any[] = []
      for (let index = 0; index < 60; index++) {
        const id = (n: number) => `msg_${String(n).padStart(6, "0")}${root}`
        const seq = index * 10 + 1
        messages.push({ ...user, id: id(seq), time: { created: 1000 + seq }, text: `${marker}_${index}` })
        messages.push({ ...assistant, id: id(seq + 1), time: { created: 1001 + seq, completed: 1002 + seq }, content: [
          { type: "text", text: `${marker}_AGENT_FIRST_${index}${marker === "MEM_A" && index === 2 ? "Y".repeat(70_000) : ""}` },
          {
            type: "tool",
            id: `call_${marker}_${index}`,
            name: "shell",
            state: {
              status: "completed",
              input: { command: `echo ${marker}_TOOL_INPUT_${index}` },
              content: [{ type: "text", text: `${marker}_TOOL_OUTPUT_${index}` }],
            },
            time: { created: 1001 + seq, completed: 1002 + seq },
          },
        ] })
        messages.push({ ...idle, id: id(seq + 2), time: { created: 1003 + seq } })
        messages.push({ ...assistant, id: id(seq + 3), time: { created: 1004 + seq, completed: 1005 + seq }, content: [
          { type: "text", text: `${marker}_AGENT_SECOND_${index}` },
        ] })
      }
      const created = await api<any>(e2e, "/api/experimental/session/import", {
        info: { ...base.info, id: `ses_${marker}`, title },
        messages,
        location: { directory },
      })
      return created.data.id as string
    }

    const first = await seed("Memories-A", e2e.workspace, "MEM_A")
    const second = await seed("Memories-B", other, "MEM_B")

    // Every message remains browsable after repeated compactions.
    for (let round = 0; round < 3; round++) {
      await api(e2e, `/api/session/${first}/compact`, {})
      await api(e2e, `/api/experimental/session/${first}/wait`, {})
    }
    const listed = await call<{ output: { turns: Array<{ seq: number; text: string }> } }>(e2e, e2e.workspace, "messages", { sessionID: first, directory: e2e.workspace })
    expect(listed.output.turns).toHaveLength(60)
    expect(listed.output.turns.some((turn) => turn.seq === 1 && turn.text === "MEM_A_0")).toBe(true)
    const foreignSeq = listed.output.turns.find((turn) => turn.seq !== 1 && turn.seq !== 5)?.seq
    expect(foreignSeq).toBeNumber()

    const added = await call<{ output: { entries: Array<{ id: string; seqs: number[] }> } }>(e2e, e2e.workspace, "add", { sessionID: first, directory: e2e.workspace, seqs: [1, 5] })
    expect(added.output.entries.map((entry) => entry.seqs)).toEqual([[1], [5]])
    const firstEntry = added.output.entries[0]
    await call(e2e, other, "add", { sessionID: second, directory: other, seqs: [21] })

    const preview = await call<{ output: { preview: { text: string; count: number; chars: number } } }>(e2e, e2e.workspace, "preview", { sessionID: first, directory: e2e.workspace })
    expect(preview.output.preview.count).toBe(2)
    expect(preview.output.preview.text).toContain("MEM_A_0")
    expect(preview.output.preview.text).toContain("AGENT: A1")
    expect(preview.output.preview.text).toContain("MEM_A_AGENT_FIRST_0")
    expect(preview.output.preview.text).toContain("[1 tool call]")
    expect(preview.output.preview.text).not.toContain("read_agent_reply_for_important_memory_only")
    expect(preview.output.preview.text).not.toContain("MEM_A_TOOL_INPUT_0")
    expect(preview.output.preview.text).not.toContain("MEM_A_TOOL_OUTPUT_0")
    expect(preview.output.preview.chars).toBeGreaterThan(0)
    const usage = await call<{ output: { memory: { count: number; chars: number } } }>(e2e, e2e.workspace, "usage", { sessionID: first, directory: e2e.workspace })
    expect(usage.output.memory).toEqual({ count: 2, chars: preview.output.preview.chars })

    // A long agent reply triggers the reference fallback: every agent reply is omitted, no memory is dropped.
    const longEntry = await call<{ output: { entries: Array<{ id: string }> } }>(e2e, e2e.workspace, "add", { sessionID: first, directory: e2e.workspace, seqs: [9] })
    const fallback = await call<{ output: { preview: { text: string; count: number; chars: number } } }>(e2e, e2e.workspace, "preview", { sessionID: first, directory: e2e.workspace })
    expect(fallback.output.preview.count).toBe(3)
    expect(fallback.output.preview.chars).toBeLessThanOrEqual(64 * 1024)
    expect(fallback.output.preview.text).not.toContain("MEM_A_AGENT_FIRST_0")
    expect(fallback.output.preview.text).not.toContain("Y".repeat(100))
    expect(fallback.output.preview.text).toContain("AGENT: A9")
    expect(fallback.output.preview.text).toContain("read_agent_reply_for_important_memory_only")
    await call(e2e, e2e.workspace, "remove", { sessionID: first, directory: e2e.workspace, id: longEntry.output.entries[0].id })

    await prompt(e2e, first, "MEMORIES_PROBE_A")
    await prompt(e2e, second, "MEMORIES_PROBE_B")
    const requests = e2e.proxy.requests
    const probeA = requests.filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("MEMORIES_PROBE_A")).at(-1)
    const probeB = requests.filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("MEMORIES_PROBE_B")).at(-1)
    expect(probeA).toBeDefined()
    expect(probeB).toBeDefined()
    const textA = JSON.stringify(probeA!.messages)
    const textB = JSON.stringify(probeB!.messages)
    expect(textA).toContain("Important memories")
    expect(textA).toContain("MEM_A_0")
    expect(textA).toContain("AGENT: A1")
    expect(textA).toContain("MEM_A_AGENT_FIRST_0")
    expect(textA).toContain("[1 tool call]")
    expect(textA).not.toContain("MEM_A_TOOL_INPUT_0")
    expect(textA).not.toContain("MEM_A_TOOL_OUTPUT_0")
    expect(textA).not.toContain("MEM_B_")
    expect(textB).toContain("Important memories")
    expect(textB).toContain("MEM_B_")
    expect(textB).not.toContain("MEM_A_0")

    // The shared A<seq> tool reads the full agent reply, including both fragments, after compaction.
    const detailCallID = "call_memories_agent_detail"
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "MEMORIES_TOOL_PROBE", sequenceIndex: 0 },
      response: { toolCalls: [{ id: detailCallID, name: "read_agent_reply_for_important_memory_only", arguments: JSON.stringify({ ids: ["A1"] }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: detailCallID }, response: { content: "MEMORIES_DETAIL_OK" } })
    await prompt(e2e, first, "MEMORIES_TOOL_PROBE")
    const detailExport = await api<any>(e2e, `/api/experimental/session/${first}/export`)
    const detailPart = detailExport.data.messages.flatMap((message: any) => message.content ?? []).find((part: any) => part.type === "tool" && part.id === detailCallID)
    expect(detailPart?.state.status).toBe("completed")
    expect(detailPart.state.content[0].text).toContain("is a Code Mode tool")
    const detailText = toolText(detailPart)
    const detailJSON = JSON.parse(detailText)
    expect(detailJSON.A1.events[0]).toEqual({ type: "text", text: "MEM_A_AGENT_FIRST_0" })
    const toolEvent = detailJSON.A1.events.find((event: any) => event.type === "tools")
    expect(toolEvent.calls[0]).toMatchObject({ id: "call_MEM_A_0", name: "shell" })
    expect(toolEvent.calls[0].state.status).toBe("completed")
    expect(toolEvent.calls[0].state.input).toEqual({ command: "echo MEM_A_TOOL_INPUT_0" })
    expect(toolEvent.calls[0].state.content).toEqual([{ type: "text", text: "MEM_A_TOOL_OUTPUT_0" }])
    expect(JSON.stringify(detailJSON)).toContain("MEM_A_AGENT_SECOND_0")

    // A valid A ID for a non-curated turn is still readable by ID in this session.
    const foreignCallID = "call_memories_foreign_detail"
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "MEMORIES_FOREIGN_DETAIL", sequenceIndex: 0 },
      response: { toolCalls: [{ id: foreignCallID, name: "read_agent_reply_for_important_memory_only", arguments: JSON.stringify({ ids: [`A${foreignSeq}`] }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: foreignCallID }, response: { content: "MEMORIES_FOREIGN_OK" } })
    await prompt(e2e, first, "MEMORIES_FOREIGN_DETAIL")
    const foreignExport = await api<any>(e2e, `/api/experimental/session/${first}/export`)
    const foreignPart = foreignExport.data.messages.flatMap((message: any) => message.content ?? []).find((part: any) => part.type === "tool" && part.id === foreignCallID)
    expect(foreignPart?.state.status).toBe("completed")
    expect(JSON.stringify(JSON.parse(toolText(foreignPart))[`A${foreignSeq}`])).toContain("MEM_A_AGENT")

    // The same A1 in another session resolves to that session's turn, not the first session's.
    const otherSessionCallID = "call_memories_other_session_detail"
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "MEMORIES_OTHER_SESSION_TOOL", sequenceIndex: 0 },
      response: { toolCalls: [{ id: otherSessionCallID, name: "read_agent_reply_for_important_memory_only", arguments: JSON.stringify({ ids: ["A1"] }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: otherSessionCallID }, response: { content: "MEMORIES_OTHER_SESSION_OK" } })
    await prompt(e2e, second, "MEMORIES_OTHER_SESSION_TOOL")
    const otherExport = await api<any>(e2e, `/api/experimental/session/${second}/export`)
    const otherPart = otherExport.data.messages.flatMap((message: any) => message.content ?? []).find((part: any) => part.type === "tool" && part.id === otherSessionCallID)
    expect(otherPart?.state.status).toBe("completed")
    const otherDetail = JSON.stringify(JSON.parse(toolText(otherPart)).A1)
    expect(otherDetail).toContain("MEM_B_AGENT_FIRST_0")
    expect(otherDetail).not.toContain("MEM_A_AGENT_FIRST_0")

    const wrong = await fetch(`${e2e.baseURL}${rpcURL(other, "list")}`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ input: { sessionID: first, directory: other } }),
    })
    expect(wrong.ok).toBe(false)
    expect(await wrong.text()).toContain("Session not in directory")

    for (const entry of added.output.entries) {
      await call(e2e, e2e.workspace, "remove", { sessionID: first, directory: e2e.workspace, id: entry.id })
    }
    expect((await call<{ output: { entries: unknown[] } }>(e2e, e2e.workspace, "list", { sessionID: first, directory: e2e.workspace })).output.entries).toEqual([])
    const otherEntries = await call<{ output: { entries: unknown[] } }>(e2e, other, "list", { sessionID: second, directory: other })
    expect(otherEntries.output.entries).toHaveLength(1)

    // A third session in the SAME directory must not see memories curated by the first one.
    const sibling = await createSession(e2e, "Memories-Sibling")
    await call(e2e, e2e.workspace, "add", { sessionID: first, directory: e2e.workspace, seqs: [1] })
    const siblingEntries = await call<{ output: { entries: unknown[] } }>(e2e, e2e.workspace, "list", { sessionID: sibling, directory: e2e.workspace })
    expect(siblingEntries.output.entries).toEqual([])

    // clear() completes the CRUD lifecycle and leaves other sessions untouched, even in the same directory.
    await call(e2e, e2e.workspace, "add", { sessionID: sibling, directory: e2e.workspace, seqs: [1] })
    await call(e2e, e2e.workspace, "clear", { sessionID: first, directory: e2e.workspace })
    expect((await call<{ output: { entries: unknown[] } }>(e2e, e2e.workspace, "list", { sessionID: first, directory: e2e.workspace })).output.entries).toEqual([])
    const siblingAfter = await call<{ output: { entries: unknown[] } }>(e2e, e2e.workspace, "list", { sessionID: sibling, directory: e2e.workspace })
    expect(siblingAfter.output.entries).toHaveLength(1)
    expect((await call<{ output: { entries: unknown[] } }>(e2e, other, "list", { sessionID: second, directory: other })).output.entries).toHaveLength(1)
  } finally {
    await e2e.close()
  }
})

test("forked child session does not inherit the parent's curated memories", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist"),
  })
  try {
    const baseSession = await createSession(e2e, "Memories-Fork-Base")
    await prompt(e2e, baseSession, "FORK_BASE")
    const base = (await api<any>(e2e, `/api/experimental/session/${baseSession}/export`)).data
    const user = base.messages.find((message: any) => message.type === "user")
    const assistant = base.messages.find((message: any) => message.type === "assistant")
    const imported = await api<any>(e2e, "/api/experimental/session/import", {
      info: { ...base.info, id: "ses_mem_fork_parent", title: "Fork-Parent" },
      messages: [
        { ...user, id: "msg_fork_1", time: { created: 1000 }, text: "PARENT_ONLY_MARK" },
        { ...assistant, id: "msg_fork_2", time: { created: 1001, completed: 1002 }, content: [{ type: "text", text: "PARENT_REPLY" }] },
      ],
      location: { directory: e2e.workspace },
    })
    const parent = imported.data.id
    await call(e2e, e2e.workspace, "add", {
      sessionID: parent, directory: e2e.workspace, seqs: [1],
    })
    const forked = await api<any>(e2e, `/api/session/${parent}/fork`, { before: "msg_fork_1" })
    const child = forked.data.id
    await prompt(e2e, child, "FORK_PROBE")
    const probe = e2e.proxy.requests
      .filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("FORK_PROBE"))
      .at(-1)
    expect(probe).toBeDefined()
    const text = JSON.stringify(probe!.messages)
    expect(text).not.toContain("PARENT_ONLY_MARK")
    expect(text).not.toContain("PARENT_REPLY")
  } finally {
    await e2e.close()
  }
})

test("session deletion removes curated state, instruction, and cached images", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist"),
  })
  try {
    const baseSession = await createSession(e2e, "Memories-Delete-Base")
    await prompt(e2e, baseSession, "MEMORIES_DELETE_BASE")
    const base = (await api<any>(e2e, `/api/experimental/session/${baseSession}/export`)).data
    const user = base.messages.find((message: any) => message.type === "user")
    const assistant = base.messages.find((message: any) => message.type === "assistant")
    const imported = await api<any>(e2e, "/api/experimental/session/import", {
      info: { ...base.info, id: "ses_mem_delete", title: "Memories-Delete" },
      messages: [
        {
          ...user,
          id: "msg_mem_delete_1",
          time: { created: 1000 },
          text: "DELETE_MEMORY_USER",
          files: [{ data: PNG, mime: "image/png", name: "delete.png", source: { type: "inline" } }],
        },
        { ...assistant, id: "msg_mem_delete_2", time: { created: 1001, completed: 1002 }, content: [{ type: "text", text: "DELETE_MEMORY_AGENT" }] },
      ],
      location: { directory: e2e.workspace },
    })
    const sessionID = imported.data.id
    await call(e2e, e2e.workspace, "add", { sessionID, directory: e2e.workspace, seqs: [1] })
    await call(e2e, e2e.workspace, "preview", { sessionID, directory: e2e.workspace })
    const callID = "call_mem_delete_image"
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "MEMORIES_DELETE_IMAGE_TOOL", sequenceIndex: 0 },
      response: { toolCalls: [{ id: callID, name: "recover_image_for_important_memory_only", arguments: JSON.stringify({ ids: ["U1.0"] }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: callID }, response: { content: "MEMORIES_DELETE_IMAGE_OK" } })
    await prompt(e2e, sessionID, "MEMORIES_DELETE_IMAGE_TOOL")
    const exported = await api<any>(e2e, `/api/experimental/session/${sessionID}/export`)
    const part = exported.data.messages.flatMap((message: any) => message.content ?? []).find((item: any) => item.type === "tool" && item.id === callID)
    expect(part?.state.status).toBe("completed")
    const paths = JSON.parse(toolText(part))
    expect(typeof paths["U1.0"]).toBe("string")
    const imageDirectory = path.dirname(paths["U1.0"])
    expect(existsSync(imageDirectory)).toBe(true)

    const sqlite = new Database(path.join(e2e.root, "opencode.db"))
    let stateKey: string | undefined
    try {
      const rows = sqlite.prepare("SELECT key, value FROM kv WHERE key LIKE '%memories:%'").all() as Array<{ key: string; value: string }>
      stateKey = rows.find((row) => row.key.includes(sessionID))?.key
    } finally {
      sqlite.close()
    }
    expect(stateKey).toBeString()

    await deleteSession(e2e, sessionID)
    await waitFor(async () => {
      const db = new Database(path.join(e2e.root, "opencode.db"))
      try {
        const row = db.prepare("SELECT removed FROM instruction_entry WHERE session_id = ? AND key = 'memories.important'").get(sessionID) as { removed?: unknown } | null
        return row == null || row.removed === 1 || row.removed === true
      } finally {
        db.close()
      }
    }, "session deletion did not remove the memories instruction")
    await waitFor(async () => {
      const db = new Database(path.join(e2e.root, "opencode.db"))
      try {
        return db.prepare("SELECT key FROM kv WHERE key = ?").get(stateKey!) == null
      } finally {
        db.close()
      }
    }, "session deletion did not remove the memories state")
    await waitFor(async () => !existsSync(imageDirectory), "session deletion did not remove cached images")
  } finally {
    await e2e.close()
  }
})

test("revert across a completed compaction keeps surviving curated turns", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist"),
  })
  try {
    const baseSession = await createSession(e2e, "Memories-Cross-Revert-Base")
    await prompt(e2e, baseSession, "CROSS_REVERT_BASE")
    const base = (await api<any>(e2e, `/api/experimental/session/${baseSession}/export`)).data
    const user = base.messages.find((message: any) => message.type === "user")
    const assistant = base.messages.find((message: any) => message.type === "assistant")
    const imported = await api<any>(e2e, "/api/experimental/session/import", {
      info: { ...base.info, id: "ses_mem_cross_revert", title: "Memories-Cross-Revert" },
      messages: [
        { ...user, id: "msg_cross_1", time: { created: 1000 }, text: "CROSS_U1" },
        { ...assistant, id: "msg_cross_2", time: { created: 1001, completed: 1002 }, content: [{ type: "text", text: "CROSS_A1" }] },
        { ...user, id: "msg_cross_3", time: { created: 1003 }, text: "CROSS_U2" },
        { ...assistant, id: "msg_cross_4", time: { created: 1004, completed: 1005 }, content: [{ type: "text", text: "CROSS_A2" }] },
        { ...user, id: "msg_cross_5", time: { created: 1005 }, text: "CROSS_U3" },
        { ...assistant, id: "msg_cross_6", time: { created: 1006, completed: 1007 }, content: [{ type: "text", text: "CROSS_A3" }] },
      ],
      location: { directory: e2e.workspace },
    })
    const sessionID = imported.data.id
    await compact(e2e, sessionID)
    await call(e2e, e2e.workspace, "add", { sessionID, directory: e2e.workspace, seqs: [1] })
    const before = await call<{ output: { preview: { text: string } } }>(e2e, e2e.workspace, "preview", { sessionID, directory: e2e.workspace })
    expect(before.output.preview.text).toContain("CROSS_U1")
    expect(before.output.preview.text).toContain("AGENT: A1")

    // Revert to the last turn before the compaction: the compaction is removed but U1 survives.
    await api(e2e, `/api/session/${sessionID}/revert/stage`, { messageID: "msg_cross_3" })
    await api(e2e, `/api/session/${sessionID}/revert/commit`, {})
    await waitFor(async () => {
      const preview = await call<{ output: { preview: { text: string } } }>(e2e, e2e.workspace, "preview", { sessionID, directory: e2e.workspace })
      return preview.output.preview.text.includes("CROSS_U1")
        && preview.output.preview.text.includes("AGENT: A1")
        && !preview.output.preview.text.includes("CROSS_U3")
    }, "revert across the compaction did not rebuild the surviving memory")
    const state = await call<{ output: { entries: Array<{ seqs: number[] }> } }>(e2e, e2e.workspace, "list", { sessionID, directory: e2e.workspace })
    expect(state.output.entries.map((entry) => entry.seqs)).toEqual([[1]])

    // Reverting past the curated turn removes the memory and its instruction.
    await api(e2e, `/api/session/${sessionID}/revert/stage`, { messageID: "msg_cross_1" })
    await api(e2e, `/api/session/${sessionID}/revert/commit`, {})
    await waitFor(async () => {
      const entries = await call<{ output: { entries: unknown[] } }>(e2e, e2e.workspace, "list", { sessionID, directory: e2e.workspace })
      return entries.output.entries.length === 0
    }, "revert past the curated turn did not remove the memory")
    const entries = await api<{ data: Array<{ key: string }> }>(e2e, `/api/experimental/session/${sessionID}/instructions/entries`)
    expect(entries.data.some((entry) => entry.key === "memories.important")).toBe(false)
  } finally {
    await e2e.close()
  }
})

test("revert prunes curated turns whose user messages were removed", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist"),
  })
  try {
    const baseSession = await createSession(e2e, "Memories-Revert-Base")
    await prompt(e2e, baseSession, "MEMORIES_REVERT_BASE")
    const base = (await api<any>(e2e, `/api/experimental/session/${baseSession}/export`)).data
    const user = base.messages.find((message: any) => message.type === "user")
    const assistant = base.messages.find((message: any) => message.type === "assistant")
    const imported = await api<any>(e2e, "/api/experimental/session/import", {
      info: { ...base.info, id: "ses_mem_revert", title: "Memories-Revert" },
      messages: [
        { ...user, id: "msg_mem_revert_1", time: { created: 1000 }, text: "MEMORY_REVERT_ME" },
        { ...assistant, id: "msg_mem_revert_2", time: { created: 1001, completed: 1002 }, content: [{ type: "text", text: "MEMORY_REVERT_AGENT" }] },
        { ...user, id: "msg_mem_revert_3", time: { created: 1003 }, text: "MEMORY_REVERT_SURVIVES" },
        { ...assistant, id: "msg_mem_revert_4", time: { created: 1004, completed: 1005 }, content: [{ type: "text", text: "MEMORY_SURVIVES_AGENT" }] },
      ],
      location: { directory: e2e.workspace },
    })
    const sessionID = imported.data.id
    await call(e2e, e2e.workspace, "add", { sessionID, directory: e2e.workspace, seqs: [1, 3] })
    const preview = await call<{ output: { preview: { text: string } } }>(e2e, e2e.workspace, "preview", { sessionID, directory: e2e.workspace })
    expect(preview.output.preview.text).toContain("MEMORY_REVERT_ME")
    expect(preview.output.preview.text).toContain("AGENT: A1")

    // Revert past the second turn: the entry must stay but drop U3/A3, keeping U1/A1.
    await api(e2e, `/api/session/${sessionID}/revert/stage`, { messageID: "msg_mem_revert_3" })
    await api(e2e, `/api/session/${sessionID}/revert/commit`, {})
    await waitFor(async () => {
      const state = await call<{ output: { entries: Array<{ seqs: number[] }> } }>(e2e, e2e.workspace, "list", { sessionID, directory: e2e.workspace })
      return state.output.entries.length === 1 && state.output.entries[0].seqs.length === 1 && state.output.entries[0].seqs[0] === 1
    }, "revert did not trim the curated turn list")
    const partial = await call<{ output: { preview: { text: string } } }>(e2e, e2e.workspace, "preview", { sessionID, directory: e2e.workspace })
    expect(partial.output.preview.text).toContain("MEMORY_REVERT_ME")
    expect(partial.output.preview.text).toContain("AGENT: A1")
    expect(partial.output.preview.text).not.toContain("MEMORY_REVERT_SURVIVES")

    // Revert past the first turn: the memory and instruction are both removed.
    await api(e2e, `/api/session/${sessionID}/revert/stage`, { messageID: "msg_mem_revert_1" })
    await api(e2e, `/api/session/${sessionID}/revert/commit`, {})
    await waitFor(async () => {
      const state = await call<{ output: { entries: unknown[] } }>(e2e, e2e.workspace, "list", { sessionID, directory: e2e.workspace })
      return state.output.entries.length === 0
    }, "revert did not prune the curated memory")
    const entries = await api<{ data: Array<{ key: string }> }>(e2e, `/api/experimental/session/${sessionID}/instructions/entries`)
    expect(entries.data.some((entry) => entry.key === "memories.important")).toBe(false)
  } finally {
    await e2e.close()
  }
})

test("two OpenCode instances with different databases do not share memories", async () => {
  const first = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist"),
  })
  const second = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist"),
  })
  try {
    const firstSession = await createSession(first, "Instance-First")
    await prompt(first, firstSession, "INSTANCE_FIRST")
    const firstBase = (await api<any>(first, `/api/experimental/session/${firstSession}/export`)).data
    const user = firstBase.messages.find((message: any) => message.type === "user")
    const imported = await api<any>(first, "/api/experimental/session/import", {
      info: { ...firstBase.info, id: "ses_instance_first", title: "Instance-First-Data" },
      messages: [{ ...user, id: "msg_instance_1", time: { created: 1000 }, text: "INSTANCE_A_MARK" }],
      location: { directory: first.workspace },
    })
    await call(first, first.workspace, "add", {
      sessionID: imported.data.id, directory: first.workspace, seqs: [1],
    })

    const secondSession = await createSession(second, "Instance-Second")
    await prompt(second, secondSession, "INSTANCE_SECOND_PROBE")
    const probe = second.proxy.requests
      .filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("INSTANCE_SECOND_PROBE"))
      .at(-1)
    expect(probe).toBeDefined()
    const text = JSON.stringify(probe!.messages)
    expect(text).not.toContain("INSTANCE_A_MARK")
  } finally {
    await first.close()
    await second.close()
  }
})

test("curated memories and their instruction survive a server restart", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist"),
  })
  try {
    const baseSession = await createSession(e2e, "Memories-Restart-Base")
    await prompt(e2e, baseSession, "MEMORIES_RESTART_BASE")
    const base = (await api<any>(e2e, `/api/experimental/session/${baseSession}/export`)).data
    const user = base.messages.find((message: any) => message.type === "user")
    const assistant = base.messages.find((message: any) => message.type === "assistant")
    const imported = await api<any>(e2e, "/api/experimental/session/import", {
      info: { ...base.info, id: "ses_mem_restart", title: "Memories-Restart" },
      messages: [
        { ...user, id: "msg_mem_restart_1", time: { created: 1000 }, text: "RESTART_MEMORY_USER" },
        { ...assistant, id: "msg_mem_restart_2", time: { created: 1001, completed: 1002 }, content: [{ type: "text", text: "RESTART_MEMORY_AGENT" }] },
      ],
      location: { directory: e2e.workspace },
    })
    const sessionID = imported.data.id
    await call(e2e, e2e.workspace, "add", { sessionID, directory: e2e.workspace, seqs: [1] })
    const before = await call<{ output: { preview: { text: string } } }>(e2e, e2e.workspace, "preview", { sessionID, directory: e2e.workspace })
    expect(before.output.preview.text).toContain("RESTART_MEMORY_USER")
    expect(before.output.preview.text).toContain("AGENT: A1")

    await e2e.restart()
    await prompt(e2e, sessionID, "MEMORIES_RESTART_PROBE")
    const after = await call<{ output: { preview: { text: string } } }>(e2e, e2e.workspace, "preview", { sessionID, directory: e2e.workspace })
    expect(after.output.preview.text).toContain("RESTART_MEMORY_USER")
    expect(after.output.preview.text).toContain("AGENT: A1")
    const state = await call<{ output: { entries: Array<{ seqs: number[] }> } }>(e2e, e2e.workspace, "list", { sessionID, directory: e2e.workspace })
    expect(state.output.entries.map((entry) => entry.seqs)).toEqual([[1]])
  } finally {
    await e2e.close()
  }
})

test("memories instruction format is migrated once after upgrade", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist"),
  })
  try {
    const baseSession = await createSession(e2e, "Memories-Migrate-Base")
    await prompt(e2e, baseSession, "MEMORIES_MIGRATE_BASE")
    const base = (await api<any>(e2e, `/api/experimental/session/${baseSession}/export`)).data
    const user = base.messages.find((message: any) => message.type === "user")
    const assistant = base.messages.find((message: any) => message.type === "assistant")
    const imported = await api<any>(e2e, "/api/experimental/session/import", {
      info: { ...base.info, id: "ses_mem_migrate", title: "Memories-Migrate" },
      messages: [
        { ...user, id: "msg_mem_migrate_1", time: { created: 1000 }, text: "MEMORY_MIGRATE_USER" },
        { ...assistant, id: "msg_mem_migrate_2", time: { created: 1001, completed: 1002 }, content: [{ type: "text", text: "MEMORY_MIGRATE_AGENT" }] },
      ],
      location: { directory: e2e.workspace },
    })
    const sessionID = imported.data.id
    await call(e2e, e2e.workspace, "add", { sessionID, directory: e2e.workspace, seqs: [1] })
    const entriesPath = `/api/experimental/session/${sessionID}/instructions/entries`
    const readEntry = async () => {
      const result = await api<{ data: Array<{ key: string; value?: unknown }> }>(e2e, entriesPath)
      return result.data.find((entry) => entry.key === "memories.important")?.value
    }
    expect(String(await readEntry())).toContain("AGENT: A1")
    const sqlite = new Database(path.join(e2e.root, "opencode.db"))
    try {
      // The header written by the release before the current normal/reference split.
      sqlite.prepare("UPDATE instruction_entry SET value = ? WHERE session_id = ? AND key = 'memories.important'").run(
        JSON.stringify([
          "## Important memories (curated by user)",
          "",
          "User messages are verbatim. Agent replies are referenced by A<seq>; read one with read_agent_reply_for_important_memory_only({ ids: [\"A12\"] }).",
          "A truncated user message can be read with read_user_message_for_important_memory_only({ ids: [\"U12\"] }).",
          "Image placeholders can be recovered with recover_image_for_important_memory_only({ ids: [\"U12.0\"] }).",
          "",
          "OLD_MEMORY_FORMAT",
          "AGENT: old-full-text",
        ].join("\n")),
        sessionID,
      )
    } finally {
      sqlite.close()
    }
    await e2e.restart()
    await prompt(e2e, sessionID, "MEMORIES_MIGRATE_PROBE")
    const migrated = String(await readEntry())
    expect(migrated).toContain("AGENT: A1")
    expect(migrated).toContain("Image placeholders can be recovered with")
    expect(migrated).not.toContain("OLD_MEMORY_FORMAT")
    const hash = new Bun.CryptoHasher("sha256").update(migrated).digest("hex")
    await prompt(e2e, sessionID, "MEMORIES_MIGRATE_AFTER")
    expect(new Bun.CryptoHasher("sha256").update(String(await readEntry())).digest("hex")).toBe(hash)

    // A missing entry with live curated state is rebuilt on the next request.
    const remove = new Database(path.join(e2e.root, "opencode.db"))
    try {
      remove.prepare("DELETE FROM instruction_entry WHERE session_id = ? AND key = 'memories.important'").run(sessionID)
    } finally {
      remove.close()
    }
    await prompt(e2e, sessionID, "MEMORIES_MISSING_PROBE")
    const rebuilt = String(await readEntry())
    expect(rebuilt).toContain("AGENT: A1")
    expect(rebuilt).toContain("Image placeholders can be recovered with")
  } finally {
    await e2e.close()
  }
})

test("memories keeps user text when the instruction exceeds 64K", async () => {
  const e2e = await createOpenCodeE2E({ plugin: "unicorn", pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist") })
  try {
    const baseSession = await createSession(e2e, "Memories-Budget-Base")
    await prompt(e2e, baseSession, "MEMORIES_BUDGET_BASE")
    const base = (await api<any>(e2e, `/api/experimental/session/${baseSession}/export`)).data
    const user = base.messages.find((message: any) => message.type === "user")
    const assistant = base.messages.find((message: any) => message.type === "assistant")
    const first = "FIRST_USER_" + "A".repeat(40_000)
    const second = "SECOND_USER_" + "B".repeat(40_000)
    const imported = await api<any>(e2e, "/api/experimental/session/import", {
      info: { ...base.info, id: "ses_mem_budget", title: "Memories-Budget" },
      messages: [
        { ...user, id: "msg_mem_budget_1", time: { created: 1000 }, text: first },
        { ...assistant, id: "msg_mem_budget_2", time: { created: 1001, completed: 1002 }, content: [{ type: "text", text: "BUDGET_AGENT_1" }] },
        { ...user, id: "msg_mem_budget_3", time: { created: 1003 }, text: second },
        { ...assistant, id: "msg_mem_budget_4", time: { created: 1004, completed: 1005 }, content: [{ type: "text", text: "BUDGET_AGENT_2" }] },
      ],
      location: { directory: e2e.workspace },
    })
    const sessionID = imported.data.id as string
    const query = `?location[directory]=${encodeURIComponent(e2e.workspace)}`
    await api(e2e, `/api/rpc/max10240.memories/add${query}`, {
      input: { sessionID, directory: e2e.workspace, seqs: [1, 3] },
    })
    const preview = await api<{ output: { preview: { text: string; chars: number; count: number } } }>(
      e2e,
      `/api/rpc/max10240.memories/preview${query}`,
      { input: { sessionID, directory: e2e.workspace } },
    )
    expect(preview.output.preview.count).toBe(2)
    expect(preview.output.preview.chars).toBeGreaterThan(64 * 1024)
    expect(preview.output.preview.text).toContain(first)
    expect(preview.output.preview.text).toContain(second)
    expect(preview.output.preview.text).toContain("AGENT: A1")
    expect(preview.output.preview.text).toContain("AGENT: A3")
  } finally {
    await e2e.close()
  }
})

test("memories preview associates replies across multi-step turns in the full fixture", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist"),
  })
  try {
    // Default fixture turns cycle shapes: turn 1 replies in its first step with a
    // later show step after it; turn 2 replies only in its final step.
    const fixture = await seedConversation(e2e, { turns: 6, prefix: "MSEED" })
    const listed = await call<{ output: { turns: Array<{ seq: number; text: string }> } }>(e2e, e2e.workspace, "messages", { sessionID: fixture.sessionID, directory: e2e.workspace })
    const seqOf = (text: string) => listed.output.turns.find((turn) => turn.text === text)?.seq
    const first = seqOf("MSEED_USER_001")
    const second = seqOf("MSEED_USER_002")
    expect(first).toBeNumber()
    expect(second).toBeNumber()

    await call(e2e, e2e.workspace, "add", { sessionID: fixture.sessionID, directory: e2e.workspace, seqs: [first!, second!] })
    const preview = await call<{ output: { preview: { text: string; count: number } } }>(e2e, e2e.workspace, "preview", { sessionID: fixture.sessionID, directory: e2e.workspace })
    expect(preview.output.preview.count).toBe(2)
    expect(preview.output.preview.text).toContain("MSEED_USER_001")
    expect(preview.output.preview.text).toContain("MSEED_AGENT_001_0")
    expect(preview.output.preview.text).toContain("MSEED_USER_002")
    expect(preview.output.preview.text).toContain("MSEED_AGENT_002_0")
    expect(preview.output.preview.text).not.toContain("MSEED-steps-a.png")
    expect(preview.output.preview.text).not.toContain("bun run check fixture-")
  } finally {
    await e2e.close()
  }
})
