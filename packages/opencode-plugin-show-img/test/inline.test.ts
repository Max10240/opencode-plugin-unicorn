import { expect, test } from "bun:test"
import type { Renderable } from "@opentui/core"
import { nearViewport, previewAnchors, previewEntries } from "../src/inline.js"

const tool = (id: string, name = "show_img_to_user", status = "completed") => ({ type: "tool", id, name, state: { status, metadata: { imagePreview: { assetID: id, name: `${id}.png` } } } })

test("each completed preview keeps its tool anchor and the message fallback used by grouped low-verbosity rows", () => {
  const entries = previewEntries("s", [{ id: "m", type: "assistant", content: [{ type: "text", text: "Here is the image" }, tool("first"), tool("second", "image_gen"), tool("pending", "show_img_to_user", "running"), tool("legacy", "show_img"), tool("other", "read")] }])
  expect(entries).toHaveLength(3)
  expect(entries[0].anchors).toEqual(["session-part:m:first", "session-part:m:text:0", "m"])
  expect(entries[1].anchors).toEqual(["session-part:m:second", "session-part:m:text:0", "m"])
  expect(entries[2].anchors).toEqual(["session-part:m:legacy", "session-part:m:text:0", "m"])
  expect(entries[0].key).not.toBe(entries[1].key)
  expect(previewEntries("s", [{ id: "m", type: "assistant", content: [{ type: "reasoning", text: "thought" }, tool("image")] }])[0].anchors).toEqual(["session-part:m:image", "session-part:m:text:0", "m"])
})

test("multi-step turns fall back to neighbouring steps when the tool message id was never assigned to a row", () => {
  // Real shape: step1 reasoning+text+shell, step2 shell, step3 show_img_to_user.
  // Low verbosity merges the three shell/show tools into one activity group whose
  // row carries no id, and step3's message id is assigned to no row at all.
  const step = (id: string, content: readonly { type: string; id?: string; name?: string; text?: string; state?: unknown }[]) => ({ id, type: "assistant", content })
  const entries = previewEntries("s", [
    { id: "u", type: "user", content: [] },
    step("m1", [{ type: "reasoning", text: "thinking" }, { type: "text", text: "checking" }, tool("shell1", "shell")]),
    step("m2", [{ type: "reasoning", text: "" }, tool("shell2", "shell")]),
    step("m3", [{ type: "reasoning", text: "" }, tool("show")]),
    { id: "u2", type: "user", content: [] },
  ])
  expect(entries).toHaveLength(1)
  expect(entries[0].anchors.slice(0, 5)).toEqual([
    "session-part:m3:show",
    "session-part:m3:text:0",
    "m3",
    "session-part:m2:text:0",
    "m2",
  ])
  expect(entries[0].anchors).toContain("session-part:m1:text:0")
  expect(entries[0].anchors).toContain("m1")
  expect(entries[0].anchors).not.toContain("u")
  expect(entries[0].anchors).not.toContain("u2")
})

test("multiple references from one tool call share a message group and keep unique keys", () => {
  const multi = {
    type: "tool",
    id: "multi",
    name: "show_img_to_user",
    state: {
      status: "completed",
      metadata: {
        imagePreviews: [
          { assetID: "one", name: "one.png" },
          { assetID: "two", name: "two.png" },
        ],
      },
    },
  }
  const entries = previewEntries("s", [{ id: "m", type: "assistant", content: [multi] }])
  expect(entries).toHaveLength(2)
  expect(entries.map((entry) => entry.name)).toEqual(["one.png", "two.png"])
  expect(entries[0].groupKey).toBe("s:m")
  expect(entries[1].groupKey).toBe("s:m")
  expect(entries[0].key).not.toBe(entries[1].key)
  expect(entries[0].anchors).toEqual(["session-part:m:multi", "session-part:m:text:0", "m"])
  expect(entries[1].anchors).toEqual(["session-part:m:multi", "session-part:m:text:0", "m"])
})

test("reverted messages, malformed references and non-assistant messages cannot create previews", () => {
  expect(previewEntries("s", [{ id: "m", type: "user", content: [tool("image")] }])).toEqual([])
  expect(previewEntries("s", [{ id: "m", type: "assistant", content: [tool("image")] }], "m")).toEqual([])
  expect(previewEntries("s", [{ id: "m", type: "assistant", content: [{ ...tool("image"), state: { status: "completed", metadata: {} } }] }])).toEqual([])
})

test("only visible transcript anchors are used, never hidden tabs, dialogs or the composer", () => {
  const entries = previewEntries("s", [{ id: "m", type: "assistant", content: [tool("image")] }])
  const node = (id: string | undefined, children: any[] = [], extra = {}) => ({ id, visible: true, isDestroyed: false, height: 1, getChildren: () => children, ...extra })
  const visible = node("m")
  const hidden = node("m", [], { visible: false })
  const root = node("root", [node(undefined), node("composer", [node("m")]), node("scroll", [hidden, visible], { scrollTo() {}, viewport: {} })])
  expect(previewAnchors(root as unknown as Renderable, entries).get("m")).toBe(visible as any)
  visible.isDestroyed = true
  expect(previewAnchors(root as unknown as Renderable, entries).size).toBe(0)
})

test("decoding is limited to the viewport and one adjacent screen", () => {
  const scroll = { parent: null, scrollTo() {}, viewport: { y: 10, height: 20 } }
  const target = { parent: scroll, y: 40, height: 10 }
  expect(nearViewport(target as unknown as Renderable)).toBe(true)
  target.y = 80
  expect(nearViewport(target as unknown as Renderable)).toBe(false)
  target.y = -40
  expect(nearViewport(target as unknown as Renderable)).toBe(false)
})

test("a zero-size transcript in a hidden tab cannot shadow the active message anchor", () => {
  const entries = previewEntries("s", [{ id: "m", type: "assistant", content: [tool("image")] }])
  const anchor = () => ({ id: "m", visible: true, isDestroyed: false, height: 1, getChildren: () => [] })
  const active = anchor()
  const hidden = anchor()
  const scroll = (node: ReturnType<typeof anchor>, height: number) => ({ visible: true, isDestroyed: false, height, viewport: { width: 80, height }, scrollTo() {}, getChildren: () => [node] })
  const root = { visible: true, isDestroyed: false, getChildren: () => [scroll(active, 20), scroll(hidden, 0)] }
  expect(previewAnchors(root as unknown as Renderable, entries).get("m")).toBe(active as any)
})
