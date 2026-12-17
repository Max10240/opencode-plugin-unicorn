import { expect, setDefaultTimeout, test } from "bun:test"
import { Database } from "bun:sqlite"
import fs from "node:fs"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, headers, prompt, waitFor } from "../../opencode-plugin-show-img/test/e2e-utils.js"
import { seedConversation } from "../../../test/fixtures/conversation.js"
import { latestCompaction, openDB, readMessages } from "../src/db.js"

setDefaultTimeout(120_000)

function userMessageMatch(text: string) {
  // Newer OpenCode builds can append a synthetic user-role notice after compaction
  // (for example the Code Mode REPL reset), so match any user message in the request.
  return { predicate: (request: unknown) => JSON.stringify(request).includes(text) }
}

function injectedBlock(probe: { messages: readonly unknown[] }): string {
  const content = (message: { content?: unknown } | undefined) => {
    if (typeof message?.content === "string") return message.content
    if (Array.isArray(message?.content)) {
      return (message.content as Array<{ type?: string; text?: string }>)
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("\n")
    }
    return ""
  }
  const message = (probe.messages as Array<{ role?: string; content?: unknown }>).find((entry) =>
    entry.role === "system" && content(entry).includes("## Earlier conversation"))
  return content(message)
}

function toolText(part: any): string {
  const items = (part?.state?.content ?? []) as Array<{ type?: string; text?: string }>
  const texts = items.filter((item) => item.type === "text" && typeof item.text === "string").map((item) => item.text as string)
  const actual = texts.filter((text) => !text.startsWith("<tool-repair>"))
  return (actual.length > 0 ? actual : texts).join("\n")
}

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="

type Scenario = { name: string; turns: number; compactions: number; imageAt?: number }

function messagesFor(base: any, scenario: Scenario) {
  const user = base.messages.find((message: any) => message.type === "user")
  const assistant = base.messages.find((message: any) => message.type === "assistant")
  const idle = base.messages.find((message: any) => message.type === "idle")
  const root = crypto.randomUUID().replaceAll("-", "")
  const id = (index: number) => `msg_${String(index).padStart(6, "0")}${root}`
  const messages: any[] = []
  const start = Date.now() - scenario.turns * 1000
  for (let index = 0; index < scenario.turns; index++) {
    const mark = `${scenario.name}-${String(index).padStart(3, "0")}`
    const withImage = scenario.imageAt === index
    messages.push({
      ...user,
      id: id(index * 3),
      time: { created: start + index * 1000 },
      text: `USER_${mark}`,
      ...(withImage ? { files: [{ data: PNG, mime: "image/png", name: `${mark}.png`, source: { type: "inline" } }] } : {}),
    })
    messages.push({
      ...assistant,
      id: id(index * 3 + 1),
      time: { created: start + index * 1000 + 1, completed: start + index * 1000 + 2 },
      content: [
        { type: "text", text: `AGENT_${mark}` },
        { type: "tool", id: `call_${index}`, name: index % 2 === 0 ? "shell" : "write", state: { status: "completed", input: index % 2 === 0 ? { command: `bun run check ${"z".repeat(200)}` } : { file_path: `/repo/${mark}.ts`, content: "SECRET" }, content: [{ type: "text", text: "ok" }] }, time: { created: start + index * 1000 + 1, completed: start + index * 1000 + 2 } },
      ],
    })
    messages.push({ ...idle, id: id(index * 3 + 2), time: { created: start + index * 1000 + 3 } })
  }
  return { info: base.info, messages }
}

async function rpcRecall<T>(e2e: Awaited<ReturnType<typeof createOpenCodeE2E>>, method: string, input: Record<string, unknown>): Promise<T> {
  const response = await fetch(`${e2e.baseURL}/api/rpc/max10240.recall/${method}?${new URLSearchParams({ "location[directory]": e2e.workspace })}`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ input }),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`recall RPC ${method} failed (${response.status}): ${text}`)
  return JSON.parse(text) as T
}

async function compact(e2e: Awaited<ReturnType<typeof createOpenCodeE2E>>, sessionID: string) {
  await api(e2e, `/api/session/${sessionID}/compact`, {})
  await api(e2e, `/api/experimental/session/${sessionID}/wait`, {})
}

async function steer(e2e: Awaited<ReturnType<typeof createOpenCodeE2E>>, sessionID: string, text: string) {
  const id = `msg_${crypto.randomUUID().replaceAll("-", "")}`
  await api(e2e, `/api/session/${sessionID}/prompt`, { id, text, delivery: "steer" })
  await api(e2e, `/api/experimental/session/${sessionID}/wait`, {})
}

async function deleteSession(e2e: Awaited<ReturnType<typeof createOpenCodeE2E>>, sessionID: string) {
  const response = await fetch(`${e2e.baseURL}/api/session/${sessionID}`, { method: "DELETE", headers: headers() })
  if (!response.ok) throw new Error(`session delete failed: ${response.status} ${await response.text()}`)
}

test("restore after one, two, three, and many compactions with small and large pre-compaction histories", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist"),
  })
  try {
    const baseSession = await createSession(e2e, "Recall-E2E-Base")
    await prompt(e2e, baseSession, "RECALL_E2E_BASE")
    const base = (await api<any>(e2e, `/api/experimental/session/${baseSession}/export`)).data
    const scenarios: Scenario[] = [
      { name: "S1", turns: 12, compactions: 1, imageAt: 11 },
      { name: "S2", turns: 12, compactions: 2 },
      { name: "S3", turns: 80, compactions: 3, imageAt: 70 },
      { name: "S4", turns: 120, compactions: 5, imageAt: 118 },
    ]
    for (const scenario of scenarios) {
      const seeded = messagesFor(base, scenario)
      const imported = await api<any>(e2e, "/api/experimental/session/import", {
        info: { ...seeded.info, id: `ses_recall_${scenario.name}`, title: `Recall-${scenario.name}` },
        messages: seeded.messages,
        location: { directory: e2e.workspace },
      })
      const sessionID = imported.data.id
      for (let index = 0; index < scenario.compactions; index++) {
        // Work done between rounds must survive the next compaction as well.
        if (index > 0) await steer(e2e, sessionID, `RECALL_ROUND_${scenario.name}_${index}`)
        await compact(e2e, sessionID)
        const exported = await api<any>(e2e, `/api/experimental/session/${sessionID}/export`)
        expect(exported.data.messages.filter((message: any) =>
          message.type === "compaction" && message.status === "completed")).toHaveLength(index + 1)
      }
      await steer(e2e, sessionID, `RECALL_PROBE_${scenario.name}`)
      const readInstruction = async () => {
        const entries = await api<{ data: Array<{ key: string; value?: string }> }>(e2e, `/api/experimental/session/${sessionID}/instructions/entries`)
        return entries.data.find((entry) => entry.key === "recall.messages")?.value ?? ""
      }
      await waitFor(async () => (await readInstruction()).includes("Earlier conversation"), "recall instruction was not written")
      const injected = await readInstruction()
      expect(injected).toContain("Earlier conversation")
      expect(injected).toContain("recover_image_for_recall_message_only")
      expect(injected).toContain("read_agent_reply_for_recall_message_only")
      const serialized = JSON.stringify(injected)
      // Each seeded turn writes 3 messages (user, assistant, idle); this is the third-newest
      // user turn, which must be inside the injected window.
      expect(serialized).toContain(`--- [U${scenario.turns * 3 - 8}]`)
      expect(injected).not.toContain("SECRET")
      // The newest exchange is kept verbatim beside the summary, so it must not be repeated in recall.
      if (scenario.compactions > 1) {
        expect(injected).not.toContain(`RECALL_ROUND_${scenario.name}_${scenario.compactions - 1}`)
        for (let index = 1; index < scenario.compactions - 1; index++) {
          expect(injected).toContain(`RECALL_ROUND_${scenario.name}_${index}`)
        }
      }
      const newestSeeded = `USER_${scenario.name}-${String(scenario.turns - 1).padStart(3, "0")}`
      if (scenario.compactions === 1) expect(injected).not.toContain(newestSeeded)
      else expect(injected).toContain(newestSeeded)
      const anchors = injected.match(/--- \[U\d+\]/g) ?? []
      // The old 50-turn cap is gone: size, not count, drives injection. These short fixtures fit whole.
      const summarized = scenario.turns + Math.max(0, scenario.compactions - 2) - (scenario.compactions === 1 ? 1 : 0)
      expect(anchors.length).toBe(summarized)
      expect(injected).toContain("AGENT: A")
      if (scenario.imageAt !== undefined) {
        expect(serialized).toContain(`U${scenario.imageAt * 3 + 1}.0`)
      }
      if (scenario.name === "S1") {
        // The image sits in the kept tail: its text is excluded, but its ID stays recoverable.
        expect(injected).toContain("Images in the retained context")
        expect(injected).not.toContain("USER_S1-011")
      }
    }

    // IDs survive repeated compactions; detail tools read the original rows.
    const multi = "ses_recall_S3"
    const multiAgentCall = "call_multi_agent_detail"
    const multiUserCall = "call_multi_user_detail"
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "RECALL_MULTI_DETAIL", sequenceIndex: 0 },
      response: { toolCalls: [
        { id: multiAgentCall, name: "read_agent_reply_for_recall_message_only", arguments: JSON.stringify({ ids: ["A1"] }) },
        { id: multiUserCall, name: "read_user_message_for_recall_message_only", arguments: JSON.stringify({ ids: ["U1"] }) },
      ] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: multiAgentCall }, response: { content: "MULTI_AGENT_OK" } })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: multiUserCall }, response: { content: "MULTI_USER_OK" } })
    await prompt(e2e, multi, "RECALL_MULTI_DETAIL")
    const multiExport = await api<any>(e2e, `/api/experimental/session/${multi}/export`)
    const multiParts = multiExport.data.messages.flatMap((message: any) => message.content ?? [])
    const multiAgent = multiParts.find((part: any) => part.type === "tool" && part.id === multiAgentCall)
    const multiUser = multiParts.find((part: any) => part.type === "tool" && part.id === multiUserCall)
    expect(multiAgent?.state.status).toBe("completed")
    expect(multiUser?.state.status).toBe("completed")
    expect(multiAgent.state.content[0].text).toContain("is a Code Mode tool")
    expect(toolText(multiAgent)).toContain("AGENT_S3-000")
    expect(toolText(multiUser)).toContain("USER_S3-000")

    // The image tool writes bytes to disk only when the model asks for them.
    const withImage = scenarios[0]
    const sessionID = `ses_recall_${withImage.name}`
    const id = `U${withImage.imageAt! * 3 + 1}.0`
    const callID = `call_recall_${crypto.randomUUID()}`
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "RECALL_RECOVER_IMAGE", sequenceIndex: 0 },
      response: { toolCalls: [{ id: callID, name: "recover_image_for_recall_message_only", arguments: JSON.stringify({ ids: [id] }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: callID }, response: { content: "RECALL_RECOVER_OK" } })
    await prompt(e2e, sessionID, "RECALL_RECOVER_IMAGE")
    const after = await api<any>(e2e, `/api/experimental/session/${sessionID}/export`)
    const tool = after.data.messages.flatMap((message: any) => message.content ?? []).find((part: any) => part.type === "tool" && part.id === callID)
    expect(tool?.state.status).toBe("completed")
    const paths = JSON.parse(toolText(tool))
    expect(typeof paths[id]).toBe("string")
    expect(fs.existsSync(paths[id])).toBe(true)
    expect(Buffer.from(fs.readFileSync(paths[id])).toString("base64")).toBe(PNG)
  } finally {
    await e2e.close()
  }
})

