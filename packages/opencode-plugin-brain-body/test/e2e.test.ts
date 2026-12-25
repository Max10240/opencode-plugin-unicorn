import { expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { applyByteDelta } from "../../opencode-plugin-session-record/src/wire.js"
import { createOpenCodeE2E, type OpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, headers, prompt } from "../../opencode-plugin-show-img/test/e2e-utils.js"
import {
  ASK_BODY_DESCRIPTION,
  ASK_BODY_TOOL,
  BODY_SESSION_PERMISSIONS,
  BRAIN_AGENT_ID,
  BRAIN_SYSTEM_PROMPT,
  CROSS_SESSION_TOOL_IDS,
  READ_SHARED_DESCRIPTION,
  READ_SHARED_TOOL,
  REPLY_TO_BRAIN_TOOL,
} from "../src/protocol.js"
import { formatBrainTask } from "../src/protocol.js"

setDefaultTimeout(180_000)

const RECORD_RPC = "max10240.session-record"
type Recording = { recordingID: string; sessionID: string; path: string; calls: number; status: string }
type IndexRecord = { seq: number; chain: string; mode: "full" | "delta"; base?: number; machine: string }

async function waitFor<T>(check: () => Promise<T | false | undefined>, label: string, timeout = 30_000): Promise<T> {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    const value = await check().catch(() => undefined)
    if (value) return value
    await Bun.sleep(75)
  }
  throw new Error("Timed out waiting for " + label)
}

function recordQuery(e2e: OpenCodeE2E) {
  return "?" + new URLSearchParams({ "location[directory]": e2e.workspace }).toString()
}

async function rpc<T>(e2e: OpenCodeE2E, method: string, input: unknown): Promise<T> {
  const result = await api<{ output?: T }>(e2e, `/api/rpc/${RECORD_RPC}/${method}${recordQuery(e2e)}`, { input })
  return result.output as T
}

async function startRecording(e2e: OpenCodeE2E, sessionID: string): Promise<Recording> {
  await waitFor(async () => {
    await rpc(e2e, "list", {})
    return true
  }, "session-record RPC")
  const result = await rpc<{ recording: Recording }>(e2e, "start", { sessionID })
  return result.recording
}

async function readRecordedPrimaryBodies(recordingPath: string): Promise<Array<Record<string, any>>> {
  const indexText = await readFile(path.join(recordingPath, "requests.jsonl"), "utf8")
  const records = indexText.split("\n").filter(Boolean).map((line) => JSON.parse(line) as IndexRecord)
  const bodies: Array<Record<string, any>> = []
  let base: Buffer | undefined
  for (const record of records.filter((entry) => entry.chain === "primary")) {
    if (record.mode === "full") {
      base = await readFile(path.join(recordingPath, record.machine))
    } else {
      if (!base) throw new Error("Delta without full base")
      const delta = JSON.parse(await readFile(path.join(recordingPath, record.machine), "utf8"))
      base = applyByteDelta(base, delta)
    }
    bodies.push(JSON.parse(base.toString("utf8")) as Record<string, any>)
  }
  return bodies
}

function toolNames(body: any): string[] {
  return (body.tools ?? []).map((tool: any) => tool.function?.name ?? tool.name).filter(Boolean)
}

function toolDescription(body: any, name: string): string | undefined {
  const tool = (body.tools ?? []).find((entry: any) => (entry.function?.name ?? entry.name) === name)
  return tool?.function?.description ?? tool?.description
}

function systemTexts(body: any): string[] {
  return (body.messages ?? [])
    .filter((message: any) => message.role === "system" || message.role === "developer")
    .map((message: any) => typeof message.content === "string" ? message.content : JSON.stringify(message.content))
}

function lastUserText(body: any): string {
  const user = [...(body.messages ?? [])].reverse().find((message: any) => message.role === "user")
  return typeof user?.content === "string" ? user.content : JSON.stringify(user?.content)
}

async function renameSession(e2e: OpenCodeE2E, sessionID: string, title: string): Promise<void> {
  const response = await fetch(`${e2e.baseURL}/api/session/${sessionID}`, {
    method: "PATCH",
    headers: headers(),
    body: JSON.stringify({ title }),
  })
  if (!response.ok) throw new Error(`Renaming ${sessionID} failed (${response.status}): ${await response.text()}`)
}

async function sessionTitle(e2e: OpenCodeE2E, sessionID: string): Promise<string | undefined> {
  const info = await api<{ data: { title?: string } }>(e2e, `/api/session/${sessionID}`)
  return info.data.title
}

async function waitForBrainAgent(e2e: OpenCodeE2E): Promise<void> {
  await waitFor(async () => {
    const agents = await api<{ data: Array<{ id: string }> }>(e2e, `/api/agent?${new URLSearchParams({ "location[directory]": e2e.workspace })}`)
    return agents.data.some((agent) => agent.id === BRAIN_AGENT_ID)
  }, "brain agent registered")
}

async function sessionIDs(e2e: OpenCodeE2E): Promise<string[]> {
  const query = "?" + new URLSearchParams({ "location[directory]": e2e.workspace }).toString()
  const result = await api<{ data: Array<{ id: string }> }>(e2e, `/api/session${query}`)
  return result.data.map((item) => item.id)
}

