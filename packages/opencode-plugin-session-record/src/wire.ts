import { createHash } from "node:crypto"
import { createTwoFilesPatch } from "diff"

export type ByteDelta = {
  readonly format: "opencode-session-record/byte-delta"
  readonly version: 1
  readonly seq: number
  readonly base: number
  readonly baseBytes: number
  readonly baseSha256: string
  readonly prefixBytes: number
  readonly suffixBytes: number
  readonly removeBytes: number
  readonly insertBase64: string
  readonly insertBytes: number
  readonly resultBytes: number
  readonly resultSha256: string
}

export type BodyFormat = "json" | "text" | "binary"

export type BodyInfo = {
  readonly format: BodyFormat
  readonly encoding: "utf-8" | "binary"
  readonly text?: string
}

export function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex")
}

export async function readRequestBody(request: Request): Promise<Buffer> {
  return Buffer.from(await request.clone().arrayBuffer())
}

export function inspectBody(body: Buffer): BodyInfo {
  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(body)
  } catch {
    return { format: "binary", encoding: "binary" }
  }
  try {
    JSON.parse(text)
    return { format: "json", encoding: "utf-8", text }
  } catch {
    return { format: "text", encoding: "utf-8", text }
  }
}

export function makeByteDelta(input: {
  readonly seq: number
  readonly baseSeq: number
  readonly base: Buffer
  readonly next: Buffer
}): ByteDelta {
  const { base, next } = input
  const maxPrefix = Math.min(base.length, next.length)
  let prefixBytes = 0
  while (prefixBytes < maxPrefix && base[prefixBytes] === next[prefixBytes]) prefixBytes += 1

  let suffixBytes = 0
  const maxSuffix = Math.min(base.length, next.length) - prefixBytes
  while (
    suffixBytes < maxSuffix &&
    base[base.length - 1 - suffixBytes] === next[next.length - 1 - suffixBytes]
  ) {
    suffixBytes += 1
  }

  const insert = next.subarray(prefixBytes, next.length - suffixBytes)
  return {
    format: "opencode-session-record/byte-delta",
    version: 1,
    seq: input.seq,
    base: input.baseSeq,
    baseBytes: base.length,
    baseSha256: sha256(base),
    prefixBytes,
    suffixBytes,
    removeBytes: base.length - prefixBytes - suffixBytes,
    insertBase64: insert.toString("base64"),
    insertBytes: insert.length,
    resultBytes: next.length,
    resultSha256: sha256(next),
  }
}

/** Rebuild a body from the byte delta and verify its length and hash. */
export function applyByteDelta(base: Buffer, delta: ByteDelta): Buffer {
  if (delta.baseBytes !== base.length) throw new Error("Byte delta base length does not match")
  if (sha256(base) !== delta.baseSha256) throw new Error("Byte delta base hash does not match")
  const result = Buffer.concat([
    base.subarray(0, delta.prefixBytes),
    Buffer.from(delta.insertBase64, "base64"),
    base.subarray(base.length - delta.suffixBytes),
  ])
  if (result.length !== delta.resultBytes) throw new Error("Byte delta result length does not match")
  if (sha256(result) !== delta.resultSha256) throw new Error("Byte delta result hash does not match")
  return result
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue)
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .filter((key) => record[key] !== undefined)
        .map((key) => [key, sortValue(record[key])]),
    )
  }
  return value
}

/** Deterministic, pretty JSON for human review. */
export function canonicalJson(body: Buffer): string | undefined {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(body)
    return `${JSON.stringify(sortValue(JSON.parse(text)), null, 2)}\n`
  } catch {
    return undefined
  }
}

export function humanDiff(input: {
  readonly base: Buffer
  readonly next: Buffer
  readonly baseLabel: string
  readonly nextLabel: string
  readonly maxBytes: number
}): string {
  if (input.base.length + input.next.length > input.maxBytes) {
    return `Human diff skipped: the two bodies exceed ${input.maxBytes} bytes. See the machine delta for the exact change.\n`
  }
  const base = canonicalJson(input.base)
  const next = canonicalJson(input.next)
  if (base !== undefined && next !== undefined) {
    return createTwoFilesPatch(
      input.baseLabel,
      input.nextLabel,
      base,
      next,
      "",
      "",
      { context: 3 },
    )
  }
  let baseText: string
  let nextText: string
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true })
    baseText = decoder.decode(input.base)
    nextText = decoder.decode(input.next)
  } catch {
    return "Binary body changed. See the machine delta for the exact bytes.\n"
  }
  return createTwoFilesPatch(input.baseLabel, input.nextLabel, baseText, nextText, "", "", { context: 3 })
}

const REDACTED_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "anthropic-api-key",
  "openai-api-key",
  "x-amz-security-token",
])

export function redactHeaders(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [name, value] of [...headers.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    result[name.toLowerCase()] = REDACTED_HEADERS.has(name.toLowerCase()) ? "[REDACTED]" : value
  }
  return result
}

export function redactUrl(value: string): string {
  try {
    const url = new URL(value)
    for (const key of [...url.searchParams.keys()]) {
      if (/key|token|secret|auth|password/i.test(key)) url.searchParams.set(key, "[REDACTED]")
    }
    return url.toString()
  } catch {
    return value
  }
}

export function protocolTag(url: string): string {
  const value = url.toLowerCase()
  if (value.includes("/chat/completions")) return "openai-chat"
  if (value.includes("/responses/compact") || value.endsWith("/compact")) return "compaction"
  if (value.includes("/responses")) return "openai-responses"
  if (value.includes("/messages")) return "anthropic-messages"
  if (value.includes(":generatecontent")) return "google-generative"
  return "unknown"
}

export function bodyFileName(seq: number, format: BodyFormat): string {
  const stem = String(seq).padStart(6, "0")
  if (format === "json") return `${stem}-body-full.json`
  if (format === "text") return `${stem}-body-full.txt`
  return `${stem}-body-full.bin`
}

export function deltaFileName(seq: number): string {
  return `${String(seq).padStart(6, "0")}-body-machine-delta.json`
}

export function humanFileName(seq: number): string {
  return `${String(seq).padStart(6, "0")}-body-human.diff`
}