test("current image annotations remain recoverable by the image tool", async () => {
  const e2e = await createOpenCodeE2E({ pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist") })
  try {
    const sessionID = await createSession(e2e, "Recall-Annotation")
    await api(e2e, `/api/session/${sessionID}/prompt`, {
      text: "CURRENT_IMAGE_PROBE",
      files: [{ uri: `data:image/png;base64,${PNG}`, name: "current.png" }],
    })
    await api(e2e, `/api/experimental/session/${sessionID}/wait`, {})
    const probe = e2e.proxy.requests
      .filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("CURRENT_IMAGE_PROBE"))
      .at(-1)
    expect(probe).toBeDefined()
    const imageID = JSON.stringify(probe!.messages).match(/Image IDs: (U\d+\.\d+)/)?.[1]
    expect(imageID).toBeDefined()

    const callID = "call_current_image"
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "CURRENT_IMAGE_TOOL", sequenceIndex: 0 },
      response: { toolCalls: [{ id: callID, name: "recover_image_for_recall_message_only", arguments: JSON.stringify({ ids: [imageID!] }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: callID }, response: { content: "CURRENT_IMAGE_OK" } })
    await prompt(e2e, sessionID, "CURRENT_IMAGE_TOOL")
    const exported = await api<any>(e2e, `/api/experimental/session/${sessionID}/export`)
    const part = exported.data.messages.flatMap((message: any) => message.content ?? []).find((item: any) => item.type === "tool" && item.id === callID)
    expect(part?.state.status).toBe("completed")
    const paths = JSON.parse(toolText(part))
    expect(typeof paths[imageID!]).toBe("string")
    expect(fs.existsSync(paths[imageID!])).toBe(true)
  } finally {
    await e2e.close()
  }
})

test("large user message keeps full user text and omits agent text", async () => {
  const e2e = await createOpenCodeE2E({ pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist") })
  try {
    const baseSession = await createSession(e2e, "Recall-Long-Base")
    await prompt(e2e, baseSession, "LONG_BASE")
    const base = (await api<any>(e2e, `/api/experimental/session/${baseSession}/export`)).data
    const user = base.messages.find((message: any) => message.type === "user")
    const assistant = base.messages.find((message: any) => message.type === "assistant")
    const imported = await api<any>(e2e, "/api/experimental/session/import", {
      info: { ...base.info, id: "ses_recall_long", title: "Recall-Long" },
      messages: [
        { ...user, id: "msg_long_1", time: { created: 1000 }, text: "LONG_USER_" + "X".repeat(20_000) },
        { ...assistant, id: "msg_long_2", time: { created: 1001, completed: 1002 }, content: [{ type: "text", text: "LONG_AGENT_" + "Y".repeat(20_000) }] },
        { ...user, id: "msg_long_3", time: { created: 1003 }, text: "LONG_TAIL_MARK" },
        { ...assistant, id: "msg_long_4", time: { created: 1004, completed: 1005 }, content: [{ type: "text", text: "LONG_TAIL_REPLY" }] },
      ],
      location: { directory: e2e.workspace },
    })
    const sessionID = imported.data.id
    await api(e2e, `/api/session/${sessionID}/compact`, {})
    await api(e2e, `/api/experimental/session/${sessionID}/wait`, {})
    await steer(e2e, sessionID, "LONG_PROBE")
    await steer(e2e, sessionID, "LONG_PROBE_AGAIN")
    const readInstruction = async () => {
      const entries = await api<{ data: Array<{ key: string; value?: string }> }>(e2e, `/api/experimental/session/${sessionID}/instructions/entries`)
      return entries.data.find((entry) => entry.key === "recall.messages")?.value ?? ""
    }
    await waitFor(async () => (await readInstruction()).includes("Earlier conversation"), "recall instruction was not written", 120_000)
    const injected = await readInstruction()
    expect(injected.length).toBeLessThanOrEqual(64 * 1024)
    expect(injected).toContain("LONG_USER_")
    expect(injected).toContain("X".repeat(20_000))
    expect(injected).not.toContain("…")
    expect(injected).toContain("AGENT: A1")
    expect(injected).not.toContain("full text: read_user_message_for_recall_message_only")
    expect(injected).not.toContain("LONG_AGENT_")
    expect(injected).not.toContain("agent text truncated")
    expect(injected).not.toContain("LONG_TAIL_MARK")
    expect(injected).not.toContain("LONG_TAIL_REPLY")

    const callID = "call_long_user_detail"
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "LONG_DETAIL_PROBE", sequenceIndex: 0 },
      response: { toolCalls: [{ id: callID, name: "read_user_message_for_recall_message_only", arguments: JSON.stringify({ ids: ["U1"] }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: callID }, response: { content: "LONG_DETAIL_OK" } })
    await steer(e2e, sessionID, "LONG_DETAIL_PROBE")
    const detailExport = await api<any>(e2e, `/api/experimental/session/${sessionID}/export`)
    const tool = detailExport.data.messages.flatMap((message: any) => message.content ?? []).find((part: any) => part.type === "tool" && part.id === callID)
    expect(tool?.state.status).toBe("completed")
    const full = toolText(tool)
    const detailJSON = JSON.parse(full)
    expect(detailJSON.U1.text).toContain("LONG_USER_")
    expect(detailJSON.U1.text.length).toBeGreaterThan(20_000)
  } finally {
    await e2e.close()
  }
})

test("revert removes a memory from the injected recall block", async () => {
  const e2e = await createOpenCodeE2E({ pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist") })
  try {
    const baseSession = await createSession(e2e, "Recall-Revert-Base")
    await prompt(e2e, baseSession, "REVERT_BASE")
    const base = (await api<any>(e2e, `/api/experimental/session/${baseSession}/export`)).data
    const user = base.messages.find((message: any) => message.type === "user")
    const assistant = base.messages.find((message: any) => message.type === "assistant")
    const imported = await api<any>(e2e, "/api/experimental/session/import", {
      info: { ...base.info, id: "ses_recall_revert", title: "Recall-Revert" },
      messages: [
        { ...user, id: "msg_revert_1", time: { created: 1000 }, text: "REVERT_ME" },
        { ...assistant, id: "msg_revert_2", time: { created: 1001, completed: 1002 }, content: [{ type: "text", text: "REVERT_REPLY" }] },
        { ...user, id: "msg_revert_3", time: { created: 1003 }, text: "REVERT_TAIL" },
        { ...assistant, id: "msg_revert_4", time: { created: 1004, completed: 1005 }, content: [{ type: "text", text: "REVERT_TAIL_REPLY" }] },
      ],
      location: { directory: e2e.workspace },
    })
    const sessionID = imported.data.id
    await api(e2e, `/api/session/${sessionID}/compact`, {})
    await api(e2e, `/api/experimental/session/${sessionID}/wait`, {})
    // Materialize the block before reverting; otherwise there is nothing stale to remove.
    // Two prompts: the context hook writes the entry during a request, so a transient
    // failure retries on the next one; wait until the entry is visible before asserting.
    await prompt(e2e, sessionID, "REVERT_BEFORE")
    await prompt(e2e, sessionID, "REVERT_BEFORE_AGAIN")
    const revertEntriesPath = `/api/experimental/session/${sessionID}/instructions/entries`
    await waitFor(async () => {
      const entries = await api<{ data: Array<{ key: string; value?: string }> }>(e2e, revertEntriesPath)
      return (entries.data.find((entry) => entry.key === "recall.messages")?.value ?? "").includes("REVERT_ME")
    }, "recall instruction was not written", 120_000)
    const before = e2e.proxy.requests
      .filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("REVERT_BEFORE_AGAIN"))
      .at(-1)
    expect(before).toBeDefined()
    expect(injectedBlock(before!)).toContain("REVERT_ME")
    expect(injectedBlock(before!)).not.toContain("REVERT_TAIL")

    await api(e2e, `/api/session/${sessionID}/revert/stage`, { messageID: "msg_revert_1" })
    await api(e2e, `/api/session/${sessionID}/revert/commit`, {})
    await prompt(e2e, sessionID, "REVERT_PROBE")
    const probe = e2e.proxy.requests
      .filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("REVERT_PROBE"))
      .at(-1)
    expect(probe).toBeDefined()
    const injected = injectedBlock(probe!)
    expect(injected).toBe("")
    expect(injected).not.toContain("REVERT_ME")
    expect(injected).not.toContain("REVERT_REPLY")
    expect(injected).not.toContain("REVERT_TAIL")
    const entries = await api<{ data: Array<{ key: string }> }>(e2e, `/api/experimental/session/${sessionID}/instructions/entries`)
    expect(entries.data.some((entry) => entry.key === "recall.messages")).toBe(false)
  } finally {
    await e2e.close()
  }
})

test("real compaction boundary recalls the summarized turns, not the kept tail", async () => {
  const e2e = await createOpenCodeE2E({ pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist") })
  try {
    const baseSession = await createSession(e2e, "Recall-Compact-Base")
    await prompt(e2e, baseSession, "COMPACT_BASE")
    const base = (await api<any>(e2e, `/api/experimental/session/${baseSession}/export`)).data
    const user = base.messages.find((message: any) => message.type === "user")
    const assistant = base.messages.find((message: any) => message.type === "assistant")
    const imported = await api<any>(e2e, "/api/experimental/session/import", {
      info: { ...base.info, id: "ses_recall_compact", title: "Recall-Compact" },
      messages: [
        { ...user, id: "msg_compact_1", time: { created: 1000 }, text: "PRE_COMPACT_MARK" },
        { ...assistant, id: "msg_compact_2", time: { created: 1001, completed: 1002 }, content: [{ type: "text", text: "PRE_COMPACT_REPLY" }] },
        { ...user, id: "msg_compact_3", time: { created: 1003 }, text: "KEPT_TAIL_MARK" },
        { ...assistant, id: "msg_compact_4", time: { created: 1004, completed: 1005 }, content: [{ type: "text", text: "KEPT_TAIL_REPLY" }] },
      ],
      location: { directory: e2e.workspace },
    })
    const sessionID = imported.data.id
    await api(e2e, `/api/session/${sessionID}/compact`, {})
    await api(e2e, `/api/experimental/session/${sessionID}/wait`, {})
    await prompt(e2e, sessionID, "COMPACT_PROBE")
    await prompt(e2e, sessionID, "COMPACT_PROBE_AGAIN")
    const compactEntriesPath = `/api/experimental/session/${sessionID}/instructions/entries`
    await waitFor(async () => {
      const entries = await api<{ data: Array<{ key: string; value?: string }> }>(e2e, compactEntriesPath)
      return (entries.data.find((entry) => entry.key === "recall.messages")?.value ?? "").includes("PRE_COMPACT_MARK")
    }, "recall instruction was not written", 120_000)
    const probe = e2e.proxy.requests
      .filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("COMPACT_PROBE_AGAIN"))
      .at(-1)
    expect(probe).toBeDefined()
    const injected = injectedBlock(probe!)
    // Only what the summary replaced is missing from the context; the kept tail is already there.
    expect(injected).toContain("PRE_COMPACT_MARK")
    expect(injected).toContain("AGENT: A1")
    expect(injected).not.toContain("PRE_COMPACT_REPLY")
    expect(injected).not.toContain("KEPT_TAIL_MARK")
    expect(injected).not.toContain("KEPT_TAIL_REPLY")
    expect(injected).not.toContain("COMPACT_PROBE_AGAIN")

    // A3 is the kept tail (U2), outside the injected block, but still a valid turn in this
    // session; the detail tool reads it directly by ID.
    const keptCallID = "call_kept_tail_detail"
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "KEPT_TAIL_TOOL", sequenceIndex: 0 },
      response: { toolCalls: [{ id: keptCallID, name: "read_agent_reply_for_recall_message_only", arguments: JSON.stringify({ ids: ["A3"] }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: keptCallID }, response: { content: "KEPT_TAIL_OK" } })
    await prompt(e2e, sessionID, "KEPT_TAIL_TOOL")
    const keptExport = await api<any>(e2e, `/api/experimental/session/${sessionID}/export`)
    const keptPart = keptExport.data.messages.flatMap((message: any) => message.content ?? []).find((part: any) => part.type === "tool" && part.id === keptCallID)
    expect(keptPart?.state.status).toBe("completed")
    expect(JSON.stringify(JSON.parse(toolText(keptPart)).A3)).toContain("KEPT_TAIL_REPLY")
  } finally {
    await e2e.close()
  }
})

test("recall instruction is written only by compaction and before the first continuation", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist"),
    // A tiny refresh value proves ordinary prompts do not trigger an instruction update.
    pluginOptions: { recall: { refreshMs: 1 } },
  })
  try {
    const baseSession = await createSession(e2e, "Recall-Order-Base")
    await prompt(e2e, baseSession, "ORDER_BASE")
    const base = (await api<any>(e2e, `/api/experimental/session/${baseSession}/export`)).data
    const user = base.messages.find((message: any) => message.type === "user")
    const assistant = base.messages.find((message: any) => message.type === "assistant")
    const imported = await api<any>(e2e, "/api/experimental/session/import", {
      info: { ...base.info, id: "ses_recall_order", title: "Recall-Order" },
      messages: [
        { ...user, id: "msg_order_1", time: { created: 1000 }, text: "ORDER_PRE_COMPACT" },
        { ...assistant, id: "msg_order_2", time: { created: 1001, completed: 1002 }, content: [{ type: "text", text: "ORDER_REPLY" }] },
        { ...user, id: "msg_order_3", time: { created: 1003 }, text: "ORDER_TAIL" },
        { ...assistant, id: "msg_order_4", time: { created: 1004, completed: 1005 }, content: [{ type: "text", text: "ORDER_TAIL_REPLY" }] },
      ],
      location: { directory: e2e.workspace },
    })
    const sessionID = imported.data.id
    await prompt(e2e, sessionID, "ORDER_FIRST")
    await prompt(e2e, sessionID, "ORDER_SECOND")
    const entriesPath = `/api/experimental/session/${sessionID}/instructions/entries`
    const before = await api<{ data: Array<{ key: string }> }>(e2e, entriesPath)
    expect(before.data.some((entry) => entry.key === "recall.messages")).toBe(false)

    await api(e2e, `/api/session/${sessionID}/compact`, {})
    await api(e2e, `/api/experimental/session/${sessionID}/wait`, {})

    // The update happens during the first requests after the compaction, before they are sent.
    await prompt(e2e, sessionID, "ORDER_AFTER_COMPACT")
    await prompt(e2e, sessionID, "ORDER_AFTER_COMPACT_AGAIN")
    await waitFor(async () => {
      const entries = await api<{ data: Array<{ key: string }> }>(e2e, entriesPath)
      return entries.data.some((entry) => entry.key === "recall.messages")
    }, "recall instruction was not written", 120_000)
    const after = await api<{ data: Array<{ key: string }> }>(e2e, entriesPath)
    expect(after.data.some((entry) => entry.key === "recall.messages")).toBe(true)
    const continuation = e2e.proxy.requests
      .filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("ORDER_AFTER_COMPACT_AGAIN"))
      .at(-1)
    expect(continuation).toBeDefined()
    const injected = injectedBlock(continuation!)
    expect(injected).toContain("Earlier conversation")
    expect(injected).toContain("ORDER_PRE_COMPACT")
    expect(injected).toContain("ORDER_TAIL")
    expect(injected).toContain("ORDER_FIRST")
    // ORDER_SECOND is the exchange the compaction kept verbatim in the context.
    expect(injected).not.toContain("ORDER_SECOND")
    expect(injected).not.toContain("ORDER_AFTER_COMPACT")
  } finally {
    await e2e.close()
  }
})