test("Brain directs a lazily-created default Body, reads only shared files, hides IDs, and recorded requests keep the override", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, ".."),
    configure(config) {
      config.model = "openai/gpt-5.6-luna"
      config.plugins.push({ package: path.resolve(import.meta.dir, "../../opencode-plugin-session-record") })
    },
  })
  try {
    const git = Bun.spawnSync(["git", "init", "-q"], { cwd: e2e.workspace })
    expect(git.exitCode).toBe(0)

    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_BRAIN_START_1", sequenceIndex: 0 },
      response: { toolCalls: [{ id: "call_ask_1", name: ASK_BODY_TOOL, arguments: JSON.stringify({ message: "E2E_TASK_1" }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_ask_1" }, response: { content: "BRAIN_DISPATCHED_1" } })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: /E2E_TASK_1/, sequenceIndex: 0 },
      response: { toolCalls: [{ id: "call_reply_1", name: REPLY_TO_BRAIN_TOOL, arguments: JSON.stringify({ message: "E2E_REPORT_1" }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_reply_1" }, response: { content: "BODY_FINISHED_1" } })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_BRAIN_READ", sequenceIndex: 0 },
      response: { toolCalls: [{ id: "call_read_1", name: READ_SHARED_TOOL, arguments: JSON.stringify({ path: "report.txt" }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_read_1" }, response: { content: "BRAIN_READ_FINISHED" } })

    await waitForBrainAgent(e2e)
    const created = await api<{ data: { id: string } }>(e2e, "/api/session", {
      title: "Brain E2E",
      agent: BRAIN_AGENT_ID,
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: e2e.workspace },
    })
    const brainID = created.data.id
    const recording = await startRecording(e2e, brainID)

    await prompt(e2e, brainID, "E2E_BRAIN_START_1")

    const brainWake = await waitFor(async () => {
      return e2e.proxy.mock.getRequests().find((entry) => JSON.stringify(entry.body).includes("Message from your Body:\\nE2E_REPORT_1"))
    }, "Brain wake request with Body report")
    const mappedRequests = e2e.proxy.mock.getRequests().map((entry) => entry.body as any)
    const initialBrainBody = mappedRequests.find((body) => JSON.stringify(body).includes("E2E_BRAIN_START_1"))
    const bodyRequest = mappedRequests.find((body) => {
      const text = JSON.stringify(body.messages ?? [])
      return text.includes("E2E_TASK_1") && toolNames(body).includes(REPLY_TO_BRAIN_TOOL)
    })
    expect(initialBrainBody).toBeDefined()
    expect(bodyRequest).toBeDefined()
    expect(brainWake).toBeDefined()

    const ids = await waitFor(async () => {
      const list = await sessionIDs(e2e)
      return list.length >= 2 ? list : false
    }, "Body session appears in the project")
    const bodyID = ids.find((id) => id !== brainID)!
    expect(ids).toHaveLength(2)
    const bodyInfo = await api<{ data: { title?: string; model?: { providerID?: string; id?: string }; metadata?: Record<string, unknown> } }>(e2e, `/api/session/${bodyID}`)
    expect(bodyInfo.data.title).toBe("Body For Brain E2E")
    expect(bodyInfo.data.model).toMatchObject({ providerID: "openai", id: "gpt-5.6-luna" })
    expect(bodyInfo.data.metadata?.cmuxNotify).toBe("muted")

    const root = path.join(e2e.workspace, ".opencode-plugin-brain")
    const shareKeys = await readdir(root)
    expect(shareKeys).toHaveLength(1)
    const sharedDirectory = path.join(root, shareKeys[0]!)
    expect(shareKeys[0]).not.toBe(brainID)
    expect(shareKeys[0]).not.toBe(bodyID)
    expect(await readFile(path.join(e2e.workspace, ".git/info/exclude"), "utf8")).toContain(".opencode-plugin-brain/")
    await expect(readFile(path.join(e2e.workspace, ".gitignore"), "utf8")).rejects.toThrow()

    expect(toolNames(initialBrainBody!)).toEqual([ASK_BODY_TOOL, READ_SHARED_TOOL])
    expect(toolDescription(initialBrainBody!, ASK_BODY_TOOL)).toBe(ASK_BODY_DESCRIPTION)
    expect(toolDescription(initialBrainBody!, READ_SHARED_TOOL)).toBe(READ_SHARED_DESCRIPTION)
    expect(systemTexts(initialBrainBody!)).toEqual([BRAIN_SYSTEM_PROMPT])
    expect(toolNames(brainWake!.body as any)).toEqual([ASK_BODY_TOOL, READ_SHARED_TOOL])
    expect(systemTexts(brainWake!.body as any)).toEqual([BRAIN_SYSTEM_PROMPT])

    expect(lastUserText(bodyRequest!)).toBe(formatBrainTask("E2E_TASK_1", sharedDirectory))
    expect(toolNames(bodyRequest!)).toContain(REPLY_TO_BRAIN_TOOL)
    expect(toolNames(bodyRequest!)).toContain("read")
    expect(toolNames(bodyRequest!)).not.toContain(ASK_BODY_TOOL)
    expect(toolNames(bodyRequest!)).not.toContain(READ_SHARED_TOOL)
    expect(toolNames(bodyRequest!)).not.toContain("question")
    expect(toolNames(bodyRequest!)).not.toContain("send_message_across_sessions")
    expect(JSON.stringify(bodyRequest)).not.toContain(brainID)
    expect(JSON.stringify(bodyRequest)).not.toContain(bodyID)

    expect(lastUserText(brainWake!.body as any)).toBe("Message from your Body:\nE2E_REPORT_1")
    expect(JSON.stringify(brainWake!.body)).not.toContain(brainID)
    expect(JSON.stringify(brainWake!.body)).not.toContain(bodyID)

    await writeFile(path.join(sharedDirectory, "report.txt"), "SHARED_REVIEW_CONTENT\n")
    await prompt(e2e, brainID, "E2E_BRAIN_READ")
    await waitFor(async () => {
      const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(e2e, `/api/experimental/session/${brainID}/export`)
      const serialized = JSON.stringify(exported.data.messages)
      return serialized.includes("SHARED_REVIEW_CONTENT") && serialized.includes("BRAIN_READ_FINISHED")
    }, "Brain read tool result and final answer")

    const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(e2e, `/api/experimental/session/${brainID}/export`)
    const readPart = exported.data.messages.flatMap((message) => message.content ?? []).find((part: any) => part.type === "tool" && part.name === READ_SHARED_TOOL)
    expect(readPart?.state?.status).toBe("completed")
    expect(JSON.stringify(readPart?.state?.content ?? readPart?.state)).toContain("SHARED_REVIEW_CONTENT")

    await waitFor(async () => {
      const result = await rpc<{ recording: Recording }>(e2e, "get", { recordingID: recording.recordingID })
      return result.recording.calls >= 5 ? result.recording : false
    }, "session-record captured all Brain requests")
    await rpc(e2e, "stop", { recordingID: recording.recordingID })
    const recordedBodies = await readRecordedPrimaryBodies(recording.path)
    expect(recordedBodies.length).toBeGreaterThanOrEqual(5)
    for (const body of recordedBodies) {
      expect(toolNames(body)).toEqual([ASK_BODY_TOOL, READ_SHARED_TOOL])
      expect(toolDescription(body, ASK_BODY_TOOL)).toBe(ASK_BODY_DESCRIPTION)
      expect(toolDescription(body, READ_SHARED_TOOL)).toBe(READ_SHARED_DESCRIPTION)
      expect(systemTexts(body)).toEqual([BRAIN_SYSTEM_PROMPT])
      const serialized = JSON.stringify(body)
      expect(serialized).not.toContain(brainID)
      expect(serialized).not.toContain(bodyID)
    }
    expect(recordedBodies.some((body) => lastUserText(body) === "Message from your Body:\nE2E_REPORT_1")).toBe(true)
    expect(recordedBodies.some((body) => JSON.stringify(body.messages).includes("SHARED_REVIEW_CONTENT"))).toBe(true)
  } finally {
    await e2e.close()
  }
})

async function deleteSession(e2e: OpenCodeE2E, sessionID: string): Promise<void> {
  const response = await fetch(`${e2e.baseURL}/api/session/${sessionID}`, { method: "DELETE", headers: headers() })
  if (!response.ok && response.status !== 404) throw new Error(`DELETE session failed (${response.status}): ${await response.text()}`)
}

async function shareDirectories(e2e: OpenCodeE2E): Promise<string[]> {
  try {
    return await readdir(path.join(e2e.workspace, ".opencode-plugin-brain"))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
}

function addTurnFixtures(e2e: OpenCodeE2E, turn: string, task: string, report: string): void {
  const askID = `call_ask_${task}`
  const replyID = `call_reply_${task}`
  e2e.proxy.mock.prependFixture({
    match: { userMessage: new RegExp(turn), sequenceIndex: 0 },
    response: { toolCalls: [{ id: askID, name: ASK_BODY_TOOL, arguments: JSON.stringify({ message: task }) }] },
  })
  e2e.proxy.mock.prependFixture({ match: { toolCallId: askID }, response: { content: `DISPATCHED_${task}` } })
  e2e.proxy.mock.prependFixture({
    match: { userMessage: new RegExp(task), sequenceIndex: 0 },
    response: { toolCalls: [{ id: replyID, name: REPLY_TO_BRAIN_TOOL, arguments: JSON.stringify({ message: report }) }] },
  })
  e2e.proxy.mock.prependFixture({ match: { toolCallId: replyID }, response: { content: `DONE_${task}` } })
}

test("binding survives restart, forks get their own Body, and deleting Body or Brain cleans up and recovers", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, ".."),
    configure(config) {
      config.model = "openai/gpt-5.6-luna"
    },
  })
  try {
    addTurnFixtures(e2e, "LC_TURN_1", "LC_TASK_1", "LC_REPORT_1")
    addTurnFixtures(e2e, "LC_TURN_2", "LC_TASK_2", "LC_REPORT_2")
    addTurnFixtures(e2e, "LC_TURN_FORK", "LC_TASK_FORK", "LC_REPORT_FORK")
    addTurnFixtures(e2e, "LC_TURN_3", "LC_TASK_3", "LC_REPORT_3")

    await waitForBrainAgent(e2e)
    const created = await api<{ data: { id: string } }>(e2e, "/api/session", {
      title: "Lifecycle Brain",
      agent: BRAIN_AGENT_ID,
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: e2e.workspace },
    })
    const brainID = created.data.id

    await prompt(e2e, brainID, "LC_TURN_1")
    await waitFor(async () => e2e.proxy.mock.getRequests().some((entry) => JSON.stringify(entry.body).includes("Message from your Body:\\nLC_REPORT_1")), "first report")
    const ids = await waitFor(async () => {
      const list = await sessionIDs(e2e)
      return list.length === 2 ? list : false
    }, "initial Brain and Body")
    const body1 = ids.find((id) => id !== brainID)!
    expect(await shareDirectories(e2e)).toHaveLength(1)

    // The persisted binding and its directory survive a full server restart.
    await e2e.restart()
    await prompt(e2e, brainID, "LC_TURN_2")
    await waitFor(async () => e2e.proxy.mock.getRequests().some((entry) => JSON.stringify(entry.body).includes("Message from your Body:\\nLC_REPORT_2")), "report after restart")
    expect((await sessionIDs(e2e)).sort()).toEqual(ids.sort())
    const bodyAfterRestart = e2e.proxy.mock.getRequests().map((entry) => entry.body as any).find((body) => JSON.stringify(body.messages ?? []).includes("LC_TASK_2") && toolNames(body).includes(REPLY_TO_BRAIN_TOOL))
    expect(bodyAfterRestart).toBeDefined()
    expect(toolNames(bodyAfterRestart!)).toContain(REPLY_TO_BRAIN_TOOL)
    expect(toolNames(bodyAfterRestart!)).not.toContain(ASK_BODY_TOOL)
    expect(toolNames(bodyAfterRestart!)).not.toContain(READ_SHARED_TOOL)

    // A forked Brain has a new session ID and lazily gets its own Body and shared directory.
    const forked = await api<{ data: { id: string } }>(e2e, `/api/session/${brainID}/fork`, {})
    const forkBrain = forked.data.id
    expect(forkBrain).not.toBe(brainID)
    await prompt(e2e, forkBrain, "LC_TURN_FORK")
    await waitFor(async () => e2e.proxy.mock.getRequests().some((entry) => JSON.stringify(entry.body).includes("Message from your Body:\\nLC_REPORT_FORK")), "fork report")
    const afterFork = await waitFor(async () => {
      const list = await sessionIDs(e2e)
      return list.length === 4 ? list : false
    }, "fork Brain and its own Body")
    expect(afterFork).toContain(body1)
    expect(await shareDirectories(e2e)).toHaveLength(2)

    // Deleting the fork cleans up only its binding and shared directory.
    await deleteSession(e2e, forkBrain)
    await waitFor(async () => (await shareDirectories(e2e)).length === 1, "fork shared directory cleanup")
    expect(await shareDirectories(e2e)).toHaveLength(1)

    // Deleting the original Body removes the binding and directory; the next ask creates a fresh Body.
    await deleteSession(e2e, body1)
    await waitFor(async () => (await shareDirectories(e2e)).length === 0, "Body shared directory cleanup")
    await prompt(e2e, brainID, "LC_TURN_3")
    await waitFor(async () => e2e.proxy.mock.getRequests().some((entry) => JSON.stringify(entry.body).includes("Message from your Body:\\nLC_REPORT_3")), "report after Body recreation")
    const afterRecreate = await waitFor(async () => {
      const list = await sessionIDs(e2e)
      return list.length === 3 ? list : false
    }, "replacement Body session")
    const replacement = afterRecreate.find((id) => id !== brainID && id !== body1 && id !== forkBrain)!
    expect(replacement).not.toBe(body1)
    expect(await shareDirectories(e2e)).toHaveLength(1)

    // Deleting the Brain removes its shared directory.
    await deleteSession(e2e, brainID)
    await waitFor(async () => (await shareDirectories(e2e)).length === 0, "Brain shared directory cleanup")
  } finally {
    await e2e.close()
  }
})

test("Unicorn standalone integration hides overlapping cross-session tools from Body only", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn"),
    pluginOptions: {
      features: {
        recommendedOpencodeConfig: false,
        sessionRecord: false,
        imageGen: false,
        notepad: false,
        showImg: false,
        promptSearch: false,
        sessionSearch: false,
        sensitiveEncrypt: false,
        sensitiveProtection: false,
        opencodeGoUsage: false,
        infiniteLoop: false,
        delayedQueue: false,
        retry: false,
        recall: false,
        memories: false,
        collapseTranscript: false,
        cmuxNotify: false,
        ttft: false,
        nonBlocking: false,
      },
    },
    configure(config) {
      config.model = "openai/gpt-5.6-luna"
    },
  })
  try {
    addTurnFixtures(e2e, "UNI_TURN_1", "UNI_TASK_1", "UNI_REPORT_1")
    await waitForBrainAgent(e2e)
    const created = await api<{ data: { id: string } }>(e2e, "/api/session", {
      title: "Unicorn Brain",
      agent: BRAIN_AGENT_ID,
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: e2e.workspace },
    })
    await prompt(e2e, created.data.id, "UNI_TURN_1")
    await waitFor(async () => e2e.proxy.mock.getRequests().some((entry) => JSON.stringify(entry.body).includes("Message from your Body:\\nUNI_REPORT_1")), "Unicorn Body report")
    const bodies = e2e.proxy.mock.getRequests().map((entry) => entry.body as any)
    const brainBody = bodies.find((body) => JSON.stringify(body.messages ?? []).includes("UNI_TURN_1"))
    const bodyRequest = bodies.find((body) => JSON.stringify(body.messages ?? []).includes("UNI_TASK_1") && toolNames(body).includes(REPLY_TO_BRAIN_TOOL))
    expect(brainBody).toBeDefined()
    expect(bodyRequest).toBeDefined()
    expect(toolNames(brainBody!)).toEqual([ASK_BODY_TOOL, READ_SHARED_TOOL])
    expect(systemTexts(brainBody!)).toEqual([BRAIN_SYSTEM_PROMPT])
    expect(toolNames(bodyRequest!)).toContain(REPLY_TO_BRAIN_TOOL)
    expect(toolNames(bodyRequest!)).toContain("read")
    expect(toolNames(bodyRequest!)).toContain("send_message_across_sessions")
    for (const hidden of [ASK_BODY_TOOL, READ_SHARED_TOOL, "list_online_sessions", "opencode_session_create", "opencode_session_prompt"]) {
      expect(toolNames(bodyRequest!)).not.toContain(hidden)
    }

    // Ordinary sessions keep the existing cross-session tools and never see Brain/Body tools.
    const normal = await api<{ data: { id: string } }>(e2e, "/api/session", {
      title: "Ordinary",
      agent: "compaction-e2e",
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: e2e.workspace },
    })
    await prompt(e2e, normal.data.id, "UNI_NORMAL_TURN")
    const normalBody = await waitFor(async () => e2e.proxy.mock.getRequests().map((entry) => entry.body as any).find((body) => JSON.stringify(body.messages ?? []).includes("UNI_NORMAL_TURN")), "ordinary request")
    expect(toolNames(normalBody)).toContain("send_message_across_sessions")
    expect(toolNames(normalBody)).toContain("list_online_sessions")
    for (const hidden of [ASK_BODY_TOOL, READ_SHARED_TOOL, REPLY_TO_BRAIN_TOOL]) {
      expect(toolNames(normalBody)).not.toContain(hidden)
    }
  } finally {
    await e2e.close()
  }
})

