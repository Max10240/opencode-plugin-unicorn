import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { acquireHub } from "../src/hub.js"

test("a config file disabled for a directory stays disabled", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "sensitive-hub-config-"))
  const file = path.join(root, "config-secret.txt")
  await writeFile(file, "CONFIG_SECRET_123\n")
  const hub = await acquireHub(root, 1024 * 1024)
  try {
    hub.setLocation("instance-a", root, [{
      path: file,
      source: "config",
      format: "line",
      keys: ["line"],
      keyCount: 1,
      project: root,
    }])
    await hub.disable({ path: file, source: "config", project: root })
    const entry = hub.catalog().find((item) => item.path === file)
    expect(entry?.disabled).toBe(true)
  } finally {
    await hub.release()
    await rm(root, { recursive: true, force: true })
  }
})

test("two instances in the same directory keep independent location entries", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "sensitive-hub-locations-"))
  const first = path.join(root, "first.txt")
  const second = path.join(root, "second.txt")
  await writeFile(first, "FIRST_SECRET_123\n")
  await writeFile(second, "SECOND_SECRET_123\n")
  const hub = await acquireHub(root, 1024 * 1024)
  try {
    hub.setLocation("instance-a", root, [{
      path: first,
      source: "config",
      format: "line",
      keys: ["line"],
      keyCount: 1,
    }])
    hub.setLocation("instance-b", root, [{
      path: second,
      source: "config",
      format: "line",
      keys: ["line"],
      keyCount: 1,
    }])
    hub.removeLocation("instance-a")
    const paths = hub.catalog().map((entry) => entry.path)
    expect(paths).toContain(second)
    expect(paths).not.toContain(first)
  } finally {
    await hub.release()
    await rm(root, { recursive: true, force: true })
  }
})

test("a disabled higher-priority source falls back to an active lower-priority source", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "sensitive-hub-"))
  const file = path.join(root, "secret.txt")
  await writeFile(file, "HUB_SECRET_123\n")
  const hub = await acquireHub(root, 1024 * 1024)
  try {
    await hub.addManual({
      path: file,
      format: "line",
      keys: ["line"],
      createdAt: Date.now(),
    }, [{ value: "HUB_SECRET_123", key: "line" }])
    await hub.disable({ path: file, source: "config", project: root })
    const active = hub.catalog().find((entry) => entry.path === file)
    expect(active?.source).toBe("manual")
    expect(active?.disabled).toBeUndefined()

    await hub.disable({ path: file, source: "manual" })
    const disabled = hub.catalog().find((entry) => entry.path === file)
    expect(disabled?.disabled).toBe(true)
    expect(disabled?.source).toBe("manual")
  } finally {
    await hub.release()
    await rm(root, { recursive: true, force: true })
  }
})
