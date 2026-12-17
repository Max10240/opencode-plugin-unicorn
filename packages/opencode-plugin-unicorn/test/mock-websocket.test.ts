import { expect, test } from "bun:test"
import { LLMock } from "@copilotkit/aimock"

// Regression guard for the session-record websocket suites: @copilotkit/aimock <= 1.42.1
// computed Sec-WebSocket-Accept with a wrong RFC 6455 GUID, so every standards-compliant
// client (Bun/Node WebSocket, and OpenCode's own pool) rejected the upgrade as a
// "Mismatch websocket accept header" and silently fell back to HTTP. The native WebSocket
// client validates the accept key during the handshake, so completing a response.create
// exchange here proves the mock stays usable by real websocket-transport models. Fixed in
// aimock 1.43.0 (WS_GUID 258EAFA5-E914-47DA-95CA-C5AB0DC85B11).
test("aimock completes a standards-compliant websocket exchange on /v1/responses", async () => {
  const mock = new LLMock({ port: 0, journalBodyCapBytes: 4 * 1024 * 1024 })
  mock.prependFixture({ match: { userMessage: "WS_HANDSHAKE_PROMPT" }, response: { content: "WS_HANDSHAKE_OK" } })
  await mock.start()
  try {
    const frames = await new Promise<string[]>((resolve, reject) => {
      const received: string[] = []
      const socket = new WebSocket(`${mock.url.replace(/^http/, "ws")}/v1/responses`)
      const timer = setTimeout(() => reject(new Error(`websocket exchange timed out; frames: ${received.join(" | ") || "(none)"}`)), 10_000)
      const fail = (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
      socket.addEventListener("error", () => fail(new Error("websocket handshake failed (accept-key mismatch?)")))
      socket.addEventListener("close", () => {
        if (!received.some((frame) => frame.includes("response.completed"))) {
          fail(new Error(`websocket closed before response.completed; frames: ${received.join(" | ") || "(none)"}`))
        }
      })
      socket.addEventListener("open", () => {
        socket.send(JSON.stringify({
          type: "response.create",
          model: "gpt-5.6-luna",
          input: [{ role: "user", content: [{ type: "input_text", text: "WS_HANDSHAKE_PROMPT" }] }],
          stream: true,
        }))
      })
      socket.addEventListener("message", (event) => {
        received.push(String(event.data))
        if (received.at(-1)?.includes("response.completed")) {
          clearTimeout(timer)
          socket.close()
          resolve(received)
        }
      })
    })
    expect(frames.join("\n")).toContain("WS_HANDSHAKE_OK")
    const journal = mock.getRequests()
    expect(journal).toHaveLength(1)
    expect(journal[0]).toMatchObject({ method: "WS", path: "/v1/responses" })
  } finally {
    await mock.stop()
  }
}, 15_000)
