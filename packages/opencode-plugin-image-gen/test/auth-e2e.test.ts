import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { createHmac } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, prompt, waitFor } from "../../opencode-plugin-show-img/test/e2e-utils.js"

setDefaultTimeout(120_000)
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
const providerID = "research-auth-provider"
const signingKey = "synthetic-research-signing-key"
const packageRoot = path.resolve(import.meta.dir, "..")
const workers: any[] = []
const waiters: Array<(worker: any) => void> = []
let created = 0
async function acquire() {
  const worker = workers.pop()
  if (worker) return worker
  if (created < 4) {
    created++
    return await createOpenCodeE2E({ plugin: "image-gen", pluginPackage: path.join(packageRoot, "dist") })
  }
  return new Promise<any>((resolve) => waiters.push(resolve))
}
function release(worker: any) {
  const waiter = waiters.shift()
  if (waiter) waiter(worker)
  else workers.push(worker)
}
afterAll(async () => { await Promise.all(workers.map((worker) => worker.close())) })
type Captured = { url: string; headers: Record<string, string>; body: Record<string, any>; raw: string }

for (const mode of ["header-only", "header-only-edit", "header-only-rejected", "inline-key", "anonymous", "declared-env", "saved-key", "variant", "signed-hook", "organization", "implicit-default"] as const) {
  // Serial: these cases register integration IDs on a shared fixture and race under concurrency.
  test(`actual OpenCode chat versus current image_gen: ${mode}`, async () => {
    const headerOnly = mode.startsWith("header-only")
    const editing = mode === "header-only-edit"
    const captured: Captured[] = []
    let upstream = ""
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        const form = url.pathname.endsWith("/images/edits") ? await request.clone().formData() : undefined
        const raw = await request.text()
        captured.push({ url: request.url, headers: Object.fromEntries(request.headers), body: form ? Object.fromEntries(form) : JSON.parse(raw || "{}"), raw })
        const rejectedImage = mode === "header-only-rejected" && url.pathname.endsWith("/images/generations")
        if (headerOnly && (
          request.headers.get("authorization") !== "Basic synthetic-header-auth" ||
          request.headers.get("x-api-key") !== "synthetic-header-key" || rejectedImage
        )) {
          return Response.json({ error: { message: "header authentication rejected" } }, { status: 401 })
        }
        if (mode === "signed-hook") {
          const signature = createHmac("sha256", signingKey).update(`${request.method}\n${request.url}\n${raw}`).digest("hex")
          if (request.headers.get("x-research-signature") !== signature) {
            return Response.json({ error: { message: "research request signature missing" } }, { status: 401 })
          }
        }
        if (url.pathname.endsWith("/images/generations") || url.pathname.endsWith("/images/edits")) return Response.json({
          data: [{ b64_json: png, ...(headerOnly ? { mime_type: null } : {}) }],
          ...(headerOnly ? { size: null, output_format: null, quality: null, background: null, usage: null } : {}),
        })
        if (url.pathname.endsWith("/chat/completions")) return fetch(`${upstream}/chat/completions`, {
          method: "POST", headers: request.headers, body: raw, signal: AbortSignal.timeout(15_000), redirect: "error",
        })
        return new Response("Unexpected research endpoint", { status: 404 })
      },
    })
    const origin = server.url.origin
    const hasSavedKey = ["saved-key", "variant", "signed-hook", "organization"].includes(mode)
    const e2e = await acquire()
    const root = e2e.root
    const providerID = `research-auth-${mode}`
    const probeDirectory = path.join(root, `probe-${mode}`)
    await mkdir(probeDirectory, { recursive: true })
    upstream = e2e.proxy.baseURL
    const config = await e2e.config()
    const basePlugin = config.plugins.find((plugin: any) => String(plugin.package).includes("opencode-plugin-image-gen")) ?? config.plugins[0]
    config.plugins = [basePlugin, { package: probeDirectory }]
    const configure = (config: any) => {
      config.providers = {
        [providerID]: {
          package: mode === "organization" ? "@opencode/ai/providers/openai/chat" : "@opencode/ai/providers/openai-compatible",
          env: mode === "declared-env" ? ["OPENCODE_RESEARCH_PROVIDER_KEY"] : [],
          settings: {
            baseURL: `${origin}/provider/v1`,
            ...(mode === "inline-key" || mode === "implicit-default" ? { apiKey: "synthetic-inline-key" } : mode === "saved-key" ? { apiKey: "synthetic-shadowed-inline-key" } : {}),
            ...(mode === "organization" ? { organization: "research-org", project: "research-project" } : {}),
            queryParams: { tenant: "provider" },
          },
          headers: { "X-Provider": "provider", "X-Layer": "provider", ...(headerOnly ? { Authorization: "Basic synthetic-header-auth", "X-API-Key": "synthetic-header-key" } : {}) },
          body: { research_layer: "provider", research_nested: { provider: true } },
          models: {
            "test-model": {
              modelID: "research-wire-model",
              limit: { context: 200_000, input: 200_000, output: 30_000 },
              settings: { ...(mode === "variant" ? { baseURL: `${origin}/model/v1` } : {}) },
              headers: { "x-layer": "model", "X-Model": "model" },
              body: { research_layer: "model", research_nested: { model: true } },
              variants: [{ id: "premium", settings: { baseURL: `${origin}/variant/v1`, queryParams: { tenant: "variant" } }, headers: { "x-layer": "variant", "x-variant": "variant" }, body: { research_layer: "variant" } }],
            },
          },
        },
        ...(mode === "implicit-default" ? { openai: { settings: { baseURL: `${origin}/fallback/v1`, apiKey: "synthetic-fallback-key" } } } : {}),
      }
      config.agents["compaction-e2e"].model = `${providerID}/test-model`
    }
    configure(config)
    await writeFile(path.join(probeDirectory, "index.js"), `
          import { writeFile } from "node:fs/promises"
          import { createHmac } from "node:crypto"
          export default { id: "research.request-probe", async setup(context) {
            ${mode === "declared-env" ? 'process.env.OPENCODE_RESEARCH_PROVIDER_KEY="synthetic-declared-env-key"' : ""}
            const hooks = []
            hooks.push(await context.session.hook("context", async () => {
              const catalog = (await context.model.list()).data
              const provider = (await context.provider.get({providerID:${JSON.stringify(providerID)}})).data
              const connection = await context.integration.connection.active(${JSON.stringify(providerID)})
              await writeFile(${JSON.stringify(path.join(root, "probe.json"))}, JSON.stringify({
                provider, model: catalog.find(m=>m.providerID===${JSON.stringify(providerID)} && m.id==="test-model"), hasConnection:Boolean(connection),
                publicRuntimeAPIs: {modelResolve:typeof context.model.resolve,modelResolveImage:typeof context.model.resolveImage,generateImage:typeof context.generate?.image}
              }))
            }))
            ${mode === "signed-hook" ? `
              hooks.push(await context.session.hook("model.request", event => {
                event.baseURL=${JSON.stringify(`${origin}/hook/v1`)}
                event.headers["x-research-model-hook"]="model-hook"
              }, {providerID:${JSON.stringify(providerID)}}))
              hooks.push(await context.session.hook("http.request", async event => {
                const raw=await event.request.clone().text()
                event.request.headers.set("x-research-signature",createHmac("sha256",${JSON.stringify(signingKey)}).update(event.request.method+"\\n"+event.request.url+"\\n"+raw).digest("hex"))
              }, {providerID:${JSON.stringify(providerID)}}))
            ` : ""}
            return async () => { for (const hook of hooks.reverse()) await hook.dispose() }
          } }
        `)
    await writeFile(e2e.configPath, JSON.stringify(config))
    await waitFor(async () => {
      const plugins = await api<{ data: Array<{ id: string; state: { status: string } }> }>(e2e, `/api/plugin?${new URLSearchParams({ directory: e2e.workspace })}`)
      const models = await api<{ data: Array<{ providerID: string; id: string }> }>(e2e, `/api/model?${new URLSearchParams({ directory: e2e.workspace })}`)
      return plugins.data.some((item) => item.id === "research.request-probe" && item.state.status === "active") &&
        models.data.some((item) => item.providerID === providerID && item.id === "test-model")
    }, "Research provider and probe did not activate")
    await rm(path.join(e2e.workspace, "proof.png"), { force: true })
    await rm(path.join(e2e.workspace, "reference.png"), { force: true })
    try {
      if (hasSavedKey) {
        await waitFor(async () => {
          const integrations = await api<{ data: Array<{ id: string }> }>(e2e, `/api/integration?${new URLSearchParams({ directory: e2e.workspace })}`)
          return integrations.data.some((item) => item.id === providerID)
        }, "Research integration did not activate")
        // The list endpoint can observe the integration a beat before the connect route is
        // registered; retry the transient 404 under parallel E2E load.
        for (let attempt = 0; ; attempt++) {
          try {
            await api(e2e, `/api/integration/${providerID}/connect/key?${new URLSearchParams({ directory: e2e.workspace })}`, { key: "synthetic-saved-key" })
            break
          } catch (error) {
            if (attempt >= 20 || !String(error).includes("IntegrationNotFoundError")) throw error
            await Bun.sleep(50)
          }
        }
      }
      if (editing) await writeFile(path.join(e2e.workspace, "reference.png"), Buffer.from(png, "base64"))
      e2e.proxy.mock.prependFixture({
        match: { userMessage: "RESEARCH_IMAGE", sequenceIndex: 0 },
        response: { toolCalls: [{ id: "call_research_image", name: "image_gen", arguments: JSON.stringify({ prompt: "research image", out: "proof.png", ...(editing ? { images: ["reference.png"] } : {}), ...(mode === "implicit-default" ? {} : { model: `${providerID}/test-model${mode === "variant" ? "#premium" : ""}` }) }) }] },
      })
      e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_research_image" }, response: { content: "RESEARCH_DONE" } })
      const session = await api<{ data: { id: string } }>(e2e, "/api/session", {
        agent: "compaction-e2e", title: "Authentication research",
        model: { providerID, id: "test-model", ...(mode === "variant" ? { variant: "premium" } : {}) },
        location: { directory: e2e.workspace },
      })
      await prompt(e2e, session.data.id, "RESEARCH_IMAGE")
      const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(e2e, `/api/experimental/session/${session.data.id}/export`)
      const part = exported.data.messages.flatMap((message) => message.content ?? []).find((part) => part.type === "tool" && part.name === "image_gen")
      const chats = captured.filter((request) => new URL(request.url).pathname.endsWith("/chat/completions"))
      const images = captured.filter((request) => /\/images\/(generations|edits)$/.test(new URL(request.url).pathname))
      const history = JSON.stringify(exported.data.messages)
      for (const secret of ["synthetic-inline-key", "synthetic-saved-key", "synthetic-declared-env-key", "Basic synthetic-header-auth", signingKey]) expect(history).not.toContain(secret)
      expect(history).not.toContain(png)
      if (!chats.length) {
        const info = await api(e2e, `/api/session/${session.data.id}`)
        throw new Error(`Research chat did not send: ${JSON.stringify(info)}`)
      }
      if (!part) {
        const plugins = await api<{ data: Array<{ id?: string; state: { status: string; error?: string } }> }>(e2e, `/api/plugin?${new URLSearchParams({ directory: e2e.workspace })}`)
        throw new Error(`Image tool was not invoked; failed plugins: ${JSON.stringify(plugins.data.filter((plugin) => plugin.state.status === "failed").map((plugin) => ({ id: plugin.id, error: plugin.state.error })))}`)
      }
      expect(chats.length).toBeGreaterThanOrEqual(2)
      expect(exported.data.messages.some((message) => JSON.stringify(message).includes("RESEARCH_DONE"))).toBe(true)
      expect(chats[0].headers["x-provider"]).toBe("provider")
      expect(chats[0].headers["x-model"]).toBe("model")
      expect(chats[0].headers["x-layer"]).toBe(mode === "variant" ? "variant" : "model")
      expect(chats[0].body.model).toBe("research-wire-model")
      expect(chats[0].body.research_nested).toEqual({ provider: true, model: true })
      // queryParams is interpreted by the provider factory, not a universal catalog-to-HTTP rule.
      expect(new URL(chats[0].url).searchParams.get("tenant")).toBe(mode === "organization" ? "provider" : null)
      expect(chats[0].headers["x-opencode-session-id"]).toBe(session.data.id)
      const probe = JSON.parse(await readFile(path.join(e2e.root, "probe.json"), "utf8"))
      expect(probe.hasConnection).toBe(hasSavedKey || mode === "declared-env")
      expect(probe.publicRuntimeAPIs).toEqual({ modelResolve: "undefined", modelResolveImage: "undefined", generateImage: "undefined" })
      expect(probe.model.headers["x-layer"]).toBe("model")
      expect(probe.model.body.research_nested).toEqual({ provider: true, model: true })
      if (mode === "implicit-default") {
        expect(part?.state.status).toBe("completed")
        expect(part.state.metadata.providerID).toBe("openai")
        expect(images).toHaveLength(1)
        expect(new URL(images[0].url).pathname).toBe("/fallback/v1/images/generations")
        expect(images[0].body.model).toBe("gpt-image-2.5-sunburst")
        expect(chats[0].headers.authorization).toBe("Bearer synthetic-inline-key")
        expect(images[0].headers.authorization).toBe("Bearer e2e-image-key")
      } else if (!hasSavedKey && mode !== "declared-env") {
        expect(part?.state.status).toBe(mode === "header-only-rejected" ? "error" : "completed")
        expect(images).toHaveLength(1)
        expect(images[0].headers.authorization).toBe(chats[0].headers.authorization)
        expect(new URL(images[0].url).searchParams.get("tenant")).toBe(new URL(chats[0].url).searchParams.get("tenant"))
        if (mode === "inline-key") expect(images[0].headers.authorization).toBe("Bearer synthetic-inline-key")
        if (headerOnly) {
          expect(chats[0].headers.authorization).toBe("Basic synthetic-header-auth")
          expect(chats[0].headers["x-api-key"]).toBe("synthetic-header-key")
          expect(images[0].headers["x-api-key"]).toBe("synthetic-header-key")
          if (mode === "header-only-rejected") {
            expect(JSON.stringify(part.state)).toContain("header authentication rejected")
            await expect(readFile(path.join(e2e.workspace, "proof.png"))).rejects.toThrow()
          } else {
            expect(part.state.metadata.endpoint).toBe(editing ? "/images/edits" : "/images/generations")
            expect(await readFile(path.join(e2e.workspace, "proof.png"))).toEqual(Buffer.from(png, "base64"))
          }
          if (editing) {
            expect(images[0].headers["content-type"]).toStartWith("multipart/form-data;")
            expect(images[0].body.model).toBe("research-wire-model")
            expect(images[0].body["image[]"]).toBeInstanceOf(File)
            expect(Buffer.from(await images[0].body["image[]"].arrayBuffer())).toEqual(Buffer.from(png, "base64"))
          }
        }
        if (mode === "anonymous") expect(chats[0].headers.authorization).toBeUndefined()
      } else {
        expect(images).toHaveLength(1)
        const token = mode === "declared-env" ? "synthetic-declared-env-key" : "synthetic-saved-key"
        expect(chats[0].headers.authorization).toBe(`Bearer ${token}`)
        expect(images[0].headers.authorization).toBe(`Bearer ${token}`)
        expect(part?.state.status).toBe(mode === "signed-hook" ? "error" : "completed")
        expect(images[0].body.research_nested).toEqual({ provider: true, model: true })
        expect(new URL(images[0].url).searchParams.get("tenant")).toBe(new URL(chats[0].url).searchParams.get("tenant"))
        expect(images[0].headers["x-opencode-session-id"]).toBe(session.data.id)
        if (mode === "variant") {
          expect(new URL(chats[0].url).pathname).toBe("/variant/v1/chat/completions")
          expect(new URL(images[0].url).pathname).toBe("/variant/v1/images/generations")
          expect(chats[0].body.research_layer).toBe("variant")
          expect(images[0].body.research_layer).toBe("variant")
          expect(images[0].headers["x-variant"]).toBe("variant")
          expect(part.state.metadata.variant).toBe("premium")
        }
        if (mode === "organization") {
          expect(chats[0].headers["openai-organization"]).toBe("research-org")
          expect(chats[0].headers["openai-project"]).toBe("research-project")
          expect(images[0].headers["openai-organization"]).toBe("research-org")
          expect(images[0].headers["openai-project"]).toBe("research-project")
        }
        if (mode === "signed-hook") {
          expect(new URL(chats[0].url).pathname).toBe("/hook/v1/chat/completions")
          expect(new URL(images[0].url).pathname).toBe("/provider/v1/images/generations")
          expect(images[0].headers["x-research-model-hook"]).toBeUndefined()
          expect(images[0].headers["x-research-signature"]).toBeUndefined()
          expect(JSON.stringify(part.state)).toContain("research request signature missing")
        }
      }
    } finally { try { release(e2e) } finally { server.stop(true) } }
  })
}