test("bound Body sends cross-session messages as its Brain while replies still route to Brain", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn"),
    pluginOptions: {
      features: {
        recommendedOpencodeConfig: false,
        sessionRecord: false,
        imageGen: false,
        notepad: false,
        showImg: false,
        promptSearch: false,
        sessionSearch: false,
        sensitiveEncrypt: false,
        sensitiveProtection: false,
        opencodeGoUsage: false,
        infiniteLoop: false,
        delayedQueue: false,
        retry: false,
        recall: false,
        memories: false,
        collapseTranscript: false,
        cmuxNotify: false,
        ttft: false,
        nonBlocking: false,
      },
    },
    configure(config) {
      config.model = "openai/gpt-5.6-luna"
    },
  })
  try {
    await waitForBrainAgent(e2e)
    const target = await api<{ data: { id: string } }>(e2e, "/api/session", {
      title: "Send Target",
      agent: "compaction-e2e",
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: e2e.workspace },
    })
    const targetID = target.data.id
    const created = await api<{ data: { id: string } }>(e2e, "/api/session", {
      title: "Send Brain",
      agent: BRAIN_AGENT_ID,
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: e2e.workspace },
    })
    const brainID = created.data.id

    e2e.proxy.mock.prependFixture({
      match: { userMessage: "SEND_FLOW_START", sequenceIndex: 0 },
      response: { toolCalls: [{ id: "call_send_flow_ask", name: ASK_BODY_TOOL, arguments: JSON.stringify({ message: "SEND_FLOW_TASK" }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_send_flow_ask" }, response: { content: "SEND_FLOW_DISPATCHED" } })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: /SEND_FLOW_TASK/, sequenceIndex: 0 },
      response: {
        toolCalls: [{
          id: "call_send_flow_body",
          name: "send_message_across_sessions",
          arguments: JSON.stringify({ target_session_id: targetID, message: "BODY_TO_TARGET", need_reply: true }),
        }],
      },
    })
    e2e.proxy.mock.prependFixture({
      match: { toolCallId: "call_send_flow_body" },
      response: {
        toolCalls: [{
          id: "call_send_flow_fail",
          name: "send_message_across_sessions",
          arguments: JSON.stringify({ target_session_id: "ses_missing_target", message: "BODY_TO_MISSING", need_reply: false }),
        }],
      },
    })
    e2e.proxy.mock.prependFixture({
      match: { toolCallId: "call_send_flow_fail" },
      response: {
        toolCalls: [{ id: "call_send_flow_report", name: REPLY_TO_BRAIN_TOOL, arguments: JSON.stringify({ message: "SEND_FLOW_BODY_REPORT" }) }],
      },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_send_flow_report" }, response: { content: "SEND_FLOW_BODY_DONE" } })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: /BODY_TO_TARGET/, sequenceIndex: 0 },
      response: {
        toolCalls: [{
          id: "call_send_flow_reply",
          name: "send_message_across_sessions",
          arguments: JSON.stringify({ target_session_id: brainID, message: "TARGET_TO_BRAIN", need_reply: false }),
        }],
      },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_send_flow_reply" }, response: { content: "SEND_FLOW_TARGET_DONE" } })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: /TARGET_TO_BRAIN/, sequenceIndex: 0 },
      response: { content: "SEND_FLOW_BRAIN_REPLY_DONE" },
    })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: /Message from your Body:\nSEND_FLOW_BODY_REPORT/, sequenceIndex: 0 },
      response: { content: "SEND_FLOW_BRAIN_REPORT_DONE" },
    })

    await prompt(e2e, brainID, "SEND_FLOW_START")
    const ids = await waitFor(async () => {
      const list = await sessionIDs(e2e)
      return list.length === 3 ? list : false
    }, "Brain, target and Body sessions")
    const bodyID = ids.find((id) => id !== brainID && id !== targetID)!

    const bodyRequest = await waitFor(async () => {
      const requests = e2e.proxy.mock.getRequests().map((entry) => entry.body as any)
      return requests.find((body) => JSON.stringify(body.messages ?? []).includes("SEND_FLOW_TASK") && toolNames(body).includes(REPLY_TO_BRAIN_TOOL)) ?? false
    }, "Body model request")
    expect(toolNames(bodyRequest)).toContain("send_message_across_sessions")
    for (const hidden of [ASK_BODY_TOOL, READ_SHARED_TOOL, "list_online_sessions", "opencode_session_create", "opencode_session_prompt", "question"]) {
      expect(toolNames(bodyRequest)).not.toContain(hidden)
    }

    const bodyExport = await waitFor(async () => {
      const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(e2e, "/api/experimental/session/" + bodyID + "/export")
      const tools = exported.data.messages
        .flatMap((message) => message.content ?? [])
        .filter((part: any) => part.type === "tool" && part.name === "send_message_across_sessions")
      return tools.length === 2 && tools.every((part: any) => part.state?.status === "completed") ? exported : false
    }, "Body cross-session tool success and failure results")
    const bodyTools = bodyExport.data.messages
      .flatMap((message) => message.content ?? [])
      .filter((part: any) => part.type === "tool" && part.name === "send_message_across_sessions")
    expect(bodyTools[0].state.metadata).toMatchObject({ sent: true, target_session_id: targetID, delivery: "steer" })
    expect(JSON.stringify(bodyTools[0].state.content)).toContain("Message sent to " + targetID)
    expect(bodyTools[1].state.metadata).toMatchObject({ sent: false })
    expect(JSON.stringify(bodyTools[1].state.content)).toContain("Message delivery failed")
    expect(JSON.stringify(bodyExport.data.messages)).not.toContain("TARGET_TO_BRAIN")

    const targetExport = await waitFor(async () => {
      const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(e2e, "/api/experimental/session/" + targetID + "/export")
      const serialized = JSON.stringify(exported.data.messages)
      return serialized.includes("BODY_TO_TARGET") && serialized.includes("SEND_FLOW_TARGET_DONE") ? exported : false
    }, "Target received Brain-authored message and replied")
    const targetSerialized = JSON.stringify(targetExport.data.messages)
    expect(targetSerialized).toContain("Message from <" + brainID + ">")
    expect(targetSerialized).toContain("BODY_TO_TARGET")
    expect(targetSerialized).not.toContain(bodyID)
    const targetReply = targetExport.data.messages
      .flatMap((message) => message.content ?? [])
      .find((part: any) => part.type === "tool" && part.name === "send_message_across_sessions")
    expect(targetReply?.state?.status).toBe("completed")
    expect(targetReply?.state?.metadata).toMatchObject({ sent: true, target_session_id: brainID })

    const brainExport = await waitFor(async () => {
      const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(e2e, "/api/experimental/session/" + brainID + "/export")
      const serialized = JSON.stringify(exported.data.messages)
      return serialized.includes("TARGET_TO_BRAIN") && serialized.includes("SEND_FLOW_BRAIN_REPLY_DONE") ? exported : false
    }, "Brain received target reply")
    const brainSerialized = JSON.stringify(brainExport.data.messages)
    expect(brainSerialized).toContain("Message from <" + targetID + ">")
    expect(brainSerialized).not.toContain(bodyID)
    expect(brainSerialized).not.toContain("BODY_TO_TARGET")
  } finally {
    await e2e.close()
  }
})

