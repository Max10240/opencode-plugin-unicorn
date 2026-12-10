import type { Renderable, ScrollBoxRenderable } from "@opentui/core"
import { previewReferences, type PreviewReference } from "./preview-rpc.js"

export type PreviewEntry = PreviewReference & { key: string; groupKey: string; sessionID: string; anchors: string[] }
type Message = { id: string; type: string; content?: readonly { type: string; id?: string; name?: string; text?: string; state?: unknown }[] }

export function previewEntries(sessionID: string, messages: readonly Message[], revertID?: string): PreviewEntry[] {
  return messages.flatMap((message) => {
    if (message.type !== "assistant" || (revertID && message.id >= revertID)) return []
    return (message.content ?? []).flatMap((part): PreviewEntry[] => {
      if (part.type !== "tool") return []
      const state = part.state as { status?: unknown; metadata?: unknown } | undefined
      if (!part.id || !["show_img_to_user", "show_img", "image_gen"].includes(part.name ?? "") || state?.status !== "completed") return []
      const references = previewReferences(state.metadata)
      if (references.length === 0) return []
      const groupKey = `${sessionID}:${message.id}`
      const anchor = `session-part:${message.id}:${part.id}`
      // Low verbosity groups tool rows into an activity summary, and grouped
      // rows carry no id. The first row of an assistant message always keeps
      // the message id, so it is the fallback anchor for every preview.
      return references.map((reference, index) => ({
        ...reference,
        key: index === 0 ? `${groupKey}:${part.id}` : `${groupKey}:${part.id}#${index}`,
        groupKey,
        sessionID,
        anchors: [anchor, message.id],
      }))
    })
  })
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