test("recall entry changes only after compaction, survives a server restart unchanged", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist"),
    pluginOptions: { recall: { refreshMs: 1 } },
  })
  try {
    const sessionID = await createSession(e2e, "Recall-Stability")
    for (let index = 0; index < 6; index++) await prompt(e2e, sessionID, `STABILITY_${index}`)
    const entriesPath = `/api/experimental/session/${sessionID}/instructions/entries`
    const read = async () => {
      const result = await api<{ data: Array<{ key: string; value?: unknown }> }>(e2e, entriesPath)
      return result.data.find((entry) => entry.key === "recall.messages")?.value
    }
    const hash = (value: unknown) => new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex")

    expect(await read()).toBeUndefined()
    await api(e2e, `/api/session/${sessionID}/compact`, {})
    await api(e2e, `/api/experimental/session/${sessionID}/wait`, {})
    await prompt(e2e, sessionID, "STABILITY_AFTER_COMPACT")
    await prompt(e2e, sessionID, "STABILITY_AFTER_COMPACT_AGAIN")
    await waitFor(async () => (await read()) !== undefined, "recall instruction was not written", 120_000)
    const first = await read()
    expect(first).toBeDefined()
    const firstRequest = e2e.proxy.requests
      .filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("STABILITY_AFTER_COMPACT_AGAIN"))
      .at(-1)
    expect(firstRequest).toBeDefined()
    expect(firstRequest!.messages.filter((message: any) =>
      message.role === "system" && typeof message.content === "string" &&
      message.content.includes("## Earlier conversation")).length).toBe(1)
    const firstBlock = injectedBlock(firstRequest!)
    expect(firstBlock).toContain("STABILITY_4")
    // STABILITY_5 is the exchange compaction kept verbatim; the probe is newer work.
    expect(firstBlock).not.toContain("STABILITY_5")
    expect(firstBlock).not.toContain("STABILITY_AFTER_COMPACT")

    // A plugin upgrade/reload can change the plugin-ID namespace used for status storage. The durable
    // instruction entry survives, so a status miss must not regenerate a different block.
    const sqlite = new Database(path.join(e2e.root, "opencode.db"))
    try {
      const rows = sqlite.prepare("SELECT key FROM kv WHERE key LIKE '%recall:status:%'").all() as Array<{ key: string }>
      const keys = rows.filter((row) => row.key.endsWith(`:recall:status:${sessionID}`))
      expect(keys.length).toBeGreaterThan(0)
      for (const row of keys) sqlite.prepare("DELETE FROM kv WHERE key = ?").run(row.key)
    } finally {
      sqlite.close()
    }
    await prompt(e2e, sessionID, "STABILITY_AFTER_STATUS_MISS")
    expect(hash(await read())).toBe(hash(first))
    const missRequest = e2e.proxy.requests
      .filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("STABILITY_AFTER_STATUS_MISS"))
      .at(-1)
    expect(missRequest).toBeDefined()
    expect(hash(injectedBlock(missRequest!))).toBe(hash(firstBlock))

    for (let index = 0; index < 5; index++) await prompt(e2e, sessionID, `STABILITY_AFTER_${index}`)
    expect(hash(await read())).toBe(hash(first))

    await e2e.restart()
    await prompt(e2e, sessionID, "STABILITY_AFTER_RESTART")
    expect(hash(await read())).toBe(hash(first))
  } finally {
    await e2e.close()
  }
})