test("restart upgrades legacy Body permissions so an existing Body can use cross-session send", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../../opencode-plugin-unicorn"),
    pluginOptions: {
      features: {
        recommendedOpencodeConfig: false,
        sessionRecord: false,
        imageGen: false,
        notepad: false,
        showImg: false,
        promptSearch: false,
        sessionSearch: false,
        sensitiveEncrypt: false,
        sensitiveProtection: false,
        opencodeGoUsage: false,
        infiniteLoop: false,
        delayedQueue: false,
        retry: false,
        recall: false,
        memories: false,
        collapseTranscript: false,
        cmuxNotify: false,
        ttft: false,
        nonBlocking: false,
      },
    },
    configure(config) {
      config.model = "openai/gpt-5.6-luna"
    },
  })
  try {
    addTurnFixtures(e2e, "LEGACY_TURN_1", "LEGACY_TASK_1", "LEGACY_REPORT_1")
    await waitForBrainAgent(e2e)
    const created = await api<{ data: { id: string } }>(e2e, "/api/session", {
      title: "Legacy Permissions Brain",
      agent: BRAIN_AGENT_ID,
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: e2e.workspace },
    })
    const brainID = created.data.id
    await prompt(e2e, brainID, "LEGACY_TURN_1")
    await waitFor(async () => e2e.proxy.mock.getRequests().some((entry) => JSON.stringify(entry.body).includes("Message from your Body:\\nLEGACY_REPORT_1")), "initial Body report")
    const ids = await waitFor(async () => {
      const list = await sessionIDs(e2e)
      return list.length === 2 ? list : false
    }, "initial Brain and Body")
    const bodyID = ids.find((id) => id !== brainID)!
    const getPermissions = async () => {
      const info = await api<{ data: { permissions?: unknown } }>(e2e, "/api/session/" + bodyID)
      return info.data.permissions
    }
    expect(await getPermissions()).toEqual([...BODY_SESSION_PERMISSIONS])

    const legacyPermissions = [
      { action: REPLY_TO_BRAIN_TOOL, resource: "*", effect: "allow" },
      { action: ASK_BODY_TOOL, resource: "*", effect: "deny" },
      { action: READ_SHARED_TOOL, resource: "*", effect: "deny" },
      { action: "question", resource: "*", effect: "deny" },
      ...CROSS_SESSION_TOOL_IDS.map((action) => ({ action, resource: "*", effect: "deny" })),
    ]
    const patched = await fetch(e2e.baseURL + "/api/session/" + bodyID, {
      method: "PATCH",
      headers: headers(),
      body: JSON.stringify({ permissions: legacyPermissions }),
    })
    expect(patched.ok).toBe(true)
    await waitFor(async () => JSON.stringify(await getPermissions()) === JSON.stringify(legacyPermissions), "legacy Body permissions installed")

    await e2e.restart()
    await waitForBrainAgent(e2e)
    await waitFor(async () => JSON.stringify(await getPermissions()) === JSON.stringify(BODY_SESSION_PERMISSIONS), "legacy Body permissions migration after restart")

    addTurnFixtures(e2e, "LEGACY_TURN_2", "LEGACY_TASK_2", "LEGACY_REPORT_2")
    await prompt(e2e, brainID, "LEGACY_TURN_2")
    const bodyRequest = await waitFor(async () => {
      const requests = e2e.proxy.mock.getRequests().map((entry) => entry.body as any)
      return requests.find((body) => JSON.stringify(body.messages ?? []).includes("LEGACY_TASK_2") && toolNames(body).includes(REPLY_TO_BRAIN_TOOL)) ?? false
    }, "Body request after permission migration")
    expect(toolNames(bodyRequest)).toContain("send_message_across_sessions")
    expect(toolNames(bodyRequest)).not.toContain("list_online_sessions")
    expect(toolNames(bodyRequest)).not.toContain("opencode_session_create")
  } finally {
    await e2e.close()
  }
})

