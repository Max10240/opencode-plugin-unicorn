import { expect, test } from "bun:test"
import { captureFrameEvent, captureFromFrame, captureFromResponse, UsageCaptureParser, usageFromPayload } from "../src/capture.js"

const usage = {
  prompt_tokens: 1200,
  completion_tokens: 300,
  cost: 0,
  opencode: { billing_source: "go", list_cost: 0.00236933, allowance: 0.0014216, tokens: { input: 1200, output: 300 } },
}
const tokens = { input: 1200, output: 300, cacheRead: 0, cacheWrite: 0 }
const expected = { cost: 0, listCost: 0.00236933, allowance: 0.0014216, billingSource: "go", tokens }

test("reads the opencode block from chat, responses, and messages shapes", () => {
  expect(usageFromPayload({ usage })).toEqual(expected)
  expect(usageFromPayload({ response: { usage } })).toEqual(expected)
  expect(usageFromPayload({ message: { usage } })).toEqual(expected)
  expect(usageFromPayload({ usage: { prompt_tokens: 1 } })).toBeUndefined()
  expect(usageFromPayload({ usage: { cost: -1, opencode: { allowance: "lots" } } })).toBeUndefined()
  expect(usageFromPayload({ usage: { cost: -1, opencode: { allowance: Number.NaN } } })).toBeUndefined()
})

test("reads raw OpenAI billed usage without any billing fields or credentials", () => {
  const raw = {
    input_tokens: 1000,
    input_tokens_details: { cached_tokens: 200, cache_write_tokens: 50 },
    output_tokens: 100,
    output_tokens_details: { reasoning_tokens: 40 },
  }
  // non-cached billed input = 1000 - 200 cached - 50 cache write; output stays inclusive of reasoning.
  expect(usageFromPayload({ response: { usage: raw } })).toEqual({
    tokens: { input: 750, output: 100, cacheRead: 200, cacheWrite: 50 },
  })
  expect(
    usageFromPayload({
      usage: { prompt_tokens: 20, prompt_tokens_details: { cached_tokens: 8 }, completion_tokens: 7 },
    }),
  ).toEqual({ tokens: { input: 12, output: 7, cacheRead: 8, cacheWrite: 0 } })
})

test("streams parser keeps only the final usage payload and tolerates split chunks", () => {
  const parser = new UsageCaptureParser()
  const chunk1 = `data: {"choices":[{"delta":{"content":"hello"}}]}\n\n`
  const final = `data: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`
  parser.push(chunk1 + final.slice(0, 40))
  expect(parser.finish()).toBeUndefined()
  const parser2 = new UsageCaptureParser()
  parser2.push(chunk1 + final.slice(0, 40))
  parser2.push(final.slice(40))
  expect(parser2.finish()).toEqual(expected)
})

test("Responses SSE yields raw billed usage from response.completed", async () => {
  const completed = {
    type: "response.completed",
    response: {
      usage: {
        input_tokens: 31,
        input_tokens_details: { cached_tokens: 4, cache_write_tokens: 0 },
        output_tokens: 20,
        output_tokens_details: { reasoning_tokens: 12 },
      },
    },
  }
  const sse = new Response(`event: response.created\ndata: {"type":"response.created","response":{"usage":null}}\n\nevent: response.completed\ndata: ${JSON.stringify(completed)}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  })
  await expect(captureFromResponse(sse)).resolves.toEqual({
    tokens: { input: 27, output: 20, cacheRead: 4, cacheWrite: 0 },
  })
})

test("parser merges cost and token fields across chunks instead of overwriting", () => {
  const parser = new UsageCaptureParser()
  parser.push(`data: ${JSON.stringify({ usage: { opencode: { list_cost: 0.002, allowance: 0.0012 } } })}\n\n`)
  parser.push(`data: ${JSON.stringify({ usage: { cost: 0 } })}\n\n`)
  expect(parser.finish()).toEqual({ cost: 0, listCost: 0.002, allowance: 0.0012 })
})

test("captureFromResponse reads SSE bodies and JSON bodies", async () => {
  const sse = new Response(`data: {"choices":[]}\n\ndata: ${JSON.stringify({ usage })}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  })
  await expect(captureFromResponse(sse)).resolves.toEqual(expected)
  const json = new Response(JSON.stringify({ usage }), { headers: { "content-type": "application/json" } })
  await expect(captureFromResponse(json)).resolves.toEqual(expected)
  const plain = new Response("no usage here", { headers: { "content-type": "text/event-stream" } })
  await expect(captureFromResponse(plain)).resolves.toBeUndefined()
  const noOutput = new Response(JSON.stringify({ usage: { input_tokens: 10 } }), { headers: { "content-type": "application/json" } })
  await expect(captureFromResponse(noOutput)).resolves.toBeUndefined()
})

test("captureFromFrame reads gateway billing from one complete WebSocket frame", () => {
  const frame = JSON.stringify({
    type: "response.completed",
    response: {
      usage: {
        input_tokens: 733,
        output_tokens: 3,
        cost: 0,
        opencode: { billing_source: "go", list_cost: 0.00011175, allowance: 0.00006705 },
      },
    },
  })
  expect(captureFromFrame(frame)).toEqual({
    cost: 0,
    listCost: 0.00011175,
    allowance: 0.00006705,
    billingSource: "go",
    tokens: { input: 733, output: 3, cacheRead: 0, cacheWrite: 0 },
  })
  expect(captureFromFrame("not json")).toBeUndefined()
  expect(captureFromFrame(JSON.stringify({ type: "response.output_text.delta", delta: "hello" }))).toBeUndefined()
  expect(captureFromFrame(JSON.stringify({ response: { usage: { cost: -1 } } }))).toBeUndefined()
})

test("frames expose correlation response ids and created/terminal boundaries without content retention", () => {
  const created = captureFrameEvent(JSON.stringify({ type: "response.created", response: { id: "resp_1", status: "in_progress" } }))
  expect(created).toEqual({ responseId: "resp_1", type: "response.created", created: true, terminal: false })
  const partial = captureFrameEvent(JSON.stringify({
    type: "response.in_progress",
    response: { id: "resp_1", usage: { input_tokens: 10, output_tokens: 1, cost: 0, opencode: { billing_source: "go", list_cost: 0.01, allowance: 0.001 } } },
  }))
  expect(partial).toMatchObject({ responseId: "resp_1", type: "response.in_progress", created: false, terminal: false })
  expect(partial?.usage).toMatchObject({ allowance: 0.001, responseId: "resp_1" })
  const completed = captureFrameEvent(JSON.stringify({
    type: "response.completed",
    response: { id: "resp_1", usage: { input_tokens: 10, output_tokens: 2, cost: 0, opencode: { billing_source: "go", list_cost: 0.02, allowance: 0.0015 } } },
  }))
  expect(completed).toMatchObject({ responseId: "resp_1", type: "response.completed", created: false, terminal: true })
  expect(completed?.usage).toMatchObject({ allowance: 0.0015, listCost: 0.02, responseId: "resp_1" })
  expect(captureFrameEvent("not json")).toBeUndefined()
})
