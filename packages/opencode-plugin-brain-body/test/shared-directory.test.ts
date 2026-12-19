import { expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  ensureGitExcluded,
  ensureSharedDirectory,
  resolveReadableSharedFile,
  sharedDirectoryPath,
} from "../src/shared-directory.js"

test("shared directory is hidden per share key and Git is ignored through .git/info/exclude", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "brain-body-shared-"))
  try {
    const project = path.join(root, "project")
    await mkdir(project)
    await writeFile(path.join(project, ".gitignore"), "keep-me\n")
    const git = Bun.spawnSync(["git", "init", "-q"], { cwd: project })
    expect(git.exitCode).toBe(0)

    const first = await ensureSharedDirectory(project, "opaque-key-1")
    const second = await ensureSharedDirectory(project, "opaque-key-2")
    expect(first).toBe(path.join(project, ".opencode-plugin-brain", "opaque-key-1"))
    expect(second).not.toBe(first)
    expect(await realpath(first)).toContain(".opencode-plugin-brain")

    await ensureGitExcluded(project)
    const exclude = await readFile(path.join(project, ".git/info/exclude"), "utf8")
    expect(exclude.split("\n").filter((line) => line === ".opencode-plugin-brain/")).toHaveLength(1)
    expect(await readFile(path.join(project, ".gitignore"), "utf8")).toBe("keep-me\n")

    // Non-Git directories still work without touching any exclude file.
    const plain = path.join(root, "plain")
    await mkdir(plain)
    await expect(ensureSharedDirectory(plain, "opaque-key-3")).resolves.toContain(".opencode-plugin-brain")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("shared path resolution allows relative and absolute inside paths and blocks escapes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "brain-body-paths-"))
  try {
    const shared = path.join(root, "shared")
    await mkdir(path.join(shared, "nested"), { recursive: true })
    const note = path.join(shared, "note.txt")
    const nested = path.join(shared, "nested", "deep.txt")
    const outside = path.join(root, "outside.txt")
    await writeFile(note, "NOTE")
    await writeFile(nested, "DEEP")
    await writeFile(outside, "OUTSIDE")

    expect(await resolveReadableSharedFile(shared, "note.txt")).toEqual({ ok: true, path: note })
    expect(await resolveReadableSharedFile(shared, "nested/deep.txt")).toEqual({ ok: true, path: nested })
    expect(await resolveReadableSharedFile(shared, note)).toEqual({ ok: true, path: note })
    expect(await resolveReadableSharedFile(shared, "../outside.txt")).toEqual({ ok: false, error: "access" })
    expect(await resolveReadableSharedFile(shared, outside)).toEqual({ ok: false, error: "access" })
    expect(await resolveReadableSharedFile(shared, "missing.txt")).toEqual({ ok: false, error: "missing" })
    expect(await resolveReadableSharedFile(shared, "nested")).toEqual({ ok: false, error: "not-file" })

    const link = path.join(shared, "escape.txt")
    await symlink(outside, link)
    expect(await resolveReadableSharedFile(shared, "escape.txt")).toEqual({ ok: false, error: "access" })
    const dirLink = path.join(shared, "escape-dir")
    await symlink(root, dirLink)
    expect(await resolveReadableSharedFile(shared, "escape-dir/outside.txt")).toEqual({ ok: false, error: "access" })

    expect(sharedDirectoryPath("/project", "abc")).toBe("/project/.opencode-plugin-brain/abc")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