test("recorded Brain requests keep the prompt override and two-tool whitelist through repeated compaction", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, ".."),
    configure(config) {
      config.model = "openai/gpt-5.6-luna"
      config.plugins.push({ package: path.resolve(import.meta.dir, "../../opencode-plugin-session-record") })
      config.providers.openai.models["gpt-5.6-luna"].limit = { context: 128_000, input: 128_000, output: 4_000 }
      config.compaction = { auto: true, background: false, buffer: "70%", keep: { tokens: 8_000 } }
    },
  })
  try {
    await waitForBrainAgent(e2e)
    const created = await api<{ data: { id: string } }>(e2e, "/api/session", {
      title: "Compacting Brain",
      agent: BRAIN_AGENT_ID,
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: e2e.workspace },
    })
    const brainID = created.data.id
    const recording = await startRecording(e2e, brainID)
    const largePrompt = (marker: string) => Array.from({ length: 8_000 }, (_, index) => {
      const number = String(index + 1).padStart(5, "0")
      return `${marker}-${number} payload-${number} ${"context-token ".repeat(12).trim()}`
    }).join("\n")

    await prompt(e2e, brainID, largePrompt("BRAIN_COMPACT_ONE"))
    await prompt(e2e, brainID, largePrompt("BRAIN_COMPACT_TWO"))
    await prompt(e2e, brainID, largePrompt("BRAIN_COMPACT_THREE"))
    await rpc(e2e, "stop", { recordingID: recording.recordingID })

    const indexText = await readFile(path.join(recording.path, "requests.jsonl"), "utf8")
    const records = indexText.split("\n").filter(Boolean).map((line) => JSON.parse(line) as any)
    const compactions = records.filter((record) => record.chain === "compaction")
    const resets = records.filter((record) => record.chain === "primary" && record.mode === "full" && record.reason === "compaction")
    expect(compactions.length).toBeGreaterThanOrEqual(3)
    expect(resets.length).toBeGreaterThanOrEqual(2)

    const bodies = await readRecordedPrimaryBodies(recording.path)
    expect(bodies.length).toBeGreaterThanOrEqual(resets.length + 1)
    for (const body of bodies) {
      expect(toolNames(body)).toEqual([ASK_BODY_TOOL, READ_SHARED_TOOL])
      expect(systemTexts(body)).toEqual([BRAIN_SYSTEM_PROMPT])
    }
    const serialized = JSON.stringify(bodies)
    expect(serialized).toContain("You are the Brain. Your goal is to deliver answers and results")
    expect(serialized).not.toContain("You are an AI agent running in OpenCode")
  } finally {
    await e2e.close()
  }
})

