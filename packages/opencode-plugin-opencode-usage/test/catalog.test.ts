import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { gzipSync } from "node:zlib"
import { Database } from "bun:sqlite"
import { loadLocalCatalog, modelKey } from "../src/catalog.js"

function encodeBase(snapshots: unknown) {
  return gzipSync(JSON.stringify(snapshots)).toString("base64")
}

async function tempDb() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opencode-catalog-"))
  const dbPath = path.join(dir, "opencode.db")
  const db = new Database(dbPath, { create: true })
  db.run("CREATE TABLE kv (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, time_updated INTEGER NOT NULL)")
  return {
    dir,
    dbPath,
    db,
    put(key: string, value: unknown) {
      db.run("INSERT OR REPLACE INTO kv VALUES (?, ?, ?)", [key, JSON.stringify(value), Date.now()])
    },
    close() {
      db.close()
    },
  }
}

const tiers = [
  { input: 2, output: 8, cache: { read: 0.2, write: 0.5 } },
]
const models = (cost: unknown) => [
  {
    info: { id: "google", name: "Google" },
    models: [
      {
        id: "gemini-helium",
        type: "chat",
        name: "Gemini Helium",
        family: "gemini",
        limit: { context: 1_000_000, output: 64_000 },
        cost,
      },
    ],
    speeds: [
      {
        id: "gemini-helium-fast",
        type: "chat",
        name: "Gemini Helium Fast",
        family: "gemini",
        modelID: "gemini-helium",
        limit: { context: 1_000_000, output: 64_000 },
        cost: [{ input: 3.6, output: 14.4, cache: { read: 0.36, write: 0.9 } }],
      },
    ],
  },
]

test("reads only whitelisted official models.dev KV cache keys, applies dateCosts and speeds aliases", async () => {
  const cache = await tempDb()
  try {
    const base = encodeBase(models(tiers))
    cache.put("models-dev:v10:catalog", {
      updatedAt: 100,
      version: "2.6.7",
      digest: "d",
      base,
      dateCosts: [
        {
          providerID: "google",
          modelID: "gemini-helium",
          cases: [{ date: { gte: "2000-01-01" }, cost: [{ input: 4, output: 12, cache: { read: 0.4, write: 1 } }] }],
        },
      ],
    })
    // A decoy newer key outside the exact whitelist is never enumerated.
    cache.put("models-dev:v10:catalog:other", {
      updatedAt: 999,
      version: "2.6.7",
      base,
      dateCosts: [],
    })
    // A private plugin key with catalog-like content is never read.
    cache.put("plugin:deadbeef:catalog", { updatedAt: 999, version: "2.6.7", base, dateCosts: [] })
    const loaded = await loadLocalCatalog({ dbPath: cache.dbPath, env: {}, appVersion: "2.6.7" })
    expect(loaded?.source).toBe("cache")
    expect(loaded?.prices.get(modelKey("google", "gemini-helium"))).toEqual([
      { input: 4, output: 12, cacheRead: 0.4, cacheWrite: 1 },
    ])
    expect(loaded?.prices.get(modelKey("google", "gemini-helium-fast"))?.[0]).toMatchObject({
      input: 3.6,
      output: 14.4,
      cacheRead: 0.36,
      cacheWrite: 0.9,
    })
    expect(loaded?.models.get(modelKey("google", "gemini-helium"))).toMatchObject({
      name: "Gemini Helium",
      family: "gemini",
      context: 1_000_000,
    })
    // Official version-pinned caches with another app version are ignored.
    expect(await loadLocalCatalog({ dbPath: cache.dbPath, env: {}, appVersion: "9.9.9" })).toBeUndefined()
    // Custom URL source uses the official Hash.fast (sha1) cache key, still queried exactly.
    const source = "https://mirror.example"
    const customKey = "models-dev:v10:catalog:" + createHash("sha1").update(source).digest("hex")
    cache.put(customKey, { updatedAt: 500, version: "2.6.7", digest: "m", base, dateCosts: [] })
    const custom = await loadLocalCatalog({
      dbPath: cache.dbPath,
      env: { OPENCODE_MODELS_URL: source },
      appVersion: "2.6.7",
    })
    expect(custom?.prices.get(modelKey("google", "gemini-helium"))?.[0]).toMatchObject({ input: 2, output: 8 })
  } finally {
    cache.close()
    await rm(cache.dir, { recursive: true, force: true })
  }
})

