import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdir, rm, symlink, truncate, writeFile } from "node:fs/promises"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { MAX_PREVIEW_BYTES } from "../src/preview-assets.js"
import { api, createSession, headers, previewEndpoint, readImagePreview, showImage, showImages, waitFor } from "./e2e-utils.js"
import { rasterFixtures } from "./fixtures.js"

setDefaultTimeout(180_000)

const start = () => createOpenCodeE2E({ plugin: "show-img", pluginPackage: path.resolve(import.meta.dir, "../dist") })

// The first three scenarios use unique generated messages and tool-call IDs, so one server and
// mock provider can serve them with separate sessions. The restart scenario needs its own server.
let shared: Awaited<ReturnType<typeof start>>

beforeAll(async () => {
  shared = await start()
})

afterAll(async () => {
  await shared?.close()
})

function sharedLease() {
  return { ...shared, close: async () => {} }
}

function assetExists(e2e: Awaited<ReturnType<typeof start>>, assetID: string): boolean {
  const db = new Database(path.join(e2e.root, "opencode.db"), { readonly: true })
  try {
    return db.query("SELECT key FROM kv WHERE key LIKE ?").get(`%show-img/${assetID}`) != null
  } finally {
    db.close()
  }
}

async function deleteSession(e2e: Awaited<ReturnType<typeof start>>, sessionID: string) {
  const response = await fetch(`${e2e.baseURL}/api/session/${sessionID}`, { method: "DELETE", headers: headers() })
  if (!response.ok) throw new Error(`session delete failed: ${response.status} ${await response.text()}`)
}

test("real tool rejects invalid files, exposes no preview IDs, and recovers on the next valid call", async () => {
  const e2e = sharedLease()
  try {
    const sessionID = await createSession(e2e)
    const text = path.join(e2e.root, "not-image.png")
    const large = path.join(e2e.root, "large.png")
    const directory = path.join(e2e.root, "directory.png")
    await writeFile(text, "PRIVATE_NON_IMAGE_CONTENT")
    await writeFile(large, rasterFixtures[0].bytes)
    await truncate(large, MAX_PREVIEW_BYTES + 1)
    await mkdir(directory)
    for (const [file, error] of [
      ["relative.png", "absolute"], [path.join(e2e.root, "missing.png"), "ENOENT"],
      [text, "Only PNG"], [directory, "regular file"], [large, "20 MiB"],
    ]) {
      const part = await showImage(e2e, sessionID, file)
      expect(part.state.status).toBe("error")
      expect(JSON.stringify(part.state)).toContain(error)
      expect(part.state.metadata?.imagePreview).toBeUndefined()
      expect(JSON.stringify(part.state)).not.toContain("PRIVATE_NON_IMAGE_CONTENT")
    }
    const valid = path.join(e2e.root, "recovered.png")
    await writeFile(valid, rasterFixtures[0].bytes)
    expect((await showImage(e2e, sessionID, valid)).state.status).toBe("completed")
    expect(JSON.stringify(e2e.proxy.mock.getRequests().map((request) => request.body))).not.toContain("PRIVATE_NON_IMAGE_CONTENT")
  } finally { await e2e.close() }
})

test("one real tool call prepares multiple ordered previews", async () => {
  const e2e = sharedLease()
  try {
    const sessionID = await createSession(e2e)
    const files = rasterFixtures.slice(0, 2).map((fixture) => path.join(e2e.root, `multi-${fixture.kind}.png`))
    await Promise.all(files.map((file, index) => writeFile(file, rasterFixtures[index]!.bytes)))
    const part = await showImages(e2e, sessionID, files)
    expect(part.state.status).toBe("completed")
    const references = part.state.metadata.imagePreviews as Array<{ assetID: string; name: string }>
    expect(references).toHaveLength(2)
    expect(part.state.metadata.imagePreview).toEqual(references[0])
    for (const [index, reference] of references.entries()) {
      const result = await readImagePreview(e2e, sessionID, reference.assetID)
      expect(Buffer.from(result.output.data, "base64")).toEqual(rasterFixtures[index]!.bytes)
      expect(result.output.name).toBe(path.basename(files[index]!))
    }
    const bodies = JSON.stringify(e2e.proxy.mock.getRequests().map((request) => request.body))
    for (const fixture of rasterFixtures) expect(bodies).not.toContain(fixture.bytes.toString("base64"))
  } finally { await e2e.close() }
})

