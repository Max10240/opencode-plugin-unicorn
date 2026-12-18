import { expect, setDefaultTimeout, test } from "bun:test"
import { createHmac } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { e2eEnvironment } from "../../opencode-plugin-unicorn/test/e2e-environment.js"
import { prepareImageModel } from "../src/deployment.js"

// The isolated child imports built modules and may start slowly while typecheck/render run in parallel.
setDefaultTimeout(60_000)

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
const signingKey = "synthetic-research-signing-key"
const packageRoot = path.resolve(import.meta.dir, "..")
type Captured = { url: string; headers: Record<string, string>; body: Record<string, any>; raw: string }

test("configured auth is not overwritten by an undefined credential or ambient OpenAI key", async () => {
  const requests: Array<{ authorization: string | null; organization: string | null }> = []
  let home: string | undefined
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    requests.push({ authorization: request.headers.get("authorization"), organization: request.headers.get("openai-organization") })
    return Response.json({ data: [{ b64_json: png, url: `data:image/png;base64,${png}` }] })
  } })
  try {
    home = await mkdtemp(path.join(os.tmpdir(), "image-gen-auth-env-"))
    const module = pathToFileURL(path.join(packageRoot, "dist/src/index.js")).href
    const script = `
      import {generateImage} from ${JSON.stringify(module)};
      await generateImage({providerID:"research",packageName:"@opencode/ai/providers/openai-compatible",model:"image-model",prompt:"proof",
        activation:"enabled",baseURL:${JSON.stringify(`${server.url.origin}/v1`)},headers:{Authorization:"Basic synthetic-header-auth"},settings:{apiKey:"synthetic-inline-key",organization:"research-org"}});
      await generateImage({providerID:"research",packageName:"@opencode/ai/providers/openai-compatible",model:"image-model",prompt:"proof",
        activation:"enabled",baseURL:${JSON.stringify(`${server.url.origin}/v1`)},headers:{Authorization:"Basic synthetic-header-auth"}});
      for (const entry of ["meta","meta/chat","zai","zai/chat"]) {
        await generateImage({providerID:entry.split("/")[0],packageName:"@opencode/ai/providers/"+entry,model:"image-model",prompt:"proof",
          activation:"enabled",baseURL:${JSON.stringify(`${server.url.origin}/v1`)}});
      }
    `
    const child = Bun.spawn([process.execPath, "-e", script], {
      env: {
        ...e2eEnvironment({ root: home, configDirectory: path.join(home, "config"), password: "synthetic-password" }),
        OPENAI_API_KEY: "synthetic-ambient-openai-key", META_API_KEY: "synthetic-meta-key", ZAI_API_KEY: "synthetic-zai-key",
      }, stdout: "pipe", stderr: "pipe",
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const stderr = new Response(child.stderr).text()
      const stdout = new Response(child.stdout).text()
      const timeout = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Research adapter process timed out")), 30_000) })
      const code = await Promise.race([child.exited, timeout])
      expect(code).toBe(0)
      expect(await stderr).toBe("")
      await stdout
      expect(requests).toEqual([
        { authorization: "Bearer synthetic-inline-key", organization: null }, { authorization: "Basic synthetic-header-auth", organization: null },
        ...["meta", "meta", "zai", "zai"].map((name) => ({ authorization: `Bearer synthetic-${name}-key`, organization: null })),
      ])
    } finally {
      clearTimeout(timer)
      if (child.exitCode === null) child.kill(9)
      await child.exited
    }
  } finally { server.stop(true); if (home) await rm(home, { recursive: true, force: true }) }
})

test("SDK feasibility: reuse a provider model's prepared HTTP/auth context for an image route", async () => {
  const { OpenAI } = await import(Bun.resolveSync("@opencode/ai/providers", packageRoot))
  const { make } = await import(Bun.resolveSync("@opencode/ai", packageRoot))
  const requests: Captured[] = []
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const raw = await request.text()
    requests.push({ url: request.url, headers: Object.fromEntries(request.headers), raw, body: JSON.parse(raw) })
    return Response.json({ data: [{ b64_json: png }] })
  } })
  const client = make()
  try {
    const prepared = OpenAI.model("chat-model", {
      apiKey: "synthetic-inline-key", baseURL: `${server.url.origin}/v1`,
      organization: "research-org", project: "research-project", headers: { "X-Custom": "custom" },
      queryParams: { tenant: "factory" }, body: { application: "research" },
    })
    const route = prepared.route
    const image = OpenAI.configure({
      auth: route.auth, baseURL: route.endpoint.baseURL,
      headers: route.options?.headers,
      http: { ...route.options?.http, query: route.endpoint.query },
    }).image("image-model")
    await client.image.generate({ model: image, prompt: "proof", n: 1, providerOptions: { outputFormat: "png" } })
    expect(requests).toHaveLength(1)
    expect(requests[0].headers.authorization).toBe("Bearer synthetic-inline-key")
    expect(requests[0].headers["openai-organization"]).toBe("research-org")
    expect(requests[0].headers["openai-project"]).toBe("research-project")
    expect(requests[0].headers["x-custom"]).toBe("custom")
    expect(new URL(requests[0].url).searchParams.get("tenant")).toBe("factory")
    expect(requests[0].body).toMatchObject({ model: "image-model", prompt: "proof", application: "research" })
    expect(requests[0].body.messages).toBeUndefined()
  } finally { try { await client.dispose() } finally { server.stop(true) } }
})