test("parses raw v2 file units, cache TTL first value, context tiers, modes, and falls back from corrupt file", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opencode-models-file-"))
  const file = path.join(dir, "models.json")
  const cache = await tempDb()
  try {
    const rawV2 = {
      google: {
        id: "google",
        name: "Google",
        env: ["GEMINI_API_KEY"],
        models: {
          "gemini-helium": {
            id: "gemini-helium",
            type: "chat",
            name: "Gemini Helium",
            family: "gemini",
            release_date: "2026-01-01",
            modalities: { input: ["text"], output: ["text"] },
            capabilities: { tools: { supported: true }, reasoning: { supported: false }, service_tier: ["priority"] },
            limit: { context: 1_000_000, output: 64_000 },
            cost: {
              text: {
                input: {
                  price: 1.5,
                  cache: { read: 0.15, write: { "5m": 1.875, "1h": 3 } },
                  overrides: [{ when: { context: { gt: 200_000 } }, price: 3, cache: { read: 0.3, write: 3.75 } }],
                },
                output: { price: 7.5, overrides: [{ when: { context: { gt: 200_000 } }, price: 15 }] },
              },
              multipliers: [{ when: { service_tier: { equals: "priority" } }, factor: 2 }],
            },
            api: {},
          },
          "gemini-voice": {
            id: "gemini-voice",
            type: "chat",
            name: "Gemini Voice",
            family: "gemini",
            release_date: "2026-01-01",
            modalities: { input: ["text"], output: ["text"] },
            capabilities: { tools: { supported: true }, reasoning: { supported: false } },
            limit: { context: 1000, output: 100 },
            // Non-token units are never misread as per-million-token prices.
            cost: { text: { input: { unit: "character", price: 0.01 }, output: { unit: "character", price: 0.02 } } },
            api: {},
          },
        },
      },
    }
    await writeFile(file, JSON.stringify(rawV2))
    const loaded = await loadLocalCatalog({ dbPath: cache.dbPath, env: { OPENCODE_MODELS_PATH: file } })
    expect(loaded?.source).toBe("file")
    const prices = loaded?.prices.get(modelKey("google", "gemini-helium"))!
    expect(prices[0]).toEqual({ input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 1.875 })
    expect(prices.find((tier) => tier.tierSize === 200_000)).toEqual({
      input: 3,
      output: 15,
      cacheRead: 0.3,
      cacheWrite: 3.75,
      tierSize: 200_000,
    })
    expect(loaded?.prices.get(modelKey("google", "gemini-helium-fast"))?.[0]).toMatchObject({ input: 3, output: 15 })
    expect(loaded?.prices.get(modelKey("google", "gemini-helium-priority"))).toBeUndefined()
    expect(loaded?.prices.has(modelKey("google", "gemini-voice"))).toBe(false)

    // Corrupt file falls back to the official cache instead of breaking pricing.
    const base = encodeBase(models(tiers))
    cache.put("models-dev:v10:catalog", { updatedAt: 1, version: "2.6.7", base, dateCosts: [] })
    await writeFile(file, "{broken")
    const fallback = await loadLocalCatalog({ dbPath: cache.dbPath, env: { OPENCODE_MODELS_PATH: file }, appVersion: "2.6.7" })
    expect(fallback?.source).toBe("cache")
    expect(fallback?.prices.get(modelKey("google", "gemini-helium"))?.[0]).toMatchObject({ input: 2, output: 8 })
  } finally {
    cache.close()
    await rm(dir, { recursive: true, force: true })
    await rm(cache.dir, { recursive: true, force: true })
  }
})

test("parses raw v1 catalog tiers and provider npm conversion", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opencode-models-v1-"))
  const file = path.join(dir, "models.json")
  try {
    await writeFile(
      file,
      JSON.stringify({
        anthropic: {
          id: "anthropic",
          name: "Anthropic",
          npm: "@ai-sdk/anthropic",
          env: ["ANTHROPIC_API_KEY"],
          models: {
            "claude-sonnet-5": {
              id: "claude-sonnet-5",
              name: "Claude Sonnet 5",
              family: "claude-sonnet",
              release_date: "2026-01-01",
              cost: {
                input: 3,
                output: 15,
                cache_read: 0.3,
                cache_write: 3.75,
                tiers: [{ tier: { size: 200_000 }, input: 6, output: 22.5, cache_read: 0.6, cache_write: 7.5 }],
              },
              limit: { context: 1_000_000, output: 64_000 },
            },
          },
        },
      }),
    )
    const loaded = await loadLocalCatalog({ dbPath: "/nonexistent/db", env: { OPENCODE_MODELS_PATH: file } })
    const prices = loaded?.prices.get(modelKey("anthropic", "claude-sonnet-5"))!
    expect(prices[0]).toEqual({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 })
    expect(prices.find((tier) => tier.tierSize === 200_000)).toMatchObject({ input: 6, output: 22.5 })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("corrupt or oversized official cache payloads fail closed without throwing", async () => {
  const cache = await tempDb()
  try {
    cache.put("models-dev:v10:catalog", { updatedAt: 10, version: "2.6.7", base: "not-valid-gzip", dateCosts: [] })
    expect(await loadLocalCatalog({ dbPath: cache.dbPath, env: {}, appVersion: "2.6.7" })).toBeUndefined()
    cache.put("models-dev:v10:catalog", { updatedAt: 20, version: "2.6.7", base: "A".repeat(25 * 1024 * 1024), dateCosts: [] })
    expect(await loadLocalCatalog({ dbPath: cache.dbPath, env: {}, appVersion: "2.6.7" })).toBeUndefined()
  } finally {
    cache.close()
    await rm(cache.dir, { recursive: true, force: true })
  }
})
