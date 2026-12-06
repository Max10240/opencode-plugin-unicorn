import { randomUUID } from "node:crypto"
import { open, readFile, realpath } from "node:fs/promises"
import path from "node:path"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { PreviewImage } from "./preview-rpc.js"

const PREFIX = "show-img/"
const FORK_PREFIX = "show-img/fork/"
export const MAX_PREVIEW_BYTES = 20 * 1024 * 1024

type Asset = { sessionID: string; path: string; mime: string; name: string }
type Storage = Pick<Context["storage"], "get" | "set" | "remove"> & Partial<Pick<Context["storage"], "scan">>

export function createPreviewAssets(storage: Storage) {
  const parentOf = async (sessionID: string): Promise<string | undefined> => {
    const value = await storage.get(`${FORK_PREFIX}${sessionID}`)
    return typeof value === "string" ? value : undefined
  }
  const ancestors = async (sessionID: string): Promise<string[]> => {
    const result: string[] = []
    const seen = new Set<string>([sessionID])
    let current = await parentOf(sessionID)
    while (current !== undefined && !seen.has(current) && result.length < 64) {
      result.push(current)
      seen.add(current)
      current = await parentOf(current)
    }
    return result
  }
  const hasDescendant = async (sessionID: string): Promise<boolean> => {
    if (typeof storage.scan !== "function") return false
    let after: string | undefined
    const seen = new Set<string>()
    for (let page = 0; page < 100; page++) {
      const result = await storage.scan({
        prefix: FORK_PREFIX,
        limit: 200,
        ...(after === undefined ? {} : { after }),
      })
      for (const entry of result.entries) {
        if (typeof entry.value !== "string") continue
        const child = entry.key.slice(FORK_PREFIX.length)
        if (child === sessionID) continue
        if ((await ancestors(child)).includes(sessionID)) return true
      }
      const next = typeof result.next === "string" && result.next ? result.next : undefined
      if (!next || next === after || seen.has(next) || result.entries.length === 0) break
      seen.add(next)
      after = next
    }
    return false
  }
  const removeSession = async (sessionID: string) => {
    if (typeof storage.scan !== "function") return
    let after: string | undefined
    const seen = new Set<string>()
    for (let page = 0; page < 100; page++) {
      const result = await storage.scan({
        prefix: PREFIX,
        limit: 200,
        ...(after === undefined ? {} : { after }),
      })
      for (const entry of result.entries) {
        const value = entry.value
        if (!value || typeof value !== "object" || Array.isArray(value)) continue
        if ((value as Partial<Asset>).sessionID !== sessionID) continue
        await storage.remove(entry.key)
      }
      const next = typeof result.next === "string" && result.next ? result.next : undefined
      if (!next || next === after || seen.has(next) || result.entries.length === 0) break
      seen.add(next)
      after = next
    }
  }
  return {
    async remove(assetID: string) {
      await storage.remove(`${PREFIX}${assetID}`)
    },
    async register(sessionID: string, absFilePath: string) {
      if (!path.isAbsolute(absFilePath)) throw new Error("Image path must be an absolute server-side file path")
      const resolved = await realpath(absFilePath)
      const mime = await inspectImage(resolved)
      const assetID = randomUUID()
      const name = path.basename(resolved)
      // Durable references only: never store image bytes in session or plugin metadata.
      await storage.set(`${PREFIX}${assetID}`, { sessionID, path: resolved, mime, name })
      return { assetID, name }
    },
    async read(
      sessionID: string,
      assetID: string,
      signal?: AbortSignal,
      allowOwner?: (ownerSessionID: string) => Promise<boolean>,
    ): Promise<PreviewImage> {
      const asset = await storage.get(`${PREFIX}${assetID}`) as Asset | undefined
      if (!asset) throw new Error("Image preview is unavailable for this session")
      if (asset.sessionID !== sessionID && !(allowOwner && await allowOwner(asset.sessionID))) {
        throw new Error("Image preview is unavailable for this session")
      }
      const mime = await inspectImage(asset.path)
      if (mime !== asset.mime) throw new Error("The image file type has changed")
      const data = await readFile(asset.path, { signal })
      if (data.length > MAX_PREVIEW_BYTES) throw new Error("Image exceeds the 20 MiB preview limit")
      return { mime, data: data.toString("base64"), name: asset.name }
    },
    async fork(childSessionID: string, parentSessionID: string) {
      await storage.set(`${FORK_PREFIX}${childSessionID}`, parentSessionID)
    },
    async unfork(childSessionID: string) {
      await storage.remove(`${FORK_PREFIX}${childSessionID}`)
    },
    async isAncestor(descendant: string, ancestor: string): Promise<boolean> {
      return (await ancestors(descendant)).includes(ancestor)
    },
    /**
     * Removes a deleted session's assets once no live fork descendant still references them.
     * A parent deleted before its child keeps its assets; deleting the child later collects them.
     */
    async removeSessionTree(sessionID: string, exists: (sessionID: string) => Promise<boolean>) {
      const chain = await ancestors(sessionID)
      // Keep the fork edge while descendants exist: a grandchild still needs the deleted
      // middle session to trace its way back to the root that owns the assets.
      if (!(await hasDescendant(sessionID))) {
        await storage.remove(`${FORK_PREFIX}${sessionID}`)
        await removeSession(sessionID)
      }
      for (const ancestor of chain) {
        if (await exists(ancestor)) continue
        if (await hasDescendant(ancestor)) continue
        await removeSession(ancestor)
        await storage.remove(`${FORK_PREFIX}${ancestor}`)
      }
    },
  }
}

async function inspectImage(file: string) {
  const handle = await open(file, "r")
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new Error("Image preview requires a regular file")
    if (info.size > MAX_PREVIEW_BYTES) throw new Error("Image exceeds the 20 MiB preview limit")
    const bytes = Buffer.alloc(16)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    const header = bytes.subarray(0, bytesRead)
    if (header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png"
    if (header.length >= 3 && header[0] === 255 && header[1] === 216 && header[2] === 255) return "image/jpeg"
    if (["GIF87a", "GIF89a"].includes(header.subarray(0, 6).toString("ascii"))) return "image/gif"
    if (header.subarray(0, 4).toString("ascii") === "RIFF" && header.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp"
    throw new Error("Only PNG, JPEG, GIF and WebP images can be previewed")
  } finally {
    await handle.close()
  }
}