const BRAIN_RPC = "max10240.brain-body"

async function brainRpc<T>(e2e: OpenCodeE2E, method: string, input: unknown): Promise<T> {
  const result = await api<{ output?: T }>(e2e, "/api/rpc/" + BRAIN_RPC + "/" + method + recordQuery(e2e), { input })
  return result.output as T
}

async function sessionModelID(e2e: OpenCodeE2E, sessionID: string): Promise<string | undefined> {
  const info = await api<{ data: { model?: { id?: string } } }>(e2e, "/api/session/" + sessionID)
  return info.data.model?.id
}

test("Body model choice applies before creation and switches the existing Body", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, ".."),
    configure(config) {
      config.model = "openai/gpt-5.6-luna"
      config.providers.openai.models["gpt-5.6-luna"].variants = [{ id: "low" }, { id: "high" }]
      config.providers.openai.models["gpt-5.6-sol"] = { ...config.providers.openai.models["gpt-5.6-luna"] }
    },
  })
  try {
    addTurnFixtures(e2e, "MODEL_TURN_1", "MODEL_TASK_1", "MODEL_REPORT_1")
    await waitForBrainAgent(e2e)
    const created = await api<{ data: { id: string } }>(e2e, "/api/session", {
      title: "Model Brain",
      agent: BRAIN_AGENT_ID,
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: e2e.workspace },
    })
    const brainID = created.data.id
    const before = await brainRpc<{ choice: unknown; bodyModel: unknown; defaultModel: { providerID: string; modelID: string } | null }>(e2e, "getBodyModelState", { sessionID: brainID })
    expect(before.choice).toBeNull()
    expect(before.bodyModel).toBeNull()
    expect(before.defaultModel).toEqual({ providerID: "openai", modelID: "gpt-5.6-luna" })

    await brainRpc(e2e, "setBodyModel", { sessionID: brainID, providerID: "openai", modelID: "gpt-5.6-sol" })
    expect(await sessionIDs(e2e)).toEqual([brainID])

    await prompt(e2e, brainID, "MODEL_TURN_1")
    await waitFor(async () => e2e.proxy.mock.getRequests().some((entry) => JSON.stringify(entry.body).includes("MODEL_REPORT_1")), "choice Body report")
    const ids = await sessionIDs(e2e)
    expect(ids).toHaveLength(2)
    const bodyID = ids.find((id) => id !== brainID)!
    expect(await sessionModelID(e2e, bodyID)).toBe("gpt-5.6-sol")

    const switched = await brainRpc<{ choice: { providerID: string; modelID: string } }>(e2e, "setBodyModel", { sessionID: brainID, providerID: "openai", modelID: "gpt-5.6-luna" })
    expect(switched.choice).toEqual({ providerID: "openai", modelID: "gpt-5.6-luna" })
    await waitFor(async () => (await sessionModelID(e2e, bodyID)) === "gpt-5.6-luna", "existing Body switched to luna")

    await brainRpc(e2e, "setBodyModel", { sessionID: brainID, providerID: "openai", modelID: "gpt-5.6-luna", variant: "high" })
    await waitFor(async () => {
      const info = await api<{ data: { model?: { variant?: string } } }>(e2e, "/api/session/" + bodyID)
      return info.data.model?.variant === "high"
    }, "existing Body switched to high variant")

    // A different Brain inherits the globally remembered model + variant for its new Body.
    addTurnFixtures(e2e, "MODEL_TURN_2", "MODEL_TASK_2", "MODEL_REPORT_2")
    const created2 = await api<{ data: { id: string } }>(e2e, "/api/session", {
      title: "Model Brain 2",
      agent: BRAIN_AGENT_ID,
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: e2e.workspace },
    })
    await prompt(e2e, created2.data.id, "MODEL_TURN_2")
    await waitFor(async () => e2e.proxy.mock.getRequests().some((entry) => JSON.stringify(entry.body).includes("MODEL_REPORT_2")), "second Brain Body report")
    const ids2 = await sessionIDs(e2e)
    expect(ids2).toHaveLength(4)
    const body2ID = ids2.find((id) => id !== brainID && id !== created2.data.id && id !== bodyID)!
    const info2 = await api<{ data: { title?: string; model?: { providerID?: string; id?: string; variant?: string } } }>(e2e, "/api/session/" + body2ID)
    expect(info2.data.title).toBe("Body For Model Brain 2")
    expect(info2.data.model).toMatchObject({ providerID: "openai", id: "gpt-5.6-luna", variant: "high" })
  } finally {
    await e2e.close()
  }
})

