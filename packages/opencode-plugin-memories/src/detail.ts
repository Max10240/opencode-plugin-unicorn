import type { DBMessage } from "./types.js"
import { aggregateLines, toolSummary } from "./format.js"

/**
 * All assistant messages until the next user message are one turn, including replies produced
 * after background notifications or idle periods.
 */
export function buildDetail(messages: readonly DBMessage[], seqs: readonly number[], note?: string): string {
  const chunks: string[] = []
  for (const seq of [...seqs].sort((a, b) => a - b)) {
    const index = messages.findIndex((message) => message.type === "user" && message.seq === seq)
    if (index < 0) continue
    const user = messages[index]
    chunks.push(`--- [U${seq}] ---\nUSER:\n${typeof user.data.text === "string" ? user.data.text : ""}`)
    const reply: string[] = []
    const tools: string[] = []
    for (let cursor = index + 1; cursor < messages.length && messages[cursor].type !== "user"; cursor++) {
      for (const part of messages[cursor].parts) {
        if (part.type === "text" && typeof part.text === "string") reply.push(part.text)
        else if (part.type === "tool") {
          const summary = toolSummary(part)
          if (summary) tools.push(`  · ${summary.name}(${summary.args})${summary.status && summary.status !== "ok" ? ` [${summary.status}]` : ""}`)
        }
      }
    }
    const collapsed = aggregateLines(tools)
    chunks.push(`AGENT:\n${reply.join("\n\n") || "(no text reply)"}${collapsed.length > 0 ? `\nTOOLS:\n${collapsed.join("\n")}` : ""}`)
  }
  return `${note ? `${note}\n\n` : ""}${chunks.join("\n\n---\n\n")}`
}