test("automatic compaction between tool steps carries recall into the continuation", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist"),
    configure: (config) => {
      // The seeded history fits for both classic and full Code Mode prompt catalogs; the tool
      // result pushes the next step over the ceiling.
      config.providers.openai.models["gpt-5.6-luna"].limit = { context: 20_000, input: 20_000, output: 4_000 }
      config.compaction = { auto: true, buffer: 4_000, keep: 2_000 }
    },
  })
  try {
    const fixture = await seedConversation(e2e, { turns: 8, compactEvery: 0, prefix: "MID" })
    const file = path.join(e2e.workspace, "mid-context.txt")
    await fs.promises.writeFile(file, Array.from({ length: 1_900 }, (_, index) => `line-${index}`.padEnd(30, "x")).join("\n"))
    e2e.proxy.mock.prependFixture({
      match: { ...userMessageMatch("MID_PROBE"), sequenceIndex: 0 },
      response: { toolCalls: [{ id: "call_mid_read", name: "read", arguments: JSON.stringify({ path: file }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_mid_read" }, response: { content: "MID_AFTER_TOOL" } })
    // One prompt starts the turn, the agent calls a tool, and compaction is due on the next step.
    await prompt(e2e, fixture.sessionID, "MID_PROBE")

    const requests = e2e.proxy.requests
    const first = requests.findIndex((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("MID_PROBE"))
    const compaction = requests.findIndex((request, index) => index > first && request.kind === "compaction")
    const continuation = requests.findIndex(
      (request, index) => index > compaction && request.kind === "primary" && JSON.stringify(request.messages).includes("MID_PROBE"),
    )
    expect(first).toBeGreaterThanOrEqual(0)
    expect(compaction).toBeGreaterThan(first)
    expect(continuation).toBeGreaterThan(compaction)
    // The turn was already running when compaction happened, so the continuation must still recall it.
    const block = injectedBlock(requests[continuation]!)
    expect(block).toContain("## Earlier conversation")
    expect(block).toContain("MID_USER_")
    expect(requests[continuation]!.messages.filter((message: any) =>
      message.role === "system" && typeof message.content === "string" &&
      message.content.includes("## Earlier conversation")).length).toBe(1)

    const exported = await api<{ data: { messages: Array<{ type: string; id?: string; text?: string; metadata?: Record<string, unknown>; reason?: string; status?: string }> } }>(
      e2e,
      `/api/experimental/session/${fixture.sessionID}/export`,
    )
    const compactions = exported.data.messages.filter((message) => message.type === "compaction")
    expect(compactions.length).toBeGreaterThanOrEqual(1)
    for (const compaction of compactions) expect(compaction).toMatchObject({ status: "completed", reason: "auto" })

    // A larger prompt/tool budget can fit an extra compaction before the first step, and the
    // mid-turn one then summarizes this user turn too. Recall must repeat it only when the
    // newest summary covers it; a turn kept verbatim beside the summary must not be repeated.
    const messages = exported.data.messages
    const probeIndex = messages.findIndex((message) => message.type === "user" && message.text === "MID_PROBE")
    const keepID = typeof compactions.at(-1)?.metadata?.keepID === "string" ? String(compactions.at(-1)?.metadata?.keepID) : undefined
    const keepIndex = keepID === undefined ? -1 : messages.findIndex((message) => message.id === keepID)
    const keptVerbatim = keepIndex >= 0 && keepIndex <= probeIndex
    expect(probeIndex).toBeGreaterThanOrEqual(0)
    expect(block.includes("MID_PROBE")).toBe(!keptVerbatim)
  } finally {
    await e2e.close()
  }
})

test("agent and user detail tools read only the referenced A/U IDs", async () => {
  const e2e = await createOpenCodeE2E({ pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist") })
  try {
    const baseSession = await createSession(e2e, "Recall-Detail-Base")
    await prompt(e2e, baseSession, "DETAIL_BASE")
    const base = (await api<any>(e2e, `/api/experimental/session/${baseSession}/export`)).data
    const user = base.messages.find((message: any) => message.type === "user")
    const assistant = base.messages.find((message: any) => message.type === "assistant")
    const imported = await api<any>(e2e, "/api/experimental/session/import", {
      info: { ...base.info, id: "ses_recall_detail", title: "Recall-Detail" },
      messages: [
        { ...user, id: "msg_detail_1", time: { created: 1000 }, text: "DETAIL_USER_1" },
        { ...assistant, id: "msg_detail_2", time: { created: 1001, completed: 1002 }, content: [
          { type: "text", text: "DETAIL_AGENT_1" },
          {
            type: "tool",
            id: "call_detail_real",
            name: "shell",
            state: {
              status: "completed",
              input: { command: "echo DETAIL_TOOL_INPUT" },
              content: [{ type: "text", text: "DETAIL_TOOL_OUTPUT" }],
            },
            time: { created: 1001, completed: 1002 },
          },
        ] },
        { ...user, id: "msg_detail_3", time: { created: 1003 }, text: "DETAIL_USER_2" },
        { ...assistant, id: "msg_detail_4", time: { created: 1004, completed: 1005 }, content: [{ type: "text", text: "DETAIL_AGENT_2" }] },
      ],
      location: { directory: e2e.workspace },
    })
    const sessionID = imported.data.id
    await compact(e2e, sessionID)
    const callID = "call_recall_detail"
    e2e.proxy.mock.prependFixture({
      match: { ...userMessageMatch("DETAIL_PROBE"), sequenceIndex: 0 },
      response: { toolCalls: [
        { id: "call_recall_agent_detail", name: "read_agent_reply_for_recall_message_only", arguments: JSON.stringify({ ids: ["A1"] }) },
        { id: "call_recall_user_detail", name: "read_user_message_for_recall_message_only", arguments: JSON.stringify({ ids: ["U1"] }) },
      ] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_recall_agent_detail" }, response: { content: "AGENT_DETAIL_OK" } })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_recall_user_detail" }, response: { content: "USER_DETAIL_OK" } })
    await prompt(e2e, sessionID, "DETAIL_PROBE")
    const probe = e2e.proxy.requests
      .filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("DETAIL_PROBE"))
      .at(-1)
    expect(probe).toBeDefined()
    const block = injectedBlock(probe!)
    expect(block).toContain("AGENT: A1")
    expect(block).not.toContain("DETAIL_AGENT_1")
    expect(block).not.toContain("[1 tool call]")
    expect(block).not.toContain("DETAIL_TOOL_INPUT")
    expect(block).not.toContain("DETAIL_TOOL_OUTPUT")
    const exported = await api<any>(e2e, `/api/experimental/session/${sessionID}/export`)
    const parts = exported.data.messages.flatMap((message: any) => message.content ?? [])
    const agent = parts.find((part: any) => part.type === "tool" && part.id === "call_recall_agent_detail")
    const userDetail = parts.find((part: any) => part.type === "tool" && part.id === "call_recall_user_detail")
    expect(agent?.state.status).toBe("completed")
    expect(userDetail?.state.status).toBe("completed")
    const agentText = toolText(agent)
    const userText = toolText(userDetail)
    const agentJSON = JSON.parse(agentText)
    expect(agentJSON.A1.events[0]).toEqual({ type: "text", text: "DETAIL_AGENT_1" })
    const toolEvent = agentJSON.A1.events.find((event: any) => event.type === "tools")
    expect(toolEvent.calls[0]).toMatchObject({ id: "call_detail_real", name: "shell" })
    expect(toolEvent.calls[0].state.status).toBe("completed")
    expect(toolEvent.calls[0].state.input).toEqual({ command: "echo DETAIL_TOOL_INPUT" })
    expect(toolEvent.calls[0].state.content).toEqual([{ type: "text", text: "DETAIL_TOOL_OUTPUT" }])
    expect(agentText).not.toContain("DETAIL_USER_1")
    expect(userText).toContain("DETAIL_USER_1")
    expect(userText).not.toContain("DETAIL_AGENT_1")
  } finally {
    await e2e.close()
  }
})

test("fork keeps stable A IDs and gives the child its own recall", async () => {
  const e2e = await createOpenCodeE2E({ pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist") })
  try {
    const baseSession = await createSession(e2e, "Recall-Fork-Base")
    await prompt(e2e, baseSession, "FORK_BASE")
    const base = (await api<any>(e2e, `/api/experimental/session/${baseSession}/export`)).data
    const user = base.messages.find((message: any) => message.type === "user")
    const assistant = base.messages.find((message: any) => message.type === "assistant")
    const imported = await api<any>(e2e, "/api/experimental/session/import", {
      info: { ...base.info, id: "ses_recall_fork_parent", title: "Recall-Fork-Parent" },
      messages: [
        { ...user, id: "msg_fork_user_1", time: { created: 1000 }, text: "FORK_USER_1", files: [{ data: PNG, mime: "image/png", name: "fork.png", source: { type: "inline" } }] },
        { ...assistant, id: "msg_fork_agent_1", time: { created: 1001, completed: 1002 }, content: [{ type: "text", text: "FORK_AGENT_1" }] },
        { ...user, id: "msg_fork_user_2", time: { created: 1003 }, text: "FORK_USER_2" },
        { ...assistant, id: "msg_fork_agent_2", time: { created: 1004, completed: 1005 }, content: [{ type: "text", text: "FORK_AGENT_2" }] },
      ],
      location: { directory: e2e.workspace },
    })
    const parent = imported.data.id
    await compact(e2e, parent)
    await prompt(e2e, parent, "FORK_PARENT_AFTER")
    const parentExport = await api<any>(e2e, `/api/experimental/session/${parent}/export`)
    const after = parentExport.data.messages.find((message: any) => message.type === "user" && message.text === "FORK_PARENT_AFTER")
    expect(after?.id).toBeString()
    const parentRequest = e2e.proxy.requests
      .filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("FORK_PARENT_AFTER"))
      .at(-1)
    expect(injectedBlock(parentRequest!)).toContain("FORK_USER_1")
    expect(injectedBlock(parentRequest!)).toContain("AGENT: A1")

    const forked = await api<any>(e2e, `/api/session/${parent}/fork`, { before: after.id })
    const child = forked.data.id
    const callID = "call_fork_agent"
    const imageCallID = "call_fork_image"
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "FORK_CHILD_PROBE", sequenceIndex: 0 },
      response: { toolCalls: [
        { id: callID, name: "read_agent_reply_for_recall_message_only", arguments: JSON.stringify({ ids: ["A1"] }) },
        { id: imageCallID, name: "recover_image_for_recall_message_only", arguments: JSON.stringify({ ids: ["U1.0"] }) },
      ] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: callID }, response: { content: "FORK_CHILD_TOOL_OK" } })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: imageCallID }, response: { content: "FORK_IMAGE_OK" } })
    await prompt(e2e, child, "FORK_CHILD_PROBE")
    const childRequest = e2e.proxy.requests
      .filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("FORK_CHILD_PROBE"))
      .at(-1)
    expect(childRequest).toBeDefined()
    const childBlock = injectedBlock(childRequest!)
    expect(childBlock).toContain("FORK_USER_1")
    expect(childBlock).toContain("AGENT: A1")
    expect(childBlock).not.toContain("FORK_PARENT_AFTER")
    expect(childBlock).not.toContain("FORK_USER_2")
    expect(childBlock).toContain("Image-U1.0")
    const childExport = await api<any>(e2e, `/api/experimental/session/${child}/export`)
    const childTool = childExport.data.messages.flatMap((message: any) => message.content ?? []).find((part: any) => part.type === "tool" && part.id === callID)
    const childImage = childExport.data.messages.flatMap((message: any) => message.content ?? []).find((part: any) => part.type === "tool" && part.id === imageCallID)
    expect(childTool?.state.status).toBe("completed")
    expect(childImage?.state.status).toBe("completed")
    expect(toolText(childTool)).toContain("FORK_AGENT_1")
    const paths = JSON.parse(toolText(childImage))
    expect(typeof paths["U1.0"]).toBe("string")
    expect(Buffer.from(fs.readFileSync(paths["U1.0"])).toString("base64")).toBe(PNG)
  } finally {
    await e2e.close()
  }
})

