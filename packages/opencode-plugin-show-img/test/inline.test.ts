import { expect, test } from "bun:test"
import type { Renderable } from "@opentui/core"
import { nearViewport, previewAnchors, previewEntries } from "../src/inline.js"

const tool = (id: string, name = "show_img_to_user", status = "completed") => ({ type: "tool", id, name, state: { status, metadata: { imagePreview: { assetID: id, name: `${id}.png` } } } })

test("each completed preview keeps its tool anchor and the message fallback used by grouped low-verbosity rows", () => {
  const entries = previewEntries("s", [{ id: "m", type: "assistant", content: [{ type: "text", text: "Here is the image" }, tool("first"), tool("second", "image_gen"), tool("pending", "show_img_to_user", "running"), tool("legacy", "show_img"), tool("other", "read")] }])
  expect(entries).toHaveLength(3)
  expect(entries[0].anchors).toEqual(["session-part:m:first", "m"])
  expect(entries[1].anchors).toEqual(["session-part:m:second", "m"])
  expect(entries[2].anchors).toEqual(["session-part:m:legacy", "m"])
  expect(entries[0].key).not.toBe(entries[1].key)
  expect(previewEntries("s", [{ id: "m", type: "assistant", content: [{ type: "reasoning", text: "thought" }, tool("image")] }])[0].anchors).toEqual(["session-part:m:image", "m"])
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
  expect(entries[0].anchors).toEqual(["session-part:m:multi", "m"])
  expect(entries[1].anchors).toEqual(["session-part:m:multi", "m"])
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