test("forked previews stay readable and deleted sessions collect unreferenced assets", async () => {
  const e2e = sharedLease()
  const parent = await createSession(e2e)
  const file = path.join(e2e.root, "fork-preview.png")
  await writeFile(file, rasterFixtures[0].bytes)
  const part = await showImage(e2e, parent, file)
  expect(part.state.status).toBe("completed")
  const assetID = part.state.metadata.imagePreview.assetID as string

  // Fork through the completed show_img_to_user turn so the child transcript contains the copied
  // tool metadata that references the parent's asset.
  const forked = await api<{ data: { id: string } }>(e2e, `/api/session/${parent}/fork`, {})
  const child = forked.data.id

  await waitFor(async () => {
    try {
      await readImagePreview(e2e, child, assetID)
      return true
    } catch {
      return false
    }
  }, "forked child could not read the inherited preview", 20_000)

  await deleteSession(e2e, parent)
  const inherited = await readImagePreview(e2e, child, assetID)
  expect(Buffer.from(inherited.output.data, "base64")).toEqual(rasterFixtures[0].bytes)
  expect(assetExists(e2e, assetID)).toBe(true)

  await deleteSession(e2e, child)
  await waitFor(
    async () => !assetExists(e2e, assetID),
    "deleting the last fork descendant did not collect the parent asset",
    20_000,
  )
})

test("real RPC transports all raster formats and rejects malformed input and arbitrary paths", async () => {
  const e2e = sharedLease()
  try {
    const sessionID = await createSession(e2e)
    const ids = new Set<string>()
    for (const fixture of rasterFixtures) {
      const file = path.join(e2e.root, `${fixture.kind}.bin`)
      await writeFile(file, fixture.bytes)
      const part = await showImage(e2e, sessionID, file)
      expect(part.state.status).toBe("completed")
      const { assetID } = part.state.metadata.imagePreview
      ids.add(assetID)
      const result = await readImagePreview(e2e, sessionID, assetID)
      expect(result.output.mime).toBe(fixture.mime)
      expect(Buffer.from(result.output.data, "base64")).toEqual(fixture.bytes)
      expect(JSON.stringify(part)).not.toContain(fixture.bytes.toString("base64"))
    }
    expect(ids.size).toBe(rasterFixtures.length)
    const otherSession = await createSession(e2e)
    for (const input of [null, {}, { sessionID, assetID: 42 }, { sessionID, abs_file_path: path.join(e2e.root, "png.bin") },
      { sessionID, assetID: "../../png.bin" }, { sessionID: otherSession, assetID: [...ids][0] }]) {
      const response = await fetch(`${e2e.baseURL}${previewEndpoint(e2e)}`, {
        method: "POST", headers: headers(), body: JSON.stringify({ input }), signal: AbortSignal.timeout(10_000),
      })
      expect(response.ok).toBe(false)
      expect(await response.text()).not.toContain(rasterFixtures[0].bytes.toString("base64"))
    }
  } finally { await e2e.close() }
})

test("IDs survive a real server restart and alias replacement; file changes and deletion fail safely", async () => {
  const e2e = await start()
  try {
    const sessionID = await createSession(e2e)
    const file = path.join(e2e.root, "original.png")
    const alias = path.join(e2e.root, "alias.png")
    await writeFile(file, rasterFixtures[0].bytes)
    await symlink(file, alias)
    const part = await showImage(e2e, sessionID, alias)
    expect(part.state.status).toBe("completed")
    const input = { sessionID, assetID: part.state.metadata.imagePreview.assetID }
    await rm(alias)
    await writeFile(alias, "PRIVATE_REPLACED_ALIAS")
    await e2e.restart()
    const result = await readImagePreview(e2e, sessionID, input.assetID)
    expect(Buffer.from(result.output.data, "base64")).toEqual(rasterFixtures[0].bytes)
    expect(result.output.name).toBe("original.png")
    const exported = await api<{ data: { messages: unknown[] } }>(e2e, `/api/experimental/session/${sessionID}/export`)
    expect(JSON.stringify(exported.data.messages)).toContain(input.assetID)
    for (const change of [
      () => writeFile(file, rasterFixtures[1].bytes),
      async () => { await writeFile(file, rasterFixtures[0].bytes); await truncate(file, MAX_PREVIEW_BYTES + 1) },
      () => rm(file),
    ]) {
      await change()
      const response = await fetch(`${e2e.baseURL}${previewEndpoint(e2e)}`, {
        method: "POST", headers: headers(), body: JSON.stringify({ input }),
      })
      expect(response.ok).toBe(false)
      const error = await response.text()
      expect(error).toContain("Image preview is unavailable")
      expect(error).not.toContain(file)
      expect(error).not.toContain("PRIVATE_REPLACED_ALIAS")
    }
    await writeFile(file, rasterFixtures[0].bytes)
    expect((await readImagePreview(e2e, sessionID, input.assetID)).output.data).toBe(rasterFixtures[0].bytes.toString("base64"))
  } finally { await e2e.close() }
})
