import { expect, test } from "bun:test"
import { captureFromResponse, UsageCaptureParser, usageFromPayload } from "../src/capture.js"

const usage = {
  prompt_tokens: 1200,
  completion_tokens: 300,
  cost: 0,
  opencode: { billing_source: "go", list_cost: 0.00236933, allowance: 0.0014216, tokens: { input: 1200, output: 300 } },
}

test("reads the opencode block from chat, responses, and messages shapes", () => {
  const expected = { cost: 0, listCost: 0.00236933, allowance: 0.0014216, billingSource: "go" }
  expect(usageFromPayload({ usage })).toEqual(expected)
  expect(usageFromPayload({ response: { usage } })).toEqual(expected)
  expect(usageFromPayload({ message: { usage } })).toEqual(expected)
  expect(usageFromPayload({ usage: { prompt_tokens: 1 } })).toBeUndefined()
  expect(usageFromPayload({ usage: { cost: -1, opencode: { allowance: Number.NaN } } })).toBeUndefined()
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
  expect(parser2.finish()).toEqual({ cost: 0, listCost: 0.00236933, allowance: 0.0014216, billingSource: "go" })
})

test("parser merges fields split across chunks instead of overwriting", () => {
  const parser = new UsageCaptureParser()
  parser.push(`data: ${JSON.stringify({ usage: { opencode: { list_cost: 0.002, allowance: 0.0012 } } })}\n\n`)
  parser.push(`data: ${JSON.stringify({ usage: { cost: 0 } })}\n\n`)
  expect(parser.finish()).toEqual({ cost: 0, listCost: 0.002, allowance: 0.0012 })
})

test("captureFromResponse reads SSE bodies and JSON bodies", async () => {
  const sse = new Response(`data: {"choices":[]}\n\ndata: ${JSON.stringify({ usage })}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  })
  await expect(captureFromResponse(sse)).resolves.toEqual({ cost: 0, listCost: 0.00236933, allowance: 0.0014216, billingSource: "go" })
  const json = new Response(JSON.stringify({ usage }), { headers: { "content-type": "application/json" } })
  await expect(captureFromResponse(json)).resolves.toMatchObject({ allowance: 0.0014216 })
  const plain = new Response("no usage here", { headers: { "content-type": "text/event-stream" } })
  await expect(captureFromResponse(plain)).resolves.toBeUndefined()
})
