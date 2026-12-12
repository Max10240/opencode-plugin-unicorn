import { expect, setDefaultTimeout, test } from "bun:test"
import path from "node:path"
import { createOpenCodeE2E } from "../packages/opencode-plugin-unicorn/test/e2e-utils.js"
import { api, prompt } from "../packages/opencode-plugin-show-img/test/e2e-utils.js"
import { seedConversation } from "./fixtures/conversation.js"

setDefaultTimeout(180_000)

test("large fixture imports 240 turns with varied tools across compactions", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../packages/opencode-plugin-unicorn/dist"),
  })
  try {
    const fixture = await seedConversation(e2e, { prefix: "LARGE" })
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

test("default fixture mixes single-message and multi-step turns like real sessions", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../packages/opencode-plugin-unicorn/dist"),
  })
  try {
    const fixture = await seedConversation(e2e, { turns: 24, compactEvery: 12, imageAt: 10, prefix: "STEPS" })
    const exported = await api<any>(e2e, `/api/experimental/session/${fixture.sessionID}/export`)
    const messages = exported.data.messages
    const users = messages.filter((message: any) => message.type === "user" && String(message.text).startsWith("STEPS_USER_"))
    expect(users).toHaveLength(24)

    // Legacy shape survives on turn 0: one message, text first, varied tools.
    const firstAssistant = messages[messages.indexOf(users[0]!) + 1]
    expect(firstAssistant.type).toBe("assistant")
    expect(firstAssistant.content[0].type).toBe("text")

    // Multi-step turns (every fourth, offset by one) end in a show step whose own
    // message carries only empty reasoning + the tool; the step before it is the read.
    const shows = messages.flatMap((message: any, messageIndex: number) =>
      (message.content ?? []).filter((part: any) => part.type === "tool" && part.name === "show_img_to_user")
        .map((part: any) => ({ message, messageIndex, part })))
    // Judge-shape turns at 1,5,9,17,21 (13 is an aggregation turn) plus parallel turns
    // at 3,7,11,15,19,23 all end in a show step.
    expect(shows).toHaveLength(11)
    const firstShow = shows[0]!
    expect(firstShow.message.content.map((part: any) => part.type)).toEqual(["reasoning", "tool"])
    expect(firstShow.message.content[0].text).toBe("")
    expect(messages[firstShow.messageIndex - 1].content.at(-1).name).toBe("read")
    const firstStep = messages[firstShow.messageIndex - 2]
    expect(firstStep.content.map((part: any) => part.type)).toEqual(["reasoning", "text", "tool"])
    expect(firstStep.content[2].name).toBe("shell")

    // Instruction-load synthetics and interrupted steps appear in the mix.
    expect(messages.some((message: any) => message.type === "synthetic")).toBe(true)
    expect(messages.some((message: any) => message.type === "assistant" && message.finish === "error")).toBe(true)
  } finally {
    await e2e.close()
  }
})

test("small fixture injects recalled history into the model request", async () => {
  const e2e = await createOpenCodeE2E({
    pluginPackage: path.resolve(import.meta.dir, "../packages/opencode-plugin-unicorn/dist"),
  })
  try {
    const fixture = await seedConversation(e2e, { turns: 24, compactEvery: 12, imageAt: 10, prefix: "SMOKE" })
    await prompt(e2e, fixture.sessionID, "FIXTURE_PROBE")
    const request = e2e.proxy.requests
      .filter((entry) => entry.kind === "primary" && JSON.stringify(entry.messages).includes("FIXTURE_PROBE"))
      .at(-1)
    expect(request).toBeDefined()
    const text = JSON.stringify(request!.messages)
    expect(text).toContain("Earlier conversation")
    expect(text).toContain("SMOKE_USER_020")
    // Tool inputs with secrets never enter the recall block. (OpenCode's own compaction
    // checkpoint includes raw tool args, so scope the assertion to the injected system part only.)
    const injected = request!.messages
      .filter((message: any) => message.role === "system" && typeof message.content === "string")
      .map((message: any) => message.content as string)
      .find((content) => content.includes("## Earlier conversation")) ?? ""
    expect(injected).not.toContain("SECRET_WRITE_")
  } finally {
    await e2e.close()
  }
})
