import { sha256 } from "./wire.js"

type UnknownRecord = Record<string, unknown>

const VOLATILE_KEYS = new Set(["providerMetadata", "native", "cache", "metadata"])

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function strip(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(strip)
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !VOLATILE_KEYS.has(key))
      .map(([key, item]) => [key, strip(item)]),
  )
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
      .join(",")}}`
  }
  return JSON.stringify(value)
}

export function messageFingerprint(message: unknown): string {
  const record = isRecord(message) ? message : {}
  const id = typeof record.id === "string" ? record.id : ""
  return `${id}:${sha256(stable(strip(message)))}`
}

export function messageFingerprints(messages: readonly unknown[]): string[] {
  return messages.map(messageFingerprint)
}

/** True when every previous message is still the leading part of the next request. */
export function isPrefixExtension(previous: readonly string[], next: readonly string[]): boolean {
  if (next.length < previous.length) return false
  for (let index = 0; index < previous.length; index += 1) {
    if (previous[index] !== next[index]) return false
  }
  return true
}

export function messageText(message: unknown): string {
  if (!isRecord(message)) return ""
  const content = message.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .flatMap((part) => {
      if (!isRecord(part)) return []
      if (part.type === "text" && typeof part.text === "string") return [part.text]
      return []
    })
    .join("")
}

export function isCheckpointText(text: string): boolean {
  return text.includes("<conversation-checkpoint>")
}

function isSyntheticUserText(text: string): boolean {
  return (
    isCheckpointText(text) ||
    text.startsWith("The following shell command was executed by the user:") ||
    text.startsWith("The working directory has been changed to") ||
    text.startsWith("[Skill activated:")
  )
}

export type UserMessageInfo = { readonly id?: string; readonly text: string; readonly key: string }

/** The newest user prompt, skipping compaction checkpoints and synthetic user-role notices. */
export function lastUserMessage(messages: readonly unknown[]): UserMessageInfo | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!isRecord(message) || message.role !== "user") continue
    const text = messageText(message)
    if (isSyntheticUserText(text)) continue
    const id = typeof message.id === "string" ? message.id : undefined
    return { ...(id === undefined ? {} : { id }), text, key: id ?? `text:${sha256(text)}` }
  }
  return undefined
}

/** Summary checkpoints and native provider windows both replace the canonical history. */
export function detectCompaction(messages: readonly unknown[]): "summary" | "native" | undefined {
  let summary = false
  for (const message of messages) {
    if (!isRecord(message)) continue
    if (message.role === "user" && isCheckpointText(messageText(message))) summary = true
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (isRecord(part) && part.type === "compaction") return "native"
    }
  }
  return summary ? "summary" : undefined
}

/** Fingerprint of the message carrying the compaction checkpoint (summary text or native part). */
export function compactionKey(messages: readonly unknown[]): string | undefined {
  for (const message of messages) {
    if (!isRecord(message)) continue
    if (message.role === "user" && isCheckpointText(messageText(message))) return messageFingerprint(message)
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (isRecord(part) && part.type === "compaction") return messageFingerprint(message)
    }
  }
  return undefined
}
