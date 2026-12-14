import { expect, setDefaultTimeout, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, prompt, waitFor } from "../../opencode-plugin-show-img/test/e2e-utils.js"

setDefaultTimeout(240_000)
const PACKAGE_ROOT = path.resolve(import.meta.dir, "..")
const RPC = "max10240.session-record"
type E2E = Awaited<ReturnType<typeof createOpenCodeE2E>>
type Recording = { recordingID: string; sessionID: string; path: string; status: string; active: boolean; calls: number }

async function rpc<T>(e2e: E2E, directory: string, method: string, input: unknown): Promise<T> {
  const result = await api<{ output?: T }>(e2e, `/api/rpc/${RPC}/${method}?location[directory]=${encodeURIComponent(directory)}`, { input })
  return result.output as T
}

test.serial("records websocket-transport requests that never reach http.request", async () => {
  const output = await mkdtemp(path.join(os.tmpdir(), "session-record-repro-ws-"))
  const e2e = await createOpenCodeE2E({
    plugin: "session-record",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { directory: output },
    configure(config) {
      const model = config.providers.openai.models["gpt-5.6-luna"]
      model.package = "@opencode/ai/providers/openai"
      model.settings = { baseURL: config.providers.openai.settings.baseURL, provider: "openai" }
      config.providers.openai.settings.transport = "websocket"
    },
  })
  try {
    e2e.proxy.mock.prependFixture({ match: { userMessage: "WS_PROMPT" }, response: { content: "WS_PROMPT_OK" } })
    e2e.proxy.mock.prependFixture({ match: { userMessage: "WS_PROMPT_TWO" }, response: { content: "WS_PROMPT_TWO_OK" } })
    const sessionID = await createSession(e2e, "Session-Record-Repro-WS")
    await waitFor(async () => {
      try { await rpc(e2e, e2e.workspace, "list", {}); return true } catch { return false }
    }, "RPC unavailable")
    const started = await rpc<{ recording: Recording }>(e2e, e2e.workspace, "start", { sessionID })
    await prompt(e2e, sessionID, "WS_PROMPT")
    await prompt(e2e, sessionID, "WS_PROMPT_TWO")
    const listed = await rpc<{ recordings: Recording[] }>(e2e, e2e.workspace, "list", { sessionID })
    expect(listed.recordings.find((item) => item.recordingID === started.recording.recordingID)?.calls).toBe(2)
    const lines = (await readFile(path.join(started.recording.path, "requests.jsonl"), "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
    const primary = lines.filter((line) => line.chain === "primary")
    // Guard first: if OpenCode silently fell back to HTTP (for example a mock whose WebSocket
    // handshake a standards-compliant client rejects), name the journal transports here
    // instead of failing later recorder assertions with a misleading transport mismatch.
    // The provider only ever saw WebSocket frames: no HTTP request was made to fall back on.
    const transports = e2e.proxy.mock.getRequests().map((entry) => entry.method)
    if (transports.length === 0 || transports.some((method) => method !== "WS")) {
      throw new Error(`expected only WebSocket traffic to the mock, got ${JSON.stringify(transports)}`)
    }
    expect(primary).toHaveLength(2)
    expect(primary[0]).toMatchObject({ seq: 1, mode: "full", transport: "websocket", protocol: "openai-responses", method: "WS" })
    expect(primary[1]).toMatchObject({ seq: 2, mode: "delta", base: 1, transport: "websocket" })
    const firstBody = await readFile(path.join(started.recording.path, primary[0].machine), "utf8")
    expect(firstBody).toContain("WS_PROMPT")
    const exported = await api<{ data: { messages: Record<string, any>[] } }>(e2e, `/api/experimental/session/${sessionID}/export`)
    expect(JSON.stringify(exported.data.messages)).toContain("WS_PROMPT_TWO_OK")
  } finally {
    await e2e.close().catch(() => undefined)
    await rm(output, { recursive: true, force: true })
  }
})
