import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { acquireWorkspaceLock } from "../scripts/workspace-lock.mjs"

const modulePath = fileURLToPath(new URL("../scripts/workspace-lock.mjs", import.meta.url))

test("workspace lock serializes holders across processes", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "unicorn-workspace-lock-"))
  // The workflow holds the real workspace lock while it runs tests. This case exercises a
  // separate fake root, so it must not inherit the "already held" bypass.
  const previousLock = process.env.UNICORN_WORKSPACE_LOCK
  delete process.env.UNICORN_WORKSPACE_LOCK
  const childEnvironment = { ...process.env, MODULE: modulePath, ROOT: root }
  delete childEnvironment.UNICORN_WORKSPACE_LOCK
  const child = Bun.spawn([process.execPath, "-e", `
    const { acquireWorkspaceLock } = await import(process.env.MODULE)
    const release = await acquireWorkspaceLock({ root: process.env.ROOT, label: "holder" })
    console.log("held")
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    await release()
  `], {
    env: childEnvironment,
    stdout: "pipe",
    stderr: "pipe",
  })
  try {
    const reader = child.stdout.getReader()
    const decoder = new TextDecoder()
    let output = ""
    while (!output.includes("held\n")) {
      const { value, done } = await reader.read()
      if (done) break
      output += decoder.decode(value)
    }
    expect(output).toContain("held")

    const started = performance.now()
    const release = await acquireWorkspaceLock({ root, label: "waiter", timeout: 10_000 })
    try {
      expect(performance.now() - started).toBeGreaterThanOrEqual(1_000)
    } finally {
      await release()
    }
    expect(await child.exited).toBe(0)
  } finally {
    child.kill()
    if (previousLock === undefined) delete process.env.UNICORN_WORKSPACE_LOCK
    else process.env.UNICORN_WORKSPACE_LOCK = previousLock
    rmSync(root, { recursive: true, force: true })
  }
}, 15_000)
