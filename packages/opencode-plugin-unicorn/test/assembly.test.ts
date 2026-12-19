import { expect, test } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { Info, ToolContext, ToolEditor } from "@opencode/plugin/promise/tool"
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import unicorn from "../src/index.js"
import { decryptEnvelope } from "../../opencode-plugin-sensitive-encrypt/src/crypto.js"

test("Unicorn honors both its feature gate and show-img's own nested options on the server", async () => {
  for (const feature of [false, true]) {
    for (const nested of [false, true]) {
      let tools = 0
      let rpc = 0
      const context = {
        options: {
          features: { recommendedOpencodeConfig: false, sessionRecord: false, sendMessageAcrossSessions: false, imageGen: false, notepad: false, showImg: feature, sensitiveEncrypt: false, sensitiveProtection: false, delayedQueue: false, cmuxNotify: false },
          showImg: { features: { showImg: nested } },
        },
        storage: {},
        tool: { transform: async () => { tools++; return { dispose: async () => { tools-- } } } },
        rpc: { register: async () => { rpc++; return { dispose: async () => { rpc-- } } } },
      } as unknown as Context
      const cleanup = await unicorn.setup(context)
      expect(tools).toBe(Number(feature && nested))
      // Base registrations include the session-cost RPC, which is on by default.
      expect(rpc).toBe(3 + Number(feature && nested))
      if (cleanup) await cleanup()
      expect(tools).toBe(0)
      expect(rpc).toBe(0)
    }
  }
})

test("Unicorn rolls back earlier registrations when a child setup throws", async () => {
  let calls = 0
  let disposals = 0
  const context = {
    options: {
      features: {
        recommendedOpencodeConfig: false,
        sessionRecord: false,
        sendMessageAcrossSessions: false,
        imageGen: false,
        notepad: false,
        showImg: true,
        sensitiveEncrypt: false,
        sensitiveProtection: false,
        delayedQueue: false, cmuxNotify: false,
        recall: false,
        memories: false,
      },
    },
    rpc: {
      register: async () => {
        calls++
        if (calls === 3) throw new Error("child setup failed")
        return { dispose: async () => { disposals++ } }
      },
    },
    tool: {
      transform: async () => ({ dispose: async () => {} }),
      list: async () => [],
    },
  } as unknown as Context

  await expect(unicorn.setup(context)).rejects.toThrow("child setup failed")
  expect(disposals).toBe(2)
})

test("Unicorn wires OpenCode Go usage and session cost through their feature gates", async () => {
  for (const enabled of [false, true, undefined]) {
    let rpc = 0
    const context = {
      options: {
        features: {
          recommendedOpencodeConfig: false,
          sessionRecord: false,
          sendMessageAcrossSessions: false,
          imageGen: false,
          notepad: false,
          showImg: false,
          ...(enabled === undefined ? {} : { opencodeGoUsage: enabled }),
          sensitiveEncrypt: false,
          sensitiveProtection: false,
        delayedQueue: false, cmuxNotify: false,
        },
      },
      rpc: {
        register: async () => {
          rpc++
          return { dispose: async () => { rpc-- } }
        },
      },
      integration: {
        get: async () => ({ data: { connections: [] } }),
        connection: { active: async () => undefined, resolve: async () => undefined },
      },
    } as unknown as Context
    const cleanup = await unicorn.setup(context)
    // Session cost stays registered even when the usage dialog feature is off.
    expect(rpc).toBe(3)
    if (cleanup) await cleanup()
    expect(rpc).toBe(0)
  }
})

test("Unicorn wires the dead loop through its feature gate", async () => {
  for (const enabled of [false, true]) {
    let hooks = 0
    let rpc = 0
    const context = {
      options: {
        features: {
          recommendedOpencodeConfig: false,
          sessionRecord: false,
          sendMessageAcrossSessions: false,
          imageGen: false,
          notepad: false,
          showImg: false,
          opencodeGoUsage: false,
          sensitiveEncrypt: false,
          sensitiveProtection: false,
          infiniteLoop: enabled,
          delayedQueue: false, cmuxNotify: false,
        },
      },
      session: {
        hook: async () => {
          hooks++
          return { dispose: async () => { hooks-- } }
        },
      },
      rpc: {
        register: async () => {
          rpc++
          return { dispose: async () => { rpc-- } }
        },
      },
    } as unknown as Context
    const cleanup = await unicorn.setup(context)
    expect(hooks).toBe(2 + (enabled ? 2 : 0))
    expect(rpc).toBe(3 + Number(enabled))
    if (cleanup) await cleanup()
    expect(hooks).toBe(0)
    expect(rpc).toBe(0)
  }
})