test("SDK feasibility: transferring Auth.Definition signs the image's new URL and body instead of replaying chat headers", async () => {
  const { OpenAI } = await import(Bun.resolveSync("@opencode/ai/providers", packageRoot))
  const { Auth } = await import(Bun.resolveSync("@opencode/ai/route", packageRoot))
  const { make } = await import(Bun.resolveSync("@opencode/ai", packageRoot))
  const { Effect } = await import(Bun.resolveSync("effect", packageRoot))
  let valid = false
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const raw = await request.text()
    const expected = createHmac("sha256", signingKey).update(`${request.method}\n${request.url}\n${raw}`).digest("hex")
    valid = request.headers.get("x-research-signature") === expected
    return valid ? Response.json({ data: [{ b64_json: png }] }) : new Response("Bad signature", { status: 401 })
  } })
  const client = make()
  try {
    const dynamicAuth = Auth.custom((input: { method: string; url: string; body: string; headers: Record<string, string> }) => Effect.succeed({
      ...input.headers,
      "x-research-signature": createHmac("sha256", signingKey).update(`${input.method}\n${input.url}\n${input.body}`).digest("hex"),
    }))
    const prepared = OpenAI.configure({ auth: dynamicAuth, baseURL: `${server.url.origin}/v1` }).chat("chat-model")
    const image = OpenAI.configure({ auth: prepared.route.auth, baseURL: prepared.route.endpoint.baseURL }).image("image-model")
    await client.image.generate({ model: image, prompt: "a different image body", n: 1 })
    expect(valid).toBe(true)
  } finally { try { await client.dispose() } finally { server.stop(true) } }
})

test("the production deployment path preserves a native provider factory's dynamic image signature", async () => {
  const { make } = await import(Bun.resolveSync("@opencode/ai", packageRoot))
  const directory = await mkdtemp(path.join(os.tmpdir(), "image-gen-native-auth-"))
  let valid = false
  let query: Record<string, string> | undefined
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const raw = await request.text()
    query = Object.fromEntries(new URL(request.url).searchParams)
    valid = request.headers.get("x-signature") === createHmac("sha256", signingKey).update(`${request.method}\n${request.url}\n${raw}`).digest("hex")
    return valid ? Response.json({ data: [{ b64_json: png }] }) : new Response("Invalid signature", { status: 401 })
  } })
  const client = make()
  try {
    const native = path.join(directory, "provider.mjs")
    await writeFile(native, `
      import {OpenAI} from ${JSON.stringify(pathToFileURL(Bun.resolveSync("@opencode/ai/providers", packageRoot)).href)};
      import {Auth} from ${JSON.stringify(pathToFileURL(Bun.resolveSync("@opencode/ai/route", packageRoot)).href)};
      import {Effect} from ${JSON.stringify(pathToFileURL(Bun.resolveSync("effect", packageRoot)).href)};
      import {createHmac} from "node:crypto";
      export function configure(options){return {sdk:OpenAI.configure(options),image(id){return this.sdk.image(id)}}};
      export const model=(id,settings)=>OpenAI.configure({baseURL:settings.baseURL,headers:settings.headers,
        queryParams:{routeOnly:"route",shared:"route"},http:{body:settings.body,query:{httpOnly:"http",shared:"http"}},
        auth:Auth.custom(input=>Effect.succeed({...input.headers,"x-signature":createHmac("sha256",${JSON.stringify(signingKey)}).update(input.method+"\\n"+input.url+"\\n"+input.body).digest("hex")}))}).chat(id);
    `)
    const { model } = await prepareImageModel({ providerID: "native", packageName: pathToFileURL(native).href, activation: "enabled", model: "image", prompt: "proof", settings: { baseURL: `${server.url.origin}/v1` } })
    await client.image.generate({ model, prompt: "image body is signed at request time" })
    expect(valid).toBe(true)
    expect(query).toEqual({ routeOnly: "route", httpOnly: "http", shared: "http" })
  } finally { try { await client.dispose() } finally { server.stop(true); await rm(directory, { recursive: true, force: true }) } }
})
