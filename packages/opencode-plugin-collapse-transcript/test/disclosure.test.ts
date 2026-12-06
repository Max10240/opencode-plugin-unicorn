import { expect, test } from "bun:test"
import {
  clickHeader,
  collectHeaders,
  headerAt,
  headerState,
  isExpanded,
  subtreeText,
  type MouseEventLike,
  type RenderNode,
} from "../src/disclosure.js"

function node(options: Partial<RenderNode> & { text?: string } = {}): RenderNode {
  const children = options.getChildren?.() ?? []
  return {
    ...(options.text === undefined ? {} : { plainText: options.text }),
    height: 1,
    ...options,
    ...(children.length === 0 && options.getChildren === undefined ? {} : { getChildren: () => children }),
  }
}

function header(text: string, parentHeight = 1, extra: Partial<RenderNode> = {}): RenderNode {
  const parent = node({ height: parentHeight })
  return node({
    text,
    parent,
    _mouseListeners: { up() {} },
    ...extra,
  })
}

test("recognises every process group OpenCode renders", () => {
  for (const label of [
    "+ Thought",
    "- Thought · 2 steps",
    "\u2212 1 read, 2 edits",
    "\u2212 2 thoughts, 1 command",
    "\u2192 Explored: 2 searches, 1 fetch",
    "\u2731 Exploring: 1 read",
    "\u25c8 Instructions: 2 files",
    "Thinking: planning the next step",
  ]) {
    expect(headerState(header(label, 3))).toBeDefined()
  }
})

test("does not mistake tool rows or media rows for group headers", () => {
  for (const label of [
    "\u2192 Read /srv/app/index.ts",
    "\u25c8 Web Search via Exa \"needle\"",
    "Running command…",
    "Preparing read…",
    "Image preview: chart.png",
    "Jump to latest ↓",
  ]) {
    expect(headerState(header(label, 3))).toBeUndefined()
  }
})

test("reads disclosure from state icons and body height", () => {
  expect(headerState(header("+ Thought", 1))?.expanded).toBe(false)
  expect(headerState(header("- Thought", 1))?.expanded).toBe(true)
  expect(headerState(header("\u2212 1 read", 1))?.expanded).toBe(true)
  // A collapsed group whose parent is only the header row.
  expect(headerState(header("\u2192 Explored: 1 read", 1))?.expanded).toBe(false)
  // An expanded exploration or instructions group grows its parent beyond the one-row header.
  expect(headerState(header("\u2192 Explored: 1 read", 2))?.expanded).toBe(true)
  expect(headerState(header("\u25c8 Instructions: 2 files", 2))?.expanded).toBe(true)
  // Running groups replace their icon with a spinner frame; height still tells disclosure.
  expect(headerState(header("\u28fe Thinking: plan", 1))?.expanded).toBe(false)
  expect(headerState(header("\u28fe Thinking: plan", 2))?.expanded).toBe(true)
})

test("requires a mouse-up handler and a one-row header", () => {
  expect(headerState(node({ text: "+ Thought" }))).toBeUndefined()
  expect(headerState(node({ text: "+ Thought", _mouseListeners: { up() {} }, height: 3 }))).toBeUndefined()
  expect(isExpanded(node({ text: "- Thought", _mouseListeners: { up() {} }, isDestroyed: true }))).toBe(false)
})

test("collects every mounted header, including offscreen rows", () => {
  const root = node({
    height: 10,
    getChildren: () => [
      header("- Thought", 2),
      header("+ Thought", 1),
      node({
        height: 3,
        getChildren: () => [header("- 1 read", 4)],
      }),
    ],
  })
  expect(collectHeaders(root).map((item) => item.label)).toEqual([
    "- Thought",
    "+ Thought",
    "- 1 read",
  ])
})

test("finds the header under a click by walking ancestors only", () => {
  const anchor: RenderNode = { height: 2 }
  let icon: RenderNode
  let label: RenderNode
  const headerNode: RenderNode = {
    height: 1,
    parent: anchor,
    _mouseListeners: { up() {} },
    getChildren: () => [icon, label],
  }
  icon = { height: 1, plainText: "-", parent: headerNode }
  label = { height: 1, plainText: "Thought", parent: headerNode }

  let toolRow: RenderNode
  const body: RenderNode = { height: 4, parent: anchor, getChildren: () => [toolRow] }
  toolRow = { height: 1, plainText: "Read /srv/app/index.ts", parent: body }
  const group: RenderNode = { height: 5, parent: anchor, getChildren: () => [headerNode, body] }

  // The target chain is child text → header row.
  expect(headerAt(label)).toBe(headerNode)
  expect(headerAt(headerNode)).toBe(headerNode)
  // A body/tool click never reaches the sibling header.
  expect(headerAt(toolRow)).toBeUndefined()
  expect(headerAt(body)).toBeUndefined()
  expect(headerAt(group)).toBeUndefined()
})

test("a synthetic click delivers the same mouse-up handler a real header click runs", () => {
  const seen: MouseEventLike[] = []
  const target = node({
    text: "- Thought",
    _mouseListeners: { up: (event) => seen.push(event) },
    processMouseEvent(event) {
      event.currentTarget = target
      target._mouseListeners?.up?.(event)
    },
  })
  clickHeader(target)
  expect(seen).toHaveLength(1)
  expect(seen[0]).toMatchObject({ type: "up", button: 0, currentTarget: target })
})

test("subtree text flattens nested text rows", () => {
  expect(
    subtreeText(
      node({
        getChildren: () => [
          node({ text: "\u2212" }),
          node({ text: "2" }),
          node({ text: "thoughts, 1 edit" }),
        ],
      }),
    ),
  ).toBe("\u2212 2 thoughts, 1 edit")
})