test("Unicorn wires cmux notify through its independent feature gate", async () => {
  const previous = process.env.CMUX_WORKSPACE_ID
  process.env.CMUX_WORKSPACE_ID = "workspace-unicorn-test"
  try {
    for (const enabled of [false, true]) {
      let hooks = 0
      const context = {
        options: {
          features: {
            recommendedOpencodeConfig: false,
            sessionRecord: false,
            sendMessageAcrossSessions: false,
            imageGen: false,
            notepad: false,
            showImg: false,
            opencodeGoUsage: false,
            sensitiveEncrypt: false,
            sensitiveProtection: false,
            delayedQueue: false,
            infiniteLoop: false,
            cmuxNotify: enabled,
          },
        },
        location: { directory: "/repo", workspaceID: "workspace-unicorn-test" },
        session: {
          hook: async () => {
            hooks++
            return { dispose: async () => { hooks-- } }
          },
          list: async () => ({ data: [], cursor: undefined }),
        },
        event: {
          subscribe: async function* () {},
        },
        rpc: { register: async () => ({ dispose: async () => {} }) },
      } as unknown as Context
      const cleanup = await unicorn.setup(context)
      expect(hooks).toBe(2 + (enabled ? 2 : 0))
      if (cleanup) await cleanup()
      expect(hooks).toBe(0)
    }
  } finally {
    if (previous === undefined) delete process.env.CMUX_WORKSPACE_ID
    else process.env.CMUX_WORKSPACE_ID = previous
  }
})

test("Unicorn exposes sensitive encryption by default and passes through nested key settings", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "unicorn-sensitive-"))
  const secret = path.join(directory, "secret.txt")
  const publicFile = path.join(directory, "public.pem")
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  })
  await writeFile(secret, "SECRET_MARKER", { mode: 0o600 })
  await writeFile(publicFile, publicKey)
  const registered = new Map<string, Info>()
  const context = {
    options: {
      features: { recommendedOpencodeConfig: false, sessionRecord: false, sendMessageAcrossSessions: false, imageGen: false, notepad: false, showImg: false, sensitiveProtection: false, delayedQueue: false, cmuxNotify: false },
      sensitiveEncrypt: { publicKeyFileForEncrypt: publicFile, decrypt: false },
    },
    tool: {
      transform: async (callback: (editor: ToolEditor) => void) => {
        callback({ add: (tool: Info) => { registered.set(tool.name, tool) } } as ToolEditor)
        return { dispose: async () => {} }
      },
      list: async () => [...registered.values()],
    },
    rpc: { register: async () => ({ dispose: async () => {} }) },
  } as unknown as Context
  const cleanup = await unicorn.setup(context)
  try {
    const encrypt = registered.get("encrypt_sensitive")
    expect(encrypt).toBeDefined()
    const literal = `$TMPDIR/${path.relative(os.tmpdir(), secret).split(path.sep).join("/")}`
    const result = await encrypt!.execute({ file: literal }, { sessionID: "synthetic" } as unknown as ToolContext) as any
    expect(result.content).toStartWith("ocsec1:")
    expect(JSON.stringify(result)).not.toContain("SECRET_MARKER")
    expect(decryptEnvelope(result.content, privateKey).toString()).toBe("SECRET_MARKER")
  } finally {
    if (cleanup) await cleanup()
    await rm(directory, { recursive: true, force: true })
  }
})

test("features.sensitiveEncrypt false disables the tool without creating keys", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "unicorn-sensitive-disabled-"))
  const keyDirectory = path.join(directory, "keys")
  let registered: Info | undefined
  const context = {
    options: {
      features: {
        recommendedOpencodeConfig: false,
        sessionRecord: false,
        sendMessageAcrossSessions: false,
        imageGen: false,
        notepad: false,
        showImg: false,
        sensitiveEncrypt: false,
        sensitiveProtection: false,
        delayedQueue: false, cmuxNotify: false,
      },
      sensitiveEncrypt: { keyDirectory },
    },
    tool: {
      transform: async (callback: (editor: ToolEditor) => void) => {
        callback({ add: (tool: Info) => { registered = tool } } as ToolEditor)
        return { dispose: async () => {} }
      },
    },
    rpc: { register: async () => ({ dispose: async () => {} }) },
  } as unknown as Context
  const cleanup = await unicorn.setup(context)
  try {
    expect(registered).toBeUndefined()
    await expect(access(keyDirectory)).rejects.toThrow()
  } finally {
    if (cleanup) await cleanup()
    await rm(directory, { recursive: true, force: true })
  }
})

