import type { Renderable, ScrollBoxRenderable } from "@opentui/core"
import { previewReferences, type PreviewReference } from "./preview-rpc.js"

export type PreviewEntry = PreviewReference & { key: string; groupKey: string; sessionID: string; anchors: string[] }
type Message = { id: string; type: string; content?: readonly { type: string; id?: string; name?: string; text?: string; state?: unknown }[] }

export function previewEntries(sessionID: string, messages: readonly Message[], revertID?: string): PreviewEntry[] {
  return messages.flatMap((message, index) => {
    if (message.type !== "assistant" || (revertID && message.id >= revertID)) return []
    let fallbacks: string[] | undefined
    return (message.content ?? []).flatMap((part): PreviewEntry[] => {
      if (part.type !== "tool") return []
      const state = part.state as { status?: unknown; metadata?: unknown } | undefined
      if (!part.id || !["show_img_to_user", "show_img", "image_gen"].includes(part.name ?? "") || state?.status !== "completed") return []
      const references = previewReferences(state.metadata)
      if (references.length === 0) return []
      // Computed lazily: most assistant messages have no previews.
      const resolved = fallbacks ??= fallbackAnchors(messages, index)
      const groupKey = `${sessionID}:${message.id}`
      const anchor = `session-part:${message.id}:${part.id}`
      return references.map((reference, refIndex) => ({
        ...reference,
        key: refIndex === 0 ? `${groupKey}:${part.id}` : `${groupKey}:${part.id}#${refIndex}`,
        groupKey,
        sessionID,
        anchors: [anchor, ...resolved],
      }))
    })
  })
}

/**
 * Fallback row ids, nearest first. Grouped rows carry no id, and a message id is
 * only assigned to the first row that references it, so a tool in a later step of
 * a multi-step turn (grouped with earlier steps) has neither anchor in the tree.
 * Its neighbours in the same contiguous assistant run still have identifiable
 * rows (their first text row or their assigned message row) near the group.
 */
function fallbackAnchors(messages: readonly Message[], index: number): string[] {
  const own = messages[index]!
  const anchors = [`session-part:${own.id}:text:0`, own.id]
  let prev = true
  let next = true
  for (let d = 1; d <= 64 && (prev || next); d++) {
    if (prev) {
      const m = messages[index - d]
      if (m?.type === "assistant") anchors.push(`session-part:${m.id}:text:0`, m.id)
      else prev = false
    }
    if (next) {
      const m = messages[index + d]
      if (m?.type === "assistant") anchors.push(`session-part:${m.id}:text:0`, m.id)
      else next = false
    }
  }
  return anchors
}

export function previewAnchors(root: Renderable, entries: readonly PreviewEntry[]) {
  const wanted = new Set(entries.flatMap((entry) => entry.anchors))
  const found = new Map<string, Renderable>()
  if (!wanted.size) return found
  const visit = (node: Renderable, transcript = false) => {
    if (node.isDestroyed || !node.visible || node.id?.startsWith("show-img-preview:")) return
    if ("scrollTo" in node && "viewport" in node) {
      const viewport = (node as ScrollBoxRenderable).viewport
      if (viewport.width <= 0 || viewport.height <= 0) return
      transcript = true
    }
    if (transcript && wanted.has(node.id) && node.height > 0) found.set(node.id, node)
    for (const child of node.getChildren()) visit(child, transcript)
  }
  visit(root)
  return found
}

export function nearViewport(target: Renderable) {
  for (let node = target.parent; node; node = node.parent) {
    if (!("scrollTo" in node && "viewport" in node)) continue
    const viewport = (node as ScrollBoxRenderable).viewport
    return viewport.height > 0 && target.y + target.height >= viewport.y - viewport.height && target.y <= viewport.y + 2 * viewport.height
  }
  return false
}