test("Body title follows automatic and manual Brain titles without touching its own renames", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, ".."),
    configure(config) {
      config.model = "openai/gpt-5.6-luna"
    },
  })
  try {
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "TITLE_TURN_1", sequenceIndex: 0 },
      response: { toolCalls: [{ id: "call_title_ask", name: ASK_BODY_TOOL, arguments: JSON.stringify({ message: "TITLE_TASK_1" }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_title_ask" }, response: { content: "TITLE_DISPATCHED" } })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: /TITLE_TASK_1/, sequenceIndex: 0 },
      response: { content: "TITLE_BODY_DONE" },
    })
    // Prepend last so the generated-title request wins over the turn fixtures.
    e2e.proxy.mock.prependFixture({
      match: { userMessage: /Here is the (first message of the conversation|conversation so far)/ },
      response: { content: "Auto Generated Brain Title" },
    })
    await waitForBrainAgent(e2e)
    const created = await api<{ data: { id: string } }>(e2e, "/api/session", {
      agent: BRAIN_AGENT_ID,
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: e2e.workspace },
    })
    const brainID = created.data.id
    await prompt(e2e, brainID, "TITLE_TURN_1")
    const ids = await waitFor(async () => {
      const list = await sessionIDs(e2e)
      return list.length >= 2 ? list : false
    }, "title test Body creation")
    const bodyID = ids.find((id) => id !== brainID)!

    await waitFor(async () => {
      return (await sessionTitle(e2e, brainID)) === "Auto Generated Brain Title" &&
        (await sessionTitle(e2e, bodyID)) === "Body For Auto Generated Brain Title"
    }, "automatic Brain title mirrored to Body")

    await renameSession(e2e, brainID, "Manual Brain Title")
    await waitFor(async () => (await sessionTitle(e2e, bodyID)) === "Body For Manual Brain Title", "manual Brain rename mirrored to Body")

    // Renaming the Body directly is not a Brain title change and must not recurse or get reset.
    await renameSession(e2e, bodyID, "Custom Body Label")
    await waitFor(async () => (await sessionTitle(e2e, bodyID)) === "Custom Body Label", "Body rename applied")
    expect(await sessionTitle(e2e, brainID)).toBe("Manual Brain Title")

    // A later Brain rename replaces an already custom Body title, without echoing the old target.
    await renameSession(e2e, brainID, "Final Brain Title")
    await waitFor(async () => (await sessionTitle(e2e, bodyID)) === "Body For Final Brain Title", "custom Body title updated from Brain")
    expect(await sessionTitle(e2e, brainID)).toBe("Final Brain Title")

    // Startup migration must leave a custom Body title alone when the Brain did not rename.
    await renameSession(e2e, bodyID, "Custom Body Label")
    await waitFor(async () => (await sessionTitle(e2e, bodyID)) === "Custom Body Label", "custom Body title before restart")
    await e2e.restart()
    await waitForBrainAgent(e2e)
    await waitFor(async () => (await sessionTitle(e2e, bodyID)) === "Custom Body Label" &&
      (await sessionTitle(e2e, brainID)) === "Final Brain Title", "custom Body title preserved across restart")

    // Legacy auto-ID titles are safe to migrate from the Brain's current title on startup.
    await renameSession(e2e, bodyID, "Body for " + brainID)
    await waitFor(async () => (await sessionTitle(e2e, bodyID)) === "Body for " + brainID, "legacy auto title before restart")
    await e2e.restart()
    await waitForBrainAgent(e2e)
    await waitFor(async () => (await sessionTitle(e2e, bodyID)) === "Body For Final Brain Title", "legacy auto title migrated on startup")
  } finally {
    await e2e.close()
  }
})