test("the assembled image tool uses nested model, URL and credentials without leaking flat or sibling options", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "unicorn-options-"))
  let requests = 0
  let registered: Info | undefined
  let disposed = false
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    requests++
    expect(new URL(request.url).pathname).toBe("/nested/images/generations")
    expect(request.headers.get("authorization")).toBe("Bearer synthetic-nested-key")
    expect((await request.json() as { model: string }).model).toBe("nested-model")
    return Response.json({ data: [{ b64_json: "UE5H" }] })
  } })
  const imageGen = Object.freeze({ model: "nested-provider/nested-model", baseURL: `${server.url.origin}/nested`, integrationID: "nested-auth" })
  const context = Object.freeze({
    options: {
      features: { recommendedOpencodeConfig: false, sessionRecord: false, sendMessageAcrossSessions: false, imageGen: true, notepad: false, showImg: false, sensitiveEncrypt: false, sensitiveProtection: false, delayedQueue: false, cmuxNotify: false }, imageGen,
      model: "flat/model", baseURL: `${server.url.origin}/flat`, integrationID: "flat-auth", promptSearch: { model: "sibling/model" },
    },
    session: { get: async () => ({ model: { providerID: "chat-provider", id: "chat-model" }, location: { directory } }) },
    model: { list: async () => ({ data: [] }) },
    provider: { get: async ({ providerID }: { providerID: string }) => {
      expect(providerID).toBe("nested-provider")
      return { data: { activation: "enabled", package: "@opencode/ai/providers/openai-compatible", integrationID: "provider-auth", settings: { baseURL: `${server.url.origin}/provider`, apiKey: "shadowed-key" } } }
    } },
    integration: { connection: {
      active: async (id: string) => { expect(id).toBe("nested-auth"); return { type: "credential", id: "synthetic" } },
      resolve: async () => ({ type: "key", key: "synthetic-nested-key" }),
    } },
    tool: {
      list: async () => [],
      transform: async (callback: (editor: ToolEditor) => void) => {
        callback({ add: (tool: Info) => { registered = tool } } as ToolEditor)
        return { dispose: async () => { disposed = true } }
      },
    },
    rpc: { register: async () => ({ dispose: async () => {} }) },
  }) as unknown as Context
  let cleanup: Awaited<ReturnType<typeof unicorn.setup>> = undefined
  try {
    cleanup = await unicorn.setup(context)
    expect(registered?.name).toBe("image_gen")
    const result = await registered!.execute({ prompt: "proof", out: "proof.png" }, { sessionID: "synthetic-session", progress: async () => {} } as unknown as ToolContext)
    expect(await readFile(path.join(directory, "proof.png"), "utf8")).toBe("PNG")
    expect(requests).toBe(1)
    expect(JSON.stringify(result)).not.toContain("synthetic-nested-key")
    expect(context.options.imageGen).toBe(imageGen)
  } finally {
    try { if (cleanup) await cleanup() }
    finally { server.stop(true); await rm(directory, { recursive: true, force: true }) }
  }
  expect(disposed).toBe(true)
})

test("Unicorn wires the delayed queue through its independent feature gate", async () => {
  for (const enabled of [false, true]) {
    let hooks = 0
    let rpc = 0
    const context = {
      options: {
        features: {
          recommendedOpencodeConfig: false,
          sessionRecord: false,
          sendMessageAcrossSessions: false,
          imageGen: false,
          notepad: false,
          showImg: false,
          opencodeGoUsage: false,
          sensitiveEncrypt: false,
          sensitiveProtection: false,
          infiniteLoop: false,
          delayedQueue: enabled, cmuxNotify: false,
        },
      },
      storage: { scan: async () => ({ entries: [] }) },
      event: { subscribe: async function* () {} },
      session: {
        hook: async () => {
          hooks++
          return { dispose: async () => { hooks-- } }
        },
      },
      rpc: {
        register: async () => {
          rpc++
          return { dispose: async () => { rpc-- } }
        },
      },
    } as unknown as Context
    const cleanup = await unicorn.setup(context)
    expect(hooks).toBe(2 + (enabled ? 2 : 0))
    expect(rpc).toBe(3 + Number(enabled))
    if (cleanup) await cleanup()
    expect(hooks).toBe(0)
    expect(rpc).toBe(0)
  }
})
