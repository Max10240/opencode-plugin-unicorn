import { expect, setDefaultTimeout, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, headers, prompt } from "../../opencode-plugin-show-img/test/e2e-utils.js"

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

    // Every message remains browsable after compaction.
    await api(e2e, `/api/session/${first}/compact`, {})
    await api(e2e, `/api/experimental/session/${first}/wait`, {})
    const listed = await call<{ output: { turns: Array<{ seq: number; text: string }> } }>(e2e, e2e.workspace, "messages", { sessionID: first, directory: e2e.workspace })
    expect(listed.output.turns).toHaveLength(60)
    expect(listed.output.turns.some((turn) => turn.seq === 1 && turn.text === "MEM_A_0")).toBe(true)

    const added = await call<{ output: { entry: { id: string; seqs: number[] } } }>(e2e, e2e.workspace, "add", { sessionID: first, directory: e2e.workspace, seqs: [1, 5], note: "remember these" })
    expect(added.output.entry.seqs).toEqual([1, 5])
    await call(e2e, other, "add", { sessionID: second, directory: other, seqs: [21], note: "folder B" })

    const preview = await call<{ output: { preview: { text: string; count: number; chars: number } } }>(e2e, e2e.workspace, "preview", { sessionID: first, directory: e2e.workspace })
    expect(preview.output.preview.count).toBe(1)
    expect(preview.output.preview.text).toContain("MEM_A_0")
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
    expect(textA).not.toContain("folder B")
    expect(textB).toContain("Important memories")
    expect(textB).toContain("folder B")
    expect(textB).not.toContain("MEM_A_0")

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
