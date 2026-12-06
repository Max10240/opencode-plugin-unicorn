/**
 * Read-only helpers for OpenCode's TUI render tree.
 *
 * The plugin API does not expose transcript disclosure state, so this module recognises process
 * group headers by the row they render and the mouse-up handler OpenCode attaches to them.
 */

export type MouseEventLike = {
  type: string
  button: number
  x: number
  y: number
  currentTarget?: RenderNode | null
  propagationStopped: boolean
  defaultPrevented: boolean
  stopPropagation(): void
  preventDefault(): void
}

export type RenderNode = {
  readonly plainText?: string
  readonly height?: number
  readonly parent?: RenderNode | null
  readonly isDestroyed?: boolean
  readonly _mouseListeners?: { readonly up?: (event: MouseEventLike) => void }
  getChildren?: () => RenderNode[]
  processMouseEvent?: (event: MouseEventLike) => void
  once?: (event: string, listener: () => void) => void
  off?: (event: string, listener: () => void) => void
}

export type Renderer = {
  readonly root: RenderNode
  requestAnimationFrame?: (callback: () => void) => number
  cancelAnimationFrame?: (handle: number) => void
  requestRender?: () => void
  on?: (event: string, listener: () => void) => void
  off?: (event: string, listener: () => void) => void
  sendMouseEvent?: (target: RenderNode, event: MouseEventLike) => void
}

export type Header = {
  readonly node: RenderNode
  readonly label: string
  readonly expanded: boolean
}

const EXPANDED_ICONS = new Set(["\u2212", "-"])
const COLLAPSED_ICONS = new Set(["+"])
// Icons that do not change when the group opens: completion is signalled by the icon, disclosure
// by the body the group renders underneath.
const DETAIL_ICONS = new Set(["\u2192", "\u2731", "\u25c8"])
const LABEL_PREFIX = /^[^\p{L}\p{N}]+/u
const COUNTED_GROUP = /^\d+\s+(thoughts?|commands?|edits?|reads?|tools?|steps?|instructions?)\b/i
const NAMED_GROUP = /^(Thought|Thinking|Explored|Exploring|Instructions?)\b/i
const SPINNER_ICON = /^\p{So}/u

export function headerState(node: RenderNode): Header | undefined {
  try {
    if (node.isDestroyed) return
    if (!node._mouseListeners?.up) return
    const height = numberOr(node.height, 1)
    // A group header is one row. An ancestor that wraps both the header and the body can also
    // listen for mouse-up and start with the same text; its height spans the body, so skip it.
    if (height > 2) return
    const label = subtreeText(node)
    if (!label) return
    const body = label.replace(LABEL_PREFIX, "").trim()
    if (!isGroupLabel(body)) return
    const icon = label[0] ?? ""
    const anchorHeight = numberOr(node.parent?.height, height)
    return { node, label, expanded: isExpandedIcon(icon, anchorHeight, height) }
  } catch {
    return
  }
}

export function isGroupLabel(body: string): boolean {
  return COUNTED_GROUP.test(body) || NAMED_GROUP.test(body.replace(LABEL_PREFIX, "").trim())
}

export function isExpandedIcon(icon: string, anchorHeight: number, headerHeight: number): boolean {
  if (COLLAPSED_ICONS.has(icon)) return false
  if (EXPANDED_ICONS.has(icon)) return true
  if (DETAIL_ICONS.has(icon)) return anchorHeight > headerHeight
  // A running group replaces its disclosure icon with a spinner frame; the body height still
  // tells whether it is open.
  if (SPINNER_ICON.test(icon)) return anchorHeight > headerHeight
  return false
}

export function isLive(node: RenderNode): boolean {
  return !node.isDestroyed
}

export function isExpanded(node: RenderNode): boolean {
  try {
    return headerState(node)?.expanded === true
  } catch {
    return false
  }
}

/** The clickable group header containing `target`, found by walking ancestors only. */
export function headerAt(target: RenderNode): RenderNode | undefined {
  try {
    let node: RenderNode | null | undefined = target
    while (node) {
      if (headerState(node)) return node
      node = node.parent
    }
  } catch {
    return
  }
}

/** Every mounted group header, in render order. Offscreen rows are included while still mounted. */
export function collectHeaders(root: RenderNode): Header[] {
  const headers: Header[] = []
  const seen = new Set<RenderNode>()
  const walk = (node: RenderNode) => {
    if (node.isDestroyed) return
    const state = headerState(node)
    if (state && !seen.has(node)) {
      seen.add(node)
      headers.push(state)
    }
    let children: RenderNode[] = []
    try {
      children = node.getChildren?.() ?? []
    } catch {
      return
    }
    for (const child of children) walk(child)
  }
  walk(root)
  return headers
}

/** The same synthetic mouse-up a real header click delivers, invoked on the header node. */
export function clickHeader(node: RenderNode): void {
  node.processMouseEvent?.({
    type: "up",
    button: 0,
    x: 0,
    y: 0,
    propagationStopped: false,
    defaultPrevented: false,
    stopPropagation() {
      this.propagationStopped = true
    },
    preventDefault() {
      this.defaultPrevented = true
    },
  })
}

export function subtreeText(node: RenderNode): string {
  const parts: string[] = []
  const walk = (current: RenderNode) => {
    if (current.isDestroyed) return
    const text = textOf(current)
    if (text) parts.push(text)
    let children: RenderNode[] = []
    try {
      children = current.getChildren?.() ?? []
    } catch {
      return
    }
    for (const child of children) walk(child)
  }
  walk(node)
  return parts.join(" ").replace(/\s+/g, " ").trim()
}

function textOf(node: RenderNode): string {
  try {
    const text = node.plainText
    return typeof text === "string" ? text : ""
  } catch {
    return ""
  }
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}
