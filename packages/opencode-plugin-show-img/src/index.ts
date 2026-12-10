import type { Context } from "@opencode/plugin/promise/plugin"
import { Plugin } from "@opencode/plugin"
import { Error as ToolError } from "@opencode/plugin/promise/tool"
import { createPreviewAssets } from "./preview-assets.js"
import { ImagePreview, showImgEnabled, type PreviewReference } from "./preview-rpc.js"

export default Plugin.define({
  id: "max10240.show-img",
  setup(context) {
    if (showImgEnabled(context.options)) return setupShowImg(context)
  },
})

export async function setupShowImg(context: Context) {
  if (!showImgEnabled(context.options)) return async () => {}
  const assets = createPreviewAssets(context.storage)
  const rpc = await context.rpc.register(ImagePreview, {
    read: async (rawInput, request) => {
      const input = rawInput as { sessionID: string; assetID: string }
      try {
        return await assets.read(
          input.sessionID,
          input.assetID,
          request.signal,
          (ownerSessionID) => assets.isAncestor(input.sessionID, ownerSessionID),
        )
      } catch {
        return request.error("unavailable", "Image preview is unavailable", {})
      }
    },
  })
  const abort = new AbortController()
  void watchLifecycle(context, assets, abort.signal)
  try {
    const registration = await context.tool.transform((editor) => {
      editor.add({
        name: "show_img_to_user",
        options: { codemode: false },
        description: "Display server-side images to the user in the TUI. Images never enter model context, so you cannot see them; use read to inspect an image.",
        input: {
          type: "object",
          properties: {
            abs_file_path: { type: "string", description: "Absolute image file path on the server. Pass this or abs_file_paths. PNG, JPEG, GIF or WebP, up to 20 MiB." },
            abs_file_paths: {
              type: "array",
              items: { type: "string" },
              minItems: 1,
              description: "Absolute image file paths on the server. Pass this or abs_file_path. PNG, JPEG, GIF or WebP, up to 20 MiB each.",
            },
          },
          required: [],
          additionalProperties: false,
        },
        execute: async (rawInput, tool) => {
          const input = rawInput as { abs_file_path?: unknown; abs_file_paths?: unknown }
          const single = input.abs_file_path !== undefined
          const multiple = input.abs_file_paths !== undefined
          if (single && multiple) {
            throw new ToolError({ message: "Use abs_file_path or abs_file_paths, not both" })
          }
          if (!single && !multiple) {
            throw new ToolError({ message: "Pass abs_file_path or abs_file_paths" })
          }
          const values = single ? [input.abs_file_path] : input.abs_file_paths
          if (!Array.isArray(values) || values.length === 0 || values.some((value) => typeof value !== "string" || !value.trim())) {
            throw new ToolError({ message: "Provide one or more absolute image paths" })
          }
          const paths = [...new Set(values.map((value) => value.trim()))]
          const references: PreviewReference[] = []
          try {
            for (const path of paths) references.push(await assets.register(tool.sessionID, path))
            return {
              content: references.length === 1
                ? "Image displayed to the user only. You cannot see it, and its content was not added to model context."
                : `${references.length} images displayed to the user only. You cannot see them, and their content was not added to model context.`,
              metadata: { imagePreview: references[0], imagePreviews: references },
            }
          } catch (error) {
            await Promise.allSettled(references.map((reference) => assets.remove(reference.assetID)))
            throw new ToolError({ message: error instanceof Error ? error.message : "Could not prepare image preview" })
          }
        },
      })
    })
    return async () => {
      abort.abort()
      try { await registration.dispose() } finally { await rpc.dispose() }
    }
  } catch (error) {
    abort.abort()
    await rpc.dispose()
    throw error
  }
}

async function watchLifecycle(
  context: Context,
  assets: ReturnType<typeof createPreviewAssets>,
  signal: AbortSignal,
) {
  try {
    for await (const event of context.event.subscribe({
      signal,
      types: ["session.forked", "session.deleted"],
    })) {
      const data = event.data as { sessionID?: unknown; parentID?: unknown }
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
      if (sessionID === undefined) continue
      if (event.type === "session.forked") {
        if (typeof data.parentID === "string") await assets.fork(sessionID, data.parentID)
        continue
      }
      if (event.type === "session.deleted") {
        await assets.removeSessionTree(sessionID, async (id) => {
          try {
            await context.session.get({ sessionID: id as never })
            return true
          } catch {
            return false
          }
        })
      }
    }
  } catch {
    // A dropped stream keeps the existing assets; a later deletion cleans them.
  }
}
