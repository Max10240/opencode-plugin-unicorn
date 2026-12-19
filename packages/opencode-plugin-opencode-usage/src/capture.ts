export interface CapturedUsage {
  readonly cost?: number
  readonly listCost?: number
  readonly allowance?: number
  readonly billingSource?: string
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function capturedFromUsage(usage: unknown): CapturedUsage | undefined {
  if (!isRecord(usage)) return undefined
  const opencode = isRecord(usage.opencode) ? usage.opencode : {}
  const captured: CapturedUsage = {
    ...(finiteNumber(usage.cost) !== undefined ? { cost: finiteNumber(usage.cost) } : {}),
    ...(finiteNumber(opencode.list_cost) !== undefined ? { listCost: finiteNumber(opencode.list_cost) } : {}),
    ...(finiteNumber(opencode.allowance) !== undefined ? { allowance: finiteNumber(opencode.allowance) } : {}),
    ...(typeof opencode.billing_source === "string" ? { billingSource: opencode.billing_source } : {}),
  }
  return captured.cost === undefined && captured.listCost === undefined && captured.allowance === undefined ? undefined : captured
}

/** Extracts the last reported cost fields from a decoded response payload (Chat Completions, Responses, Messages, or Gemini shapes). */
export function usageFromPayload(payload: unknown): CapturedUsage | undefined {
  if (!isRecord(payload)) return undefined
  const candidates = [
    payload.usage,
    isRecord(payload.response) ? payload.response.usage : undefined,
    isRecord(payload.message) ? payload.message.usage : undefined,
    payload.usageMetadata,
  ]
  for (const candidate of candidates) {
    const captured = capturedFromUsage(candidate)
    if (captured) return captured
  }
  return undefined
}

/**
 * Incremental SSE/JSON parser that keeps only the last usage-bearing payload.
 * Lines are processed as they complete, so memory stays bounded by the longest
 * single SSE event rather than the whole response, and content chunks are
 * skipped by a cheap substring check before any JSON parsing.
 */
export class UsageCaptureParser {
  private buffer = ""
  private scanned = 0
  private latest: CapturedUsage | undefined
  private sawData = false

  push(text: string) {
    if (!text) return
    this.buffer += text
    let index = this.buffer.indexOf("\n", this.scanned)
    while (index >= 0) {
      this.line(this.buffer.slice(0, index))
      this.buffer = this.buffer.slice(index + 1)
      this.scanned = 0
      index = this.buffer.indexOf("\n")
    }
    // Remember the verified tail so a very long single-line event arriving
    // in many chunks is not rescanned from the start on every chunk.
    this.scanned = Math.max(0, this.buffer.length - 1)
  }

  finish(): CapturedUsage | undefined {
    if (this.buffer) {
      this.line(this.buffer)
      this.buffer = ""
    }
    return this.latest
  }

  private line(raw: string) {
    const line = raw.trim()
    if (line.startsWith("data:")) {
      this.sawData = true
      const data = line.slice(5).trim()
      if (data && data !== "[DONE]") this.payloadText(data)
      return
    }
    if (line.startsWith("{")) this.payloadText(line)
  }

  private payloadText(text: string) {
    if (!text.includes("opencode") && !text.includes('"cost"')) return
    try {
      const captured = usageFromPayload(JSON.parse(text))
      if (!captured) return
      // Merge per field: some gateways split cost and the opencode block
      // across chunks, so a later partial payload must not erase earlier
      // fields. The last defined value per field wins.
      this.latest = {
        cost: captured.cost ?? this.latest?.cost,
        listCost: captured.listCost ?? this.latest?.listCost,
        allowance: captured.allowance ?? this.latest?.allowance,
        billingSource: captured.billingSource ?? this.latest?.billingSource,
      }
    } catch {
      // Malformed or partial payloads never break capture.
    }
  }
}

/** Reads a cloned response body to completion and returns its last reported usage fields. */
export async function captureFromResponse(response: Response): Promise<CapturedUsage | undefined> {
  const contentType = response.headers.get("content-type") ?? ""
  if (contentType.includes("application/json")) {
    try {
      const captured = usageFromPayload(JSON.parse(await response.text()))
      if (captured) return captured
    } catch {
      return undefined
    }
    return undefined
  }
  const body = response.body
  if (!body) {
    const parser = new UsageCaptureParser()
    parser.push(await response.text())
    return parser.finish()
  }
  const parser = new UsageCaptureParser()
  const reader = body.getReader()
  const decoder = new TextDecoder()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (value) parser.push(decoder.decode(value, { stream: true }))
      if (done) break
    }
    parser.push(decoder.decode())
    return parser.finish()
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // The body may already be released by the transport.
    }
  }
}
