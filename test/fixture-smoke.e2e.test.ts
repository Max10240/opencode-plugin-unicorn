import { expect, setDefaultTimeout, test } from "bun:test"
import path from "node:path"
import { createOpenCodeE2E } from "../packages/opencode-plugin-unicorn/test/e2e-utils.js"
import { api, prompt } from "../packages/opencode-plugin-show-img/test/e2e-utils.js"
import { presets, seedConversation } from "./fixtures/conversation.js"

setDefaultTimeout(180_000)

test("large fixture imports 240 turns with varied tools across compactions", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../packages/opencode-plugin-unicorn/dist"),
  })
  try {
    const fixture = await seedConversation(e2e, presets.large())
    const exported = await api<any>(e2e, `/api/experimental/session/${fixture.sessionID}/export`)
    const users = exported.data.messages.filter((message: any) => message.type === "user" && String(message.text).startsWith("LARGE_USER_"))
    expect(users).toHaveLength(240)
    expect(users[0].text).toBe("LARGE_USER_000")
    expect(users.at(-1).text).toBe("LARGE_USER_239")

    // A long history contains every real tool type, not just shell/write, plus failures.
    const tools = exported.data.messages
      .flatMap((message: any) => message.content ?? [])
      .filter((part: any) => part.type === "tool")
    const names = new Set(tools.map((part: any) => part.name))
    for (const name of ["shell", "write", "edit", "read", "grep", "glob", "webfetch", "websearch", "task"]) {
      expect(names.has(name)).toBe(true)
    }
    expect(tools.some((part: any) => part.state?.status === "error")).toBe(true)
    // Real compactions produced boundary rows in the DB.
    expect(exported.data.messages.some((message: any) => message.type === "compaction")).toBe(true)
  } finally {
    await e2e.close()
  }
})

test("small fixture injects recalled history into the model request", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../packages/opencode-plugin-unicorn/dist"),
  })
  try {
    const fixture = await seedConversation(e2e, presets.small())
    await prompt(e2e, fixture.sessionID, "FIXTURE_PROBE")
    const request = e2e.proxy.requests
      .filter((entry) => entry.kind === "primary" && JSON.stringify(entry.messages).includes("FIXTURE_PROBE"))
      .at(-1)
    expect(request).toBeDefined()
    const text = JSON.stringify(request!.messages)
    expect(text).toContain("Recalled conversation before compaction")
    expect(text).toContain("SMOKE_USER_020")
    // Tool inputs with secrets are summarized in the recall block. (OpenCode's own compaction
    // checkpoint includes raw tool args, so scope the assertion to the injected system part only.)
    const injected = request!.messages
      .filter((message: any) => message.role === "system" && typeof message.content === "string")
      .map((message: any) => message.content as string)
      .find((content) => content.includes("## Recalled conversation before compaction")) ?? ""
    expect(injected).not.toContain("SECRET_WRITE_")
  } finally {
    await e2e.close()
  }
})
