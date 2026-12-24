import type { BilledTokens } from "./session-cost.js"

export interface CapturedUsage {
  readonly cost?: number
  readonly listCost?: number
  readonly allowance?: number
  readonly billingSource?: string
  /** Inclusive raw usage normalized to non-overlapping billed counts when both input and output were reported. */
  readonly tokens?: BilledTokens
  /** Opaque provider response id used only to correlate a raw capture with its official step lifecycle. */
  readonly responseId?: string
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function billedTokens(usage: Record<string, unknown>): BilledTokens | undefined {
  const input = finiteNumber(usage.input_tokens) ?? finiteNumber(usage.prompt_tokens)
  const output = finiteNumber(usage.output_tokens) ?? finiteNumber(usage.completion_tokens)
  if (input === undefined || output === undefined) return undefined
  const inputDetails =
    (isRecord(usage.input_tokens_details) && usage.input_tokens_details) ||
    (isRecord(usage.prompt_tokens_details) && usage.prompt_tokens_details) ||
    {}
  const cached =
    finiteNumber(inputDetails.cached_tokens) ??
    finiteNumber(usage.prompt_cache_hit_tokens) ??
    finiteNumber(usage.cached_tokens) ??
    finiteNumber(usage.cache_read_input_tokens) ??
    0
  const cacheWrite =
    finiteNumber(inputDetails.cache_write_tokens) ??
    finiteNumber(usage.cache_created_input_tokens) ??
    0
  return {
    input: Math.max(0, input - cached - cacheWrite),
    output,
    cacheRead: cached,
    cacheWrite,
  }
}

function capturedFromUsage(usage: unknown): CapturedUsage | undefined {
  if (!isRecord(usage)) return undefined
  const opencode = isRecord(usage.opencode) ? usage.opencode : {}
  const tokens = billedTokens(usage)
  const captured: CapturedUsage = {
    ...(finiteNumber(usage.cost) !== undefined ? { cost: finiteNumber(usage.cost) } : {}),
    ...(finiteNumber(opencode.list_cost) !== undefined ? { listCost: finiteNumber(opencode.list_cost) } : {}),
    ...(finiteNumber(opencode.allowance) !== undefined ? { allowance: finiteNumber(opencode.allowance) } : {}),
    ...(typeof opencode.billing_source === "string" ? { billingSource: opencode.billing_source } : {}),
    ...(tokens ? { tokens } : {}),
  }
  return captured.cost === undefined &&
    captured.listCost === undefined &&
    captured.allowance === undefined &&
    captured.tokens === undefined
    ? undefined
    : captured
}

function providerResponseId(payload: Record<string, unknown>, parent: unknown): string | undefined {
  const pick = (value: unknown) => {
    if (!isRecord(value)) return undefined
    const id = value.id
    return typeof id === "string" && id.length > 0 && id.length <= 512 ? id : undefined
  }
  return (
    pick(parent) ??
    pick(payload) ??
    pick(payload.response) ??
    pick(payload.message) ??
    pick(payload.interaction)
  )
}

/** Extracts the last reported cost, billed usage and optional provider response id from a decoded payload. */
export function usageFromPayload(payload: unknown): CapturedUsage | undefined {
  if (!isRecord(payload)) return undefined
  const candidates: Array<{ usage: unknown; parent: unknown }> = [
    { usage: payload.usage, parent: payload },
    { usage: isRecord(payload.response) ? payload.response.usage : undefined, parent: payload.response },
    { usage: isRecord(payload.message) ? payload.message.usage : undefined, parent: payload.message },
    { usage: isRecord(payload.interaction) ? payload.interaction.usage : undefined, parent: payload.interaction },
    { usage: payload.usageMetadata, parent: payload },
  ]
  for (const { usage, parent } of candidates) {
    const captured = capturedFromUsage(usage)
    if (captured) {
      const responseId = providerResponseId(payload, parent)
      return responseId ? { ...captured, responseId } : captured
    }
  }
  return undefined
}

/** Extracts a provider response id from official step metadata shapes without decoding message content. */
export function responseIdFromNative(native: unknown): string | undefined {
  if (!isRecord(native)) return undefined
  for (const value of Object.values(native)) {
    if (!isRecord(value)) continue
    for (const field of ["responseId", "interactionId"]) {
      const id = value[field]
      if (typeof id === "string" && id.length > 0 && id.length <= 512) return id
    }
  }
  const direct = native.responseId
  return typeof direct === "string" && direct.length > 0 && direct.length <= 512 ? direct : undefined
}

/**
 * Incremental SSE/JSON parser that keeps only the last usage-bearing payload.
 * Lines are processed as they complete, so memory stays bounded by the longest
 * single SSE event rather than the whole response. Chunks without any token or
 * billing field are skipped before JSON parsing.
 */
export class UsageCaptureParser {
  private buffer = ""
  private scanned = 0
  private latest: CapturedUsage | undefined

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
      const data = line.slice(5).trim()
      if (data && data !== "[DONE]") this.payloadText(data)
      return
    }
    if (line.startsWith("{")) this.payloadText(line)
  }

  private payloadText(text: string) {
    if (
      !text.includes("opencode") &&
      !text.includes('"cost"') &&
      !text.includes('"input_tokens"') &&
      !text.includes('"prompt_tokens"') &&
      !text.includes('"usageMetadata"')
    ) {
      return
    }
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
        tokens: captured.tokens ?? this.latest?.tokens,
        responseId: captured.responseId ?? this.latest?.responseId,
      }
    } catch {
      // Malformed or partial payloads never break capture.
    }
  }
}

export interface FrameCapture {
  readonly usage?: CapturedUsage
  readonly responseId?: string
  readonly type?: string
  readonly created: boolean
  readonly terminal: boolean
}

/** Inspects one complete WebSocket frame without retaining its content. */
export function captureFrameEvent(frame: string): FrameCapture | undefined {
  if (typeof frame !== "string" || frame.length === 0) return undefined
  if (
    !frame.includes("opencode") &&
    !frame.includes('"cost"') &&
    !frame.includes('"input_tokens"') &&
    !frame.includes('"prompt_tokens"') &&
    !frame.includes('"usageMetadata"') &&
    !frame.includes("response.created") &&
    !frame.includes("response.completed") &&
    !frame.includes("response.incomplete") &&
    !frame.includes("response.failed")
  ) {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(frame)
  } catch {
    return undefined
  }
  const type = isRecord(parsed) && typeof parsed.type === "string" ? parsed.type : undefined
  const usage = usageFromPayload(parsed)
  const responseId = isRecord(parsed)
    ? providerResponseId(parsed, isRecord(parsed.response) ? parsed.response : parsed)
    : undefined
  const created = type === "response.created"
  const terminal =
    type === undefined ||
    !type.startsWith("response.") ||
    type === "response.completed" ||
    type === "response.incomplete" ||
    type === "response.failed"
  if (!usage && !created && !terminal) return undefined
  return {
    ...(usage ? { usage } : {}),
    ...(responseId ? { responseId } : {}),
    ...(type ? { type } : {}),
    created,
    terminal,
  }
}

/** Extracts usage fields from one complete WebSocket frame without retaining its content. */
export function captureFromFrame(frame: string): CapturedUsage | undefined {
  return captureFrameEvent(frame)?.usage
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