test("session view RPC identifies uncreated Brain, bound Brain, Body and ordinary sessions", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, ".."),
    configure(config) {
      config.model = "openai/gpt-5.6-luna"
    },
  })
  try {
    addTurnFixtures(e2e, "VIEW_TURN_1", "VIEW_TASK_1", "VIEW_REPORT_1")
    await waitForBrainAgent(e2e)
    const created = await api<{ data: { id: string } }>(e2e, "/api/session", {
      title: "View Brain",
      agent: BRAIN_AGENT_ID,
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: e2e.workspace },
    })
    const brainID = created.data.id
    const plain = await api<{ data: { id: string } }>(e2e, "/api/session", {
      title: "Plain View",
      agent: "build",
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: e2e.workspace },
    })

    const before = await brainRpc<any>(e2e, "getSessionView", { sessionID: brainID })
    expect(before).toMatchObject({ role: "brain", brainSessionID: brainID, bodySessionID: null, hasBody: false })
    expect(before.modelState?.defaultModel).toEqual({ providerID: "openai", modelID: "gpt-5.6-luna" })
    expect(await brainRpc<any>(e2e, "getSessionView", { sessionID: plain.data.id })).toMatchObject({ role: "none", brainSessionID: null, bodySessionID: null, hasBody: false })

    await prompt(e2e, brainID, "VIEW_TURN_1")
    const ids = await waitFor(async () => {
      const list = await sessionIDs(e2e)
      return list.length === 3 ? list : false
    }, "Brain, plain and created Body sessions")
    const bodyID = ids.find((id) => id !== brainID && id !== plain.data.id)!

    const brainView = await brainRpc<any>(e2e, "getSessionView", { sessionID: brainID })
    expect(brainView).toMatchObject({ role: "brain", brainSessionID: brainID, bodySessionID: bodyID, hasBody: true })
    expect(brainView.modelState?.bodyModel).toMatchObject({ providerID: "openai", modelID: "gpt-5.6-luna" })
    const bodyView = await brainRpc<any>(e2e, "getSessionView", { sessionID: bodyID })
    expect(bodyView).toEqual({
      role: "body",
      brainSessionID: brainID,
      bodySessionID: bodyID,
      hasBody: true,
      modelState: null,
    })

    await deleteSession(e2e, bodyID)
    await waitFor(async () => {
      const current = await brainRpc<any>(e2e, "getSessionView", { sessionID: brainID })
      return current.role === "brain" && current.hasBody === false && current.bodySessionID === null
    }, "deleted Body removed from session view")
    expect(await brainRpc<any>(e2e, "getSessionView", { sessionID: bodyID })).toMatchObject({ role: "none", brainSessionID: null, bodySessionID: null, hasBody: false })
  } finally {
    await e2e.close()
  }
})

test("no configured default blocks Body creation only when a task needs it", async () => {
  const e2e = await createOpenCodeE2E({ pluginPackage: path.resolve(import.meta.dir, "..") })
  try {
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "BLOCK_TURN_1", sequenceIndex: 0 },
      response: { toolCalls: [{ id: "call_block_ask", name: ASK_BODY_TOOL, arguments: JSON.stringify({ message: "BLOCK_TASK" }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_block_ask" }, response: { content: "BLOCK_DISPATCHED" } })
    await waitForBrainAgent(e2e)
    const created = await api<{ data: { id: string } }>(e2e, "/api/session", {
      title: "Blocked Brain",
      agent: BRAIN_AGENT_ID,
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: e2e.workspace },
    })
    const brainID = created.data.id
    const state = await brainRpc<{ defaultModel: unknown }>(e2e, "getBodyModelState", { sessionID: brainID })
    expect(state.defaultModel).toBeNull()
    expect(await sessionIDs(e2e)).toEqual([brainID])

    await prompt(e2e, brainID, "BLOCK_TURN_1")
    await waitFor(async () => {
      const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(e2e, "/api/experimental/session/" + brainID + "/export")
      return JSON.stringify(exported.data.messages).includes("no default model is configured")
    }, "blocked ask result")
    expect(await sessionIDs(e2e)).toEqual([brainID])
  } finally {
    await e2e.close()
  }
})

test("Body ending without a reply is reminded once and then reports to Brain", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, ".."),
    configure(config) {
      config.model = "openai/gpt-5.6-luna"
    },
  })
  try {
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "WATCH_TURN_1", sequenceIndex: 0 },
      response: { toolCalls: [{ id: "call_watch_ask", name: ASK_BODY_TOOL, arguments: JSON.stringify({ message: "WATCH_TASK_1" }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_watch_ask" }, response: { content: "WATCH_DISPATCHED" } })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: /WATCH_TASK_1/, sequenceIndex: 0 },
      response: { content: "BODY_FINISHED_NO_REPLY" },
    })
    e2e.proxy.mock.prependFixture({
      match: { userMessage: /Make sure your latest conclusion/, sequenceIndex: 0 },
      response: { toolCalls: [{ id: "call_watch_reply", name: REPLY_TO_BRAIN_TOOL, arguments: JSON.stringify({ message: "WATCH_REPORT" }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_watch_reply" }, response: { content: "WATCH_REPLIED" } })

    await waitForBrainAgent(e2e)
    const created = await api<{ data: { id: string } }>(e2e, "/api/session", {
      title: "Watch Brain",
      agent: BRAIN_AGENT_ID,
      model: { providerID: "openai", id: "gpt-5.6-luna" },
      location: { directory: e2e.workspace },
    })
    await prompt(e2e, created.data.id, "WATCH_TURN_1")
    await waitFor(async () => {
      return e2e.proxy.mock.getRequests().some((entry) => JSON.stringify(entry.body).includes("Message from your Body:\\nWATCH_REPORT"))
    }, "Brain received the reminded Body report")
    const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(e2e, "/api/experimental/session/" + created.data.id + "/export")
    expect(JSON.stringify(exported.data.messages)).toContain("WATCH_REPORT")
  } finally {
    await e2e.close()
  }
})
