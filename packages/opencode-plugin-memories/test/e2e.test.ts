import { expect, setDefaultTimeout, test } from "bun:test"
import { Database } from "bun:sqlite"
import fs from "node:fs/promises"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, headers, prompt, waitFor } from "../../opencode-plugin-show-img/test/e2e-utils.js"

setDefaultTimeout(120_000)

function rpcURL(directory: string, method: string) {
  return `/api/rpc/max10240.memories/${method}?${new URLSearchParams({ "location[directory]": directory })}`
}

async function call<T>(e2e: Awaited<ReturnType<typeof createOpenCodeE2E>>, directory: string, method: string, input: Record<string, unknown>): Promise<T> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const response = await fetch(`${e2e.baseURL}${rpcURL(directory, method)}`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ input }),
      signal: AbortSignal.timeout(30_000),
    })
    const text = await response.text()
    if (response.ok) return JSON.parse(text) as T
    if (!text.includes("rpc.unavailable") || attempt === 39) throw new Error(`${method} failed: ${response.status} ${text}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`${method} failed`)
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
          { type: "text", text: `${marker}_AGENT_FIRST_${index}` },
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

    const added = await call<{ output: { entry: { id: string; seqs: number[] } } }>(e2e, e2e.workspace, "add", { sessionID: first, directory: e2e.workspace, seqs: [1, 5], note: "remember these" })
    expect(added.output.entry.seqs).toEqual([1, 5])
    await call(e2e, other, "add", { sessionID: second, directory: other, seqs: [21], note: "folder B" })

    const preview = await call<{ output: { preview: { text: string; count: number; chars: number } } }>(e2e, e2e.workspace, "preview", { sessionID: first, directory: e2e.workspace })
    expect(preview.output.preview.count).toBe(1)
    expect(preview.output.preview.text).toContain("MEM_A_0")
    expect(preview.output.preview.text).toContain("AGENT: A1")
    expect(preview.output.preview.text).not.toContain("MEM_A_AGENT_FIRST_0")
    expect(preview.output.preview.chars).toBeGreaterThan(0)

    // A single oversized memory is dropped rather than blowing past the 50k instruction budget.
    const hugeNote = "X".repeat(60_000)
    await call(e2e, e2e.workspace, "update", { sessionID: first, directory: e2e.workspace, id: added.output.entry.id, note: hugeNote })
    const cappedPreview = await call<{ output: { preview: { text: string; chars: number } } }>(e2e, e2e.workspace, "preview", { sessionID: first, directory: e2e.workspace })
    expect(cappedPreview.output.preview.chars).toBeLessThanOrEqual(50_000)
    expect(cappedPreview.output.preview.text).not.toContain("XXXXXXXXXX")
    // Restore a normal note so the rest of the lifecycle assertions see the instruction again.
    await call(e2e, e2e.workspace, "update", { sessionID: first, directory: e2e.workspace, id: added.output.entry.id, note: "remember these" })

    const detail = await call<{ output: { text: string } }>(e2e, e2e.workspace, "detail", { sessionID: first, directory: e2e.workspace, id: added.output.entry.id })
    expect(detail.output.text).toContain("MEM_A_AGENT_FIRST_0")
    expect(detail.output.text).toContain("MEM_A_AGENT_SECOND_0")
    expect(detail.output.text).toContain("MEM_A_AGENT_FIRST_1")
    expect(detail.output.text).not.toContain("MEM_B")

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
    expect(textA).not.toContain("MEM_A_AGENT_FIRST_0")
    expect(textA).not.toContain("folder B")
    expect(textB).toContain("Important memories")
    expect(textB).toContain("folder B")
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
    const detailText = detailPart.state.content.find((item: any) => item.type === "text").text
    expect(detailText).toContain("MEM_A_AGENT_FIRST_0")
    expect(detailText).toContain("MEM_A_AGENT_SECOND_0")

    const wrong = await fetch(`${e2e.baseURL}${rpcURL(other, "list")}`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ input: { sessionID: first, directory: other } }),
    })
    expect(wrong.ok).toBe(false)
    expect(await wrong.text()).toContain("Session not in directory")

    await call(e2e, e2e.workspace, "update", { sessionID: first, directory: e2e.workspace, id: added.output.entry.id, note: "updated" })
    const afterUpdate = await call<{ output: { entries: Array<{ note?: string }> } }>(e2e, e2e.workspace, "list", { sessionID: first, directory: e2e.workspace })
    expect(afterUpdate.output.entries[0].note).toBe("updated")
    await call(e2e, e2e.workspace, "remove", { sessionID: first, directory: e2e.workspace, id: added.output.entry.id })
    expect((await call<{ output: { entries: unknown[] } }>(e2e, e2e.workspace, "list", { sessionID: first, directory: e2e.workspace })).output.entries).toEqual([])
    const otherEntries = await call<{ output: { entries: unknown[] } }>(e2e, other, "list", { sessionID: second, directory: other })
    expect(otherEntries.output.entries).toHaveLength(1)

    // A third session in the SAME directory must not see memories curated by the first one.
    const sibling = await createSession(e2e, "Memories-Sibling")
    await call(e2e, e2e.workspace, "add", { sessionID: first, directory: e2e.workspace, seqs: [1], note: "private to first" })
    const siblingEntries = await call<{ output: { entries: unknown[] } }>(e2e, e2e.workspace, "list", { sessionID: sibling, directory: e2e.workspace })
    expect(siblingEntries.output.entries).toEqual([])

    // clear() completes the CRUD lifecycle and leaves other sessions untouched, even in the same directory.
    await call(e2e, e2e.workspace, "add", { sessionID: sibling, directory: e2e.workspace, seqs: [1], note: "sibling keeps this" })
    await call(e2e, e2e.workspace, "clear", { sessionID: first, directory: e2e.workspace })
    expect((await call<{ output: { entries: unknown[] } }>(e2e, e2e.workspace, "list", { sessionID: first, directory: e2e.workspace })).output.entries).toEqual([])
    const siblingAfter = await call<{ output: { entries: Array<{ note?: string }> } }>(e2e, e2e.workspace, "list", { sessionID: sibling, directory: e2e.workspace })
    expect(siblingAfter.output.entries.some((entry) => entry.note === "sibling keeps this")).toBe(true)
    expect((await call<{ output: { entries: unknown[] } }>(e2e, other, "list", { sessionID: second, directory: other })).output.entries).toHaveLength(1)

    // TTL expiry drops the memory from both RPC state and the injected preview.
    await call(e2e, e2e.workspace, "add", { sessionID: first, directory: e2e.workspace, seqs: [1], note: "short lived", ttlMs: 1 })
    await Bun.sleep(30)
    expect((await call<{ output: { entries: unknown[] } }>(e2e, e2e.workspace, "list", { sessionID: first, directory: e2e.workspace })).output.entries).toEqual([])
    const expiredPreview = await call<{ output: { preview: { count: number } } }>(e2e, e2e.workspace, "preview", { sessionID: first, directory: e2e.workspace })
    expect(expiredPreview.output.preview.count).toBe(0)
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
      sessionID: parent, directory: e2e.workspace, seqs: [1], note: "PARENT_MEMORY_NOTE",
    })
    const forked = await api<any>(e2e, `/api/session/${parent}/fork`, { before: "msg_fork_1" })
    const child = forked.data.id
    await prompt(e2e, child, "FORK_PROBE")
    const probe = e2e.proxy.requests
      .filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("FORK_PROBE"))
      .at(-1)
    expect(probe).toBeDefined()
    const text = JSON.stringify(probe!.messages)
    expect(text).not.toContain("PARENT_MEMORY_NOTE")
    expect(text).not.toContain("PARENT_ONLY_MARK")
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
    await call(e2e, e2e.workspace, "add", { sessionID, directory: e2e.workspace, seqs: [1, 3], note: "REVERT_MEMORY_NOTE" })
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
      sessionID: imported.data.id, directory: first.workspace, seqs: [1], note: "INSTANCE_A_MEMORY",
    })

    const secondSession = await createSession(second, "Instance-Second")
    await prompt(second, secondSession, "INSTANCE_SECOND_PROBE")
    const probe = second.proxy.requests
      .filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("INSTANCE_SECOND_PROBE"))
      .at(-1)
    expect(probe).toBeDefined()
    const text = JSON.stringify(probe!.messages)
    expect(text).not.toContain("INSTANCE_A_MEMORY")
    expect(text).not.toContain("INSTANCE_A_MARK")
  } finally {
    await first.close()
    await second.close()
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
    await call(e2e, e2e.workspace, "add", { sessionID, directory: e2e.workspace, seqs: [1], note: "MIGRATE_NOTE" })
    const entriesPath = `/api/experimental/session/${sessionID}/instructions/entries`
    const readEntry = async () => {
      const result = await api<{ data: Array<{ key: string; value?: unknown }> }>(e2e, entriesPath)
      return result.data.find((entry) => entry.key === "memories.important")?.value
    }
    expect(String(await readEntry())).toContain("AGENT: A1")
    const sqlite = new Database(path.join(e2e.root, "opencode.db"))
    try {
      sqlite.prepare("UPDATE instruction_entry SET value = ? WHERE session_id = ? AND key = 'memories.important'").run(
        JSON.stringify("## Important memories (curated by user)\nOLD_MEMORY_FORMAT\nAGENT: old-full-text"),
        sessionID,
      )
    } finally {
      sqlite.close()
    }
    await e2e.restart()
    await prompt(e2e, sessionID, "MEMORIES_MIGRATE_PROBE")
    const migrated = String(await readEntry())
    expect(migrated).toContain("AGENT: A1")
    expect(migrated).toContain("read_agent_reply_for_important_memory_only")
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
    expect(rebuilt).toContain("read_agent_reply_for_important_memory_only")
  } finally {
    await e2e.close()
  }
})