test("deleted A IDs return null instead of reading a stale reply", async () => {
  const e2e = await createOpenCodeE2E({ pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist") })
  try {
    const baseSession = await createSession(e2e, "Recall-Deleted-Base")
    await prompt(e2e, baseSession, "DELETED_BASE")
    const base = (await api<any>(e2e, `/api/experimental/session/${baseSession}/export`)).data
    const user = base.messages.find((message: any) => message.type === "user")
    const assistant = base.messages.find((message: any) => message.type === "assistant")
    const imported = await api<any>(e2e, "/api/experimental/session/import", {
      info: { ...base.info, id: "ses_recall_deleted", title: "Recall-Deleted" },
      messages: [
        { ...user, id: "msg_deleted_1", time: { created: 1000 }, text: "DELETED_USER" },
        { ...assistant, id: "msg_deleted_2", time: { created: 1001, completed: 1002 }, content: [{ type: "text", text: "DELETED_AGENT" }] },
        { ...user, id: "msg_deleted_3", time: { created: 1003 }, text: "DELETED_TAIL" },
        { ...assistant, id: "msg_deleted_4", time: { created: 1004, completed: 1005 }, content: [{ type: "text", text: "DELETED_TAIL_AGENT" }] },
      ],
      location: { directory: e2e.workspace },
    })
    const sessionID = imported.data.id
    await compact(e2e, sessionID)
    await prompt(e2e, sessionID, "DELETED_BEFORE")
    await api(e2e, `/api/session/${sessionID}/revert/stage`, { messageID: "msg_deleted_1" })
    await api(e2e, `/api/session/${sessionID}/revert/commit`, {})
    const callID = "call_deleted_agent"
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "DELETED_PROBE", sequenceIndex: 0 },
      response: { toolCalls: [{ id: callID, name: "read_agent_reply_for_recall_message_only", arguments: JSON.stringify({ ids: ["A1"] }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: callID }, response: { content: "DELETED_TOOL_OK" } })
    await prompt(e2e, sessionID, "DELETED_PROBE")
    const exported = await api<any>(e2e, `/api/experimental/session/${sessionID}/export`)
    const tool = exported.data.messages.flatMap((message: any) => message.content ?? []).find((part: any) => part.type === "tool" && part.id === callID)
    expect(tool?.state.status).toBe("completed")
    expect(JSON.parse(toolText(tool))).toEqual({ A1: null })
    expect(JSON.stringify(tool.state.content)).not.toContain("DELETED_AGENT")
  } finally {
    await e2e.close()
  }
})

test("revert removes image IDs and cached image files", async () => {
  const e2e = await createOpenCodeE2E({ pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist") })
  try {
    const baseSession = await createSession(e2e, "Recall-Revert-Image-Base")
    await prompt(e2e, baseSession, "REVERT_IMAGE_BASE")
    const base = (await api<any>(e2e, `/api/experimental/session/${baseSession}/export`)).data
    const user = base.messages.find((message: any) => message.type === "user")
    const assistant = base.messages.find((message: any) => message.type === "assistant")
    const imported = await api<any>(e2e, "/api/experimental/session/import", {
      info: { ...base.info, id: "ses_recall_revert_image", title: "Recall-Revert-Image" },
      messages: [
        {
          ...user,
          id: "msg_revert_image_1",
          time: { created: 1000 },
          text: "REVERT_IMAGE_USER",
          files: [{ data: PNG, mime: "image/png", name: "revert.png", source: { type: "inline" } }],
        },
        { ...assistant, id: "msg_revert_image_2", time: { created: 1001, completed: 1002 }, content: [{ type: "text", text: "REVERT_IMAGE_AGENT" }] },
        { ...user, id: "msg_revert_image_3", time: { created: 1003 }, text: "REVERT_IMAGE_TAIL" },
        { ...assistant, id: "msg_revert_image_4", time: { created: 1004, completed: 1005 }, content: [{ type: "text", text: "REVERT_IMAGE_TAIL_AGENT" }] },
      ],
      location: { directory: e2e.workspace },
    })
    const sessionID = imported.data.id
    await compact(e2e, sessionID)
    await prompt(e2e, sessionID, "REVERT_IMAGE_BEFORE")
    const beforeCallID = "call_revert_image_before"
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "REVERT_IMAGE_TOOL_BEFORE", sequenceIndex: 0 },
      response: { toolCalls: [{ id: beforeCallID, name: "recover_image_for_recall_message_only", arguments: JSON.stringify({ ids: ["U1.0"] }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: beforeCallID }, response: { content: "REVERT_IMAGE_BEFORE_OK" } })
    await prompt(e2e, sessionID, "REVERT_IMAGE_TOOL_BEFORE")
    const beforeExport = await api<any>(e2e, `/api/experimental/session/${sessionID}/export`)
    const beforePart = beforeExport.data.messages.flatMap((message: any) => message.content ?? []).find((item: any) => item.type === "tool" && item.id === beforeCallID)
    expect(beforePart?.state.status).toBe("completed")
    const beforePaths = JSON.parse(toolText(beforePart))
    const imageDirectory = path.dirname(beforePaths["U1.0"])
    expect(fs.existsSync(imageDirectory)).toBe(true)

    await api(e2e, `/api/session/${sessionID}/revert/stage`, { messageID: "msg_revert_image_1" })
    await api(e2e, `/api/session/${sessionID}/revert/commit`, {})
    await waitFor(async () => !fs.existsSync(imageDirectory), "revert left cached images on disk")

    const afterCallID = "call_revert_image_after"
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "REVERT_IMAGE_TOOL_AFTER", sequenceIndex: 0 },
      response: { toolCalls: [{ id: afterCallID, name: "recover_image_for_recall_message_only", arguments: JSON.stringify({ ids: ["U1.0"] }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: afterCallID }, response: { content: "REVERT_IMAGE_AFTER_OK" } })
    await prompt(e2e, sessionID, "REVERT_IMAGE_TOOL_AFTER")
    const afterExport = await api<any>(e2e, `/api/experimental/session/${sessionID}/export`)
    const afterPart = afterExport.data.messages.flatMap((message: any) => message.content ?? []).find((item: any) => item.type === "tool" && item.id === afterCallID)
    expect(afterPart?.state.status).toBe("completed")
    expect(JSON.parse(toolText(afterPart))).toEqual({ "U1.0": null })
  } finally {
    await e2e.close()
  }
})

test("session deletion removes recall instruction, status, and cached images", async () => {
  const e2e = await createOpenCodeE2E({ pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist") })
  try {
    const baseSession = await createSession(e2e, "Recall-Delete-Base")
    await prompt(e2e, baseSession, "DELETE_RECALL_BASE")
    const base = (await api<any>(e2e, `/api/experimental/session/${baseSession}/export`)).data
    const user = base.messages.find((message: any) => message.type === "user")
    const assistant = base.messages.find((message: any) => message.type === "assistant")
    const imported = await api<any>(e2e, "/api/experimental/session/import", {
      info: { ...base.info, id: "ses_recall_delete", title: "Recall-Delete" },
      messages: [
        {
          ...user,
          id: "msg_recall_delete_1",
          time: { created: 1000 },
          text: "DELETE_RECALL_USER",
          files: [{ data: PNG, mime: "image/png", name: "delete.png", source: { type: "inline" } }],
        },
        { ...assistant, id: "msg_recall_delete_2", time: { created: 1001, completed: 1002 }, content: [{ type: "text", text: "DELETE_RECALL_AGENT" }] },
        { ...user, id: "msg_recall_delete_3", time: { created: 1003 }, text: "DELETE_RECALL_TAIL" },
        { ...assistant, id: "msg_recall_delete_4", time: { created: 1004, completed: 1005 }, content: [{ type: "text", text: "DELETE_RECALL_TAIL_AGENT" }] },
      ],
      location: { directory: e2e.workspace },
    })
    const sessionID = imported.data.id
    await compact(e2e, sessionID)
    await prompt(e2e, sessionID, "DELETE_RECALL_BEFORE")
    const callID = "call_recall_delete_image"
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "DELETE_RECALL_IMAGE", sequenceIndex: 0 },
      response: { toolCalls: [{ id: callID, name: "recover_image_for_recall_message_only", arguments: JSON.stringify({ ids: ["U1.0"] }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: callID }, response: { content: "DELETE_RECALL_IMAGE_OK" } })
    await prompt(e2e, sessionID, "DELETE_RECALL_IMAGE")
    const exported = await api<any>(e2e, `/api/experimental/session/${sessionID}/export`)
    const part = exported.data.messages.flatMap((message: any) => message.content ?? []).find((item: any) => item.type === "tool" && item.id === callID)
    expect(part?.state.status).toBe("completed")
    const paths = JSON.parse(toolText(part))
    expect(typeof paths["U1.0"]).toBe("string")
    const imageDirectory = path.dirname(paths["U1.0"])
    expect(fs.existsSync(imageDirectory)).toBe(true)

    const sqlite = new Database(path.join(e2e.root, "opencode.db"))
    let statusKey: string | undefined
    try {
      const row = sqlite.prepare("SELECT key FROM kv WHERE key LIKE '%recall:status:%' AND key LIKE ?").get(`%${sessionID}%`) as { key: string } | undefined
      statusKey = row?.key
    } finally {
      sqlite.close()
    }
    expect(statusKey).toBeString()

    await deleteSession(e2e, sessionID)
    await waitFor(async () => {
      const db = new Database(path.join(e2e.root, "opencode.db"))
      try {
        const row = db.prepare("SELECT removed FROM instruction_entry WHERE session_id = ? AND key = 'recall.messages'").get(sessionID) as { removed?: unknown } | null
        return row == null || row.removed === 1 || row.removed === true
      } finally {
        db.close()
      }
    }, "session deletion did not remove the recall instruction")
    await waitFor(async () => {
      const db = new Database(path.join(e2e.root, "opencode.db"))
      try {
        return db.prepare("SELECT key FROM kv WHERE key = ?").get(statusKey!) == null
      } finally {
        db.close()
      }
    }, "session deletion did not remove the recall status")
    await waitFor(async () => !fs.existsSync(imageDirectory), "session deletion did not remove cached images")
  } finally {
    await e2e.close()
  }
})

test("recall instructions and tools are isolated across sessions and folders", async () => {
  const e2e = await createOpenCodeE2E({ pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist") })
  try {
    const other = path.join(e2e.workspace, "recall-second-folder")
    await fs.promises.mkdir(other, { recursive: true })
    const baseSession = await createSession(e2e, "Recall-Iso-Base")
    await prompt(e2e, baseSession, "RECALL_ISO_BASE")
    const base = (await api<any>(e2e, `/api/experimental/session/${baseSession}/export`)).data
    const user = base.messages.find((message: any) => message.type === "user")
    const assistant = base.messages.find((message: any) => message.type === "assistant")
    const seed = async (id: string, directory: string, title: string, prefix: string) => {
      const imported = await api<any>(e2e, "/api/experimental/session/import", {
        info: { ...base.info, id, title },
        messages: [
          { ...user, id: `msg_${prefix}_1`, time: { created: 1000 }, text: `${prefix}_U1` },
          { ...assistant, id: `msg_${prefix}_2`, time: { created: 1001, completed: 1002 }, content: [{ type: "text", text: `${prefix}_A1` }] },
          { ...user, id: `msg_${prefix}_3`, time: { created: 1003 }, text: `${prefix}_U2` },
          { ...assistant, id: `msg_${prefix}_4`, time: { created: 1004, completed: 1005 }, content: [{ type: "text", text: `${prefix}_A2` }] },
        ],
        location: { directory },
      })
      return imported.data.id as string
    }
    const first = await seed("ses_recall_iso_a", e2e.workspace, "Recall-Iso-A", "ISO_A")
    const second = await seed("ses_recall_iso_b", other, "Recall-Iso-B", "ISO_B")
    const sibling = await createSession(e2e, "Recall-Iso-Sibling")

    await compact(e2e, first)
    await prompt(e2e, first, "ISO_A_PROBE")
    const firstRequest = e2e.proxy.requests
      .filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("ISO_A_PROBE"))
      .at(-1)
    expect(firstRequest).toBeDefined()
    expect(injectedBlock(firstRequest!)).toContain("ISO_A_U1")

    await prompt(e2e, second, "ISO_B_PROBE")
    const secondRequest = e2e.proxy.requests
      .filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("ISO_B_PROBE"))
      .at(-1)
    expect(secondRequest).toBeDefined()
    expect(JSON.stringify(secondRequest!.messages)).not.toContain("## Earlier conversation")
    const secondEntries = await api<{ data: Array<{ key: string }> }>(e2e, `/api/experimental/session/${second}/instructions/entries`)
    expect(secondEntries.data.some((entry) => entry.key === "recall.messages")).toBe(false)

    await prompt(e2e, sibling, "ISO_SIBLING_PROBE")
    const siblingRequest = e2e.proxy.requests
      .filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("ISO_SIBLING_PROBE"))
      .at(-1)
    expect(siblingRequest).toBeDefined()
    expect(JSON.stringify(siblingRequest!.messages)).not.toContain("## Earlier conversation")

    // The same A1 ID in another session reads that session's row, not the first session's.
    const callID = "call_recall_iso_cross_session"
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "ISO_B_TOOL", sequenceIndex: 0 },
      response: { toolCalls: [{ id: callID, name: "read_agent_reply_for_recall_message_only", arguments: JSON.stringify({ ids: ["A1"] }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: callID }, response: { content: "ISO_B_TOOL_OK" } })
    await prompt(e2e, second, "ISO_B_TOOL")
    const exported = await api<any>(e2e, `/api/experimental/session/${second}/export`)
    const part = exported.data.messages.flatMap((message: any) => message.content ?? []).find((item: any) => item.type === "tool" && item.id === callID)
    expect(part?.state.status).toBe("completed")
    const detail = JSON.stringify(JSON.parse(toolText(part)).A1)
    expect(detail).toContain("ISO_B_A1")
    expect(detail).not.toContain("ISO_A_A1")
  } finally {
    await e2e.close()
  }
})

test("two OpenCode instances do not share recall instructions", async () => {
  const first = await createOpenCodeE2E({ pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist") })
  const second = await createOpenCodeE2E({ pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist") })
  try {
    const firstSession = await createSession(first, "Recall-Instance-A")
    await prompt(first, firstSession, "INSTANCE_RECALL_A1")
    await prompt(first, firstSession, "INSTANCE_RECALL_A2")
    await compact(first, firstSession)
    await prompt(first, firstSession, "INSTANCE_RECALL_A_PROBE")
    const firstRequest = first.proxy.requests
      .filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("INSTANCE_RECALL_A_PROBE"))
      .at(-1)
    expect(firstRequest).toBeDefined()
    expect(injectedBlock(firstRequest!)).toContain("INSTANCE_RECALL_A1")

    const secondSession = await createSession(second, "Recall-Instance-B")
    await prompt(second, secondSession, "INSTANCE_RECALL_B_PROBE")
    const secondRequest = second.proxy.requests
      .filter((request) => request.kind === "primary" && JSON.stringify(request.messages).includes("INSTANCE_RECALL_B_PROBE"))
      .at(-1)
    expect(secondRequest).toBeDefined()
    expect(JSON.stringify(secondRequest!.messages)).not.toContain("## Earlier conversation")
    const entries = await api<{ data: Array<{ key: string }> }>(second, `/api/experimental/session/${secondSession}/instructions/entries`)
    expect(entries.data.some((entry) => entry.key === "recall.messages")).toBe(false)
  } finally {
    await first.close()
    await second.close()
  }
})

test("recall migrates old instruction format exactly once", async () => {
  const e2e = await createOpenCodeE2E({ pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist") })
  try {
    const baseSession = await createSession(e2e, "Recall-Migrate-Base")
    await prompt(e2e, baseSession, "MIGRATE_BASE")
    const base = (await api<any>(e2e, `/api/experimental/session/${baseSession}/export`)).data
    const user = base.messages.find((message: any) => message.type === "user")
    const assistant = base.messages.find((message: any) => message.type === "assistant")
    const imported = await api<any>(e2e, "/api/experimental/session/import", {
      info: { ...base.info, id: "ses_recall_migrate", title: "Recall-Migrate" },
      messages: [
        { ...user, id: "msg_migrate_1", time: { created: 1000 }, text: "MIGRATE_USER_1" },
        { ...assistant, id: "msg_migrate_2", time: { created: 1001, completed: 1002 }, content: [{ type: "text", text: "MIGRATE_AGENT_1" }] },
        { ...user, id: "msg_migrate_3", time: { created: 1003 }, text: "MIGRATE_USER_2" },
        { ...assistant, id: "msg_migrate_4", time: { created: 1004, completed: 1005 }, content: [{ type: "text", text: "MIGRATE_AGENT_2" }] },
      ],
      location: { directory: e2e.workspace },
    })
    const sessionID = imported.data.id
    await compact(e2e, sessionID)
    await prompt(e2e, sessionID, "MIGRATE_BEFORE")
    const entriesPath = `/api/experimental/session/${sessionID}/instructions/entries`
    const readEntry = async () => {
      const result = await api<{ data: Array<{ key: string; value?: unknown }> }>(e2e, entriesPath)
      return result.data.find((entry) => entry.key === "recall.messages")?.value
    }
    const migrated = await readEntry()
    expect(typeof migrated).toBe("string")
    // Simulate a 1.0.47 entry and a status written before format/text existed.
    const sqlite = new Database(path.join(e2e.root, "opencode.db"))
    try {
      sqlite.prepare("UPDATE instruction_entry SET value = ? WHERE session_id = ? AND key = 'recall.messages'").run(
        JSON.stringify("## Earlier conversation (old)\nOLD_RECALL_FORMAT\nAGENT: old-full-text"),
        sessionID,
      )
      const rows = sqlite.prepare("SELECT key, value FROM kv WHERE key LIKE '%:recall:status:%'").all() as Array<{ key: string; value: string }>
      const row = rows.find((item) => item.key.endsWith(`:recall:status:${sessionID}`))
      expect(row).toBeDefined()
      const old = JSON.parse(row!.value) as Record<string, unknown>
      delete old.text
      delete old.format
      sqlite.prepare("UPDATE kv SET value = ? WHERE key = ?").run(JSON.stringify(old), row!.key)
    } finally {
      sqlite.close()
    }
    // A real upgrade starts a fresh plugin process with an empty in-memory status cache.
    await e2e.restart()

    await prompt(e2e, sessionID, "MIGRATE_PROBE")
    const request = e2e.proxy.requests
      .filter((item) => item.kind === "primary" && JSON.stringify(item.messages).includes("MIGRATE_PROBE"))
      .at(-1)
    expect(request).toBeDefined()
    const block = injectedBlock(request!)
    expect(block).toContain("AGENT: A1")
    expect(block).toContain("read_agent_reply_for_recall_message_only")
    expect(block).not.toContain("OLD_RECALL_FORMAT")
    const after = await readEntry()
    expect(String(after)).toContain("read_agent_reply_for_recall_message_only")
    const firstHash = new Bun.CryptoHasher("sha256").update(JSON.stringify(after)).digest("hex")
    const sqliteAfter = new Database(path.join(e2e.root, "opencode.db"))
    try {
      const rows = sqliteAfter.prepare("SELECT value FROM kv WHERE key LIKE '%:recall:status:%'").all() as Array<{ value: string }>
      const status = rows.map((item) => JSON.parse(item.value) as Record<string, unknown>).find((item) => item.sessionID === sessionID)
      expect(status?.format).toBe(5)
    } finally {
      sqliteAfter.close()
    }
    await prompt(e2e, sessionID, "MIGRATE_AFTER")
    expect(new Bun.CryptoHasher("sha256").update(JSON.stringify(await readEntry())).digest("hex")).toBe(firstHash)
  } finally {
    await e2e.close()
  }
})

test("recall panel RPC returns the exact instruction and currently injected turns", async () => {
  const e2e = await createOpenCodeE2E({ pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist") })
  try {
    const conversation = await seedConversation(e2e, { turns: 12, prefix: "RRPC" })
    await prompt(e2e, conversation.sessionID, "--- [U999] 2026-01-01T00:00:00.000Z --- FAKE_ANCHOR")
    await compact(e2e, conversation.sessionID)
    await prompt(e2e, conversation.sessionID, "RRPC_AFTER")
    const entries = await api<{ data: Array<{ key: string; value?: string }> }>(
      e2e,
      `/api/experimental/session/${conversation.sessionID}/instructions/entries`,
    )
    const instruction = entries.data.find((entry) => entry.key === "recall.messages")?.value ?? ""
    expect(instruction).toContain("## Earlier conversation")

    const panel = await rpcRecall<{ output: { text: string; chars: number; turns: Array<{ seq: number; text: string; createdAt: number }> } }>(
      e2e,
      "panel",
      { sessionID: conversation.sessionID, directory: e2e.workspace },
    )
    expect(panel.output.text).toBe(instruction)
    expect(panel.output.chars).toBe(instruction.length)
    const anchors = [...instruction.matchAll(/^--- \[U(\d+)\] /gm)].map((match) => Number(match[1]))
    expect(panel.output.turns.map((turn) => turn.seq)).toEqual(anchors)
    expect(panel.output.turns.length).toBeGreaterThan(0)
    expect(panel.output.turns.some((turn) => turn.seq === 999)).toBe(false)
    expect(panel.output.turns.some((turn) => turn.text.includes("RRPC_USER_"))).toBe(true)
    expect(panel.output.turns[0].createdAt).toBeGreaterThan(0)

    const usage = await rpcRecall<{ output: { turns: number; chars: number } }>(
      e2e,
      "usage",
      { sessionID: conversation.sessionID, directory: e2e.workspace },
    )
    expect(usage.output).toEqual({ turns: anchors.length, chars: instruction.length })

    const wrongSession = await fetch(`${e2e.baseURL}/api/rpc/max10240.recall/panel?${new URLSearchParams({ "location[directory]": e2e.workspace })}`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ input: { sessionID: "ses_missing", directory: e2e.workspace } }),
    })
    expect(wrongSession.ok).toBe(false)
    expect(await wrongSession.text()).toContain("Session not in directory")
  } finally {
    await e2e.close()
  }
})

test("recall keeps the newest whole user turns when the instruction exceeds 64K", async () => {
  const e2e = await createOpenCodeE2E({ pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist") })
  try {
    const baseSession = await createSession(e2e, "Recall-Budget-Base")
    await prompt(e2e, baseSession, "RECALL_BUDGET_BASE")
    const base = (await api<any>(e2e, `/api/experimental/session/${baseSession}/export`)).data
    const user = base.messages.find((message: any) => message.type === "user")
    const assistant = base.messages.find((message: any) => message.type === "assistant")
    const idle = base.messages.find((message: any) => message.type === "idle")
    const messages: any[] = []
    for (let index = 0; index < 32; index++) {
      const seq = index * 3 + 1
      messages.push({ ...user, id: `msg_budget_${seq}`, time: { created: 1000 + seq }, text: `BUDGET_USER_${String(index).padStart(2, "0")}_` + "Z".repeat(5_000) })
      messages.push({ ...assistant, id: `msg_budget_${seq + 1}`, time: { created: 1001 + seq, completed: 1002 + seq }, content: [{ type: "text", text: `BUDGET_AGENT_${String(index).padStart(2, "0")}` }] })
      messages.push({ ...idle, id: `msg_budget_${seq + 2}`, time: { created: 1003 + seq } })
    }
    const imported = await api<any>(e2e, "/api/experimental/session/import", {
      info: { ...base.info, id: "ses_recall_budget", title: "Recall-Budget" },
      messages,
      location: { directory: e2e.workspace },
    })
    const sessionID = imported.data.id as string
    await compact(e2e, sessionID)
    await prompt(e2e, sessionID, "RECALL_BUDGET_AFTER")
    const entries = await api<{ data: Array<{ key: string; value?: string }> }>(e2e, `/api/experimental/session/${sessionID}/instructions/entries`)
    const instruction = entries.data.find((entry) => entry.key === "recall.messages")?.value ?? ""
    expect(instruction).toContain("## Earlier conversation")

    const db = await openDB(path.join(e2e.root, "opencode.db"))
    expect(db).toBeDefined()
    const boundary = latestCompaction(db!, sessionID)
    expect(boundary?.keepSeq).toBeNumber()
    const users = readMessages(db!, sessionID)
      .filter((message) => message.type === "user")
      .sort((left, right) => right.seq - left.seq)
    const pre = users.filter((message) => message.seq < boundary!.keepSeq!)
    const kept = users.filter((message) => message.seq >= boundary!.keepSeq!)
    const total = pre.reduce((sum, message) => sum + String(message.data.text ?? "").length, 0)
    expect(total).toBeGreaterThan(64 * 1024)
    const anchors = [...instruction.matchAll(/^--- \[U(\d+)\] \d{4}-\d{2}-\d{2}T[^\n]* ---\nUSER:/gm)].map((match) => Number(match[1]))
    expect(anchors.length).toBeGreaterThan(0)
    expect(anchors.length).toBeLessThan(pre.length)
    expect(anchors).toEqual(pre.slice(0, anchors.length).map((message) => message.seq))
    expect(instruction.length).toBeLessThanOrEqual(64 * 1024)
    for (const message of pre.slice(0, anchors.length)) expect(instruction).toContain(String(message.data.text ?? ""))
    for (const message of pre.slice(anchors.length)) expect(instruction).not.toContain(String(message.data.text ?? ""))
    for (const message of pre.slice(0, anchors.length)) expect(instruction).toContain(`AGENT: A${message.seq}`)
    for (const message of kept) expect(instruction).not.toContain(String(message.data.text ?? ""))
    db!.close()
  } finally {
    await e2e.close()
  }
})

test("a new compaction moves the previous kept tail into Recall", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn/dist"),
    configure(config) {
      config.compaction = { auto: false, keep: { tokens: 1_000 } }
    },
  })
  try {
    const conversation = await seedConversation(e2e, { turns: 10, prefix: "DOUBLE" })
    const sessionID = conversation.sessionID
    await compact(e2e, sessionID)
    await prompt(e2e, sessionID, "DOUBLE_AFTER_0")
    const db = await openDB(path.join(e2e.root, "opencode.db"))
    expect(db).toBeDefined()
    const firstBoundary = latestCompaction(db!, sessionID)
    expect(firstBoundary?.keepSeq).toBeNumber()
    const before = readMessages(db!, sessionID).filter((message) => message.type === "user")
    const previouslyKept = before.filter((message) => message.seq >= firstBoundary!.keepSeq!)
    expect(previouslyKept.length).toBeGreaterThan(0)

    await prompt(e2e, sessionID, `DOUBLE_LONG_${"L".repeat(3_000)}`)
    await prompt(e2e, sessionID, "DOUBLE_AFTER_1")
    await compact(e2e, sessionID)
    await prompt(e2e, sessionID, "DOUBLE_AFTER_2")
    const secondBoundary = latestCompaction(db!, sessionID)
    expect(secondBoundary?.keepSeq).toBeNumber()
    expect(secondBoundary!.keepSeq!).toBeGreaterThan(firstBoundary!.keepSeq!)

    const instructionEntries = await api<{ data: Array<{ key: string; value?: string }> }>(
      e2e,
      `/api/experimental/session/${sessionID}/instructions/entries`,
    )
    const instruction = instructionEntries.data.find((entry) => entry.key === "recall.messages")?.value ?? ""
    const expected = readMessages(db!, sessionID)
      .filter((message) => message.type === "user" && message.seq < secondBoundary!.keepSeq!)
      .map((message) => message.seq)
      .sort((left, right) => right - left)
    const anchors = [...instruction.matchAll(/^--- \[U(\d+)\] \d{4}-\d{2}-\d{2}T[^\n]* ---\nUSER:/gm)].map((match) => Number(match[1]))
    expect(anchors).toEqual(expected)
    for (const message of previouslyKept.filter((item) => item.seq < secondBoundary!.keepSeq!)) {
      expect(instruction).toContain(`--- [U${message.seq}]`)
      expect(instruction).toContain(String(message.data.text ?? "").trim())
    }
    db!.close()
  } finally {
    await e2e.close()
  }
})
