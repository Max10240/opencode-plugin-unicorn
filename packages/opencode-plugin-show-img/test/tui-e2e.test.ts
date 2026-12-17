import { expect, setDefaultTimeout, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { createTui } from "../../../test/tui-support.js"
import { api, createSession, prompt, showImages } from "./e2e-utils.js"
import { rasterFixtures } from "./fixtures.js"

setDefaultTimeout(180_000)

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../../opencode-plugin-unicorn")
const features = {
  recommendedOpencodeConfig: false,
  imageGen: false,
  promptSearch: false,
  sessionSearch: false,
  notepad: false,
  sensitiveEncrypt: false,
  sensitiveProtection: false,
  infiniteLoop: false,
  delayedQueue: false,
  nonBlocking: false,
  showImg: true,
}

test.serial("show_img_to_user opens a multi-image gallery and switches with arrow keys", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { features },
  })
  try {
    await writeFile(path.join(e2e.configDirectory, "cli.json"), `${JSON.stringify({
      session: { verbosity: "low" },
      plugins: [{ package: PACKAGE_ROOT, options: { features } }],
    }, null, 2)}\n`)
    const sessionID = await createSession(e2e, "Show-Img-Multi")
    const files = rasterFixtures.slice(0, 2).map((fixture) => path.join(e2e.workspace, `multi-${fixture.kind}.png`))
    await Promise.all(files.map((file, index) => writeFile(file, rasterFixtures[index]!.bytes)))
    const part = await showImages(e2e, sessionID, files)
    expect(part.state.status).toBe("completed")
    expect(part.state.metadata.imagePreviews).toHaveLength(2)

    const tui = await createTui(e2e, sessionID, "show-img-multi", { width: 160, height: 48 })
    try {
      await tui.waitFor("Show-Img-Multi", "the TUI did not start")
      // Low verbosity puts the tool in an activity group after the assistant text.
      // The grouped row has no anchor, so the preview must use the message fallback.
      await tui.waitFor("Here are the images.", "the assistant text before the tool call did not render")
      await tui.waitFor("1 tool", "the tool was not summarized into a low-verbosity activity group")
      await tui.waitFor("Image preview: multi-png.png", "the multi-image preview did not render in a low-verbosity group")
      await tui.waitFor("1 of 2", "the preview did not report both images")

      const lines = tui.pane().split("\n")
      const textRow = lines.findIndex((line) => line.includes("Here are the images."))
      const row = lines.findIndex((line) => line.includes("Image preview: multi-png.png"))
      expect(textRow).toBeGreaterThanOrEqual(0)
      expect(row).toBeGreaterThan(textRow)
      const column = lines[row]!.indexOf("Image preview: multi-png.png") + 1
      tui.send(["-l", `\x1b[<0;${column};${row + 1}M\x1b[<0;${column};${row + 1}m`])
      await tui.waitFor("1/2", "the gallery did not open")

      tui.send(["Right"])
      await tui.waitFor("multi-jpeg.png", "Right did not advance to the second image")
      await tui.waitFor("2/2", "the gallery did not show the second image")

      tui.send(["Left"])
      await tui.waitFor("multi-png.png", "Left did not return to the first image")
      await tui.waitFor("1/2", "the gallery did not return to the first image")

      tui.send(["Escape"])
      await tui.waitUntil(() => !tui.pane().includes("1/2"), "Escape did not close the gallery")

      const bodies = JSON.stringify(e2e.proxy.mock.getRequests().map((request) => request.body))
      for (const fixture of rasterFixtures) expect(bodies).not.toContain(fixture.bytes.toString("base64"))
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test.serial("show_img_to_user in a later step of a multi-step turn still previews at low verbosity", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { features },
    // The shared test agent caps at 3 steps; this turn needs 3 tool steps plus the final text.
    configure: (config) => { config.agents["compaction-e2e"].steps = 10 },
  })
  try {
    await writeFile(path.join(e2e.configDirectory, "cli.json"), `${JSON.stringify({
      session: { verbosity: "low" },
      plugins: [{ package: PACKAGE_ROOT, options: { features } }],
    }, null, 2)}\n`)
    const sessionID = await createSession(e2e, "Show-Img-Multi-Step")
    const file = path.join(e2e.workspace, "multi-step.png")
    await writeFile(file, rasterFixtures[0]!.bytes)

    // Three assistant steps in one turn: text+shell, shell, then show_img_to_user
    // alone in the last step. Low verbosity merges all three tools into one
    // activity group owned by the first step, so the show step's own message id
    // is assigned to no rendered row.
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_SHOW_MULTI_STEP", sequenceIndex: 0 },
      response: {
        content: "Checking files first.",
        toolCalls: [{ id: "ms_shell_1", name: "shell", arguments: JSON.stringify({ command: "true" }) }],
      },
    })
    e2e.proxy.mock.prependFixture({
      match: { toolCallId: "ms_shell_1" },
      response: {
        reasoning: "halfway there",
        toolCalls: [{ id: "ms_shell_2", name: "shell", arguments: JSON.stringify({ command: "true" }) }],
      },
    })
    e2e.proxy.mock.prependFixture({
      match: { toolCallId: "ms_shell_2" },
      response: { toolCalls: [{ id: "ms_show", name: "show_img_to_user", arguments: JSON.stringify({ abs_file_path: file }) }] },
    })
    e2e.proxy.mock.prependFixture({ match: { toolCallId: "ms_show" }, response: { content: "MULTI_STEP_DONE" } })
    await prompt(e2e, sessionID, "E2E_SHOW_MULTI_STEP")

    const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(e2e, `/api/experimental/session/${sessionID}/export`)
    const steps = exported.data.messages.filter((message) => message.type === "assistant")
    const showIndex = steps.findIndex((message) => (message.content ?? []).some((part: any) => part.type === "tool" && part.name === "show_img_to_user"))
    expect(showIndex).toBeGreaterThanOrEqual(2)
    const show = steps[showIndex]!.content.find((part: any) => part.type === "tool" && part.name === "show_img_to_user")
    expect(show.state.status).toBe("completed")
    expect(show.state.metadata.imagePreview.name).toBe("multi-step.png")

    const tui = await createTui(e2e, sessionID, "show-img-multistep", { width: 160, height: 48 })
    try {
      await tui.waitFor("Show-Img-Multi-Step", "the TUI did not start")
      await tui.waitFor("Checking files first.", "the first step text did not render")
      await tui.waitFor("Image preview: multi-step.png", "the multi-step preview did not render in a low-verbosity group")
      await tui.waitFor("MULTI_STEP_DONE", "the final step text did not render")

      // Expand the activity group: the tool detail appears and the preview stays mounted.
      const lines = tui.pane().split("\n")
      const groupRow = lines.findIndex((line) => line.includes("commands"))
      expect(groupRow).toBeGreaterThanOrEqual(0)
      const column = lines[groupRow]!.indexOf("commands") + 1
      tui.send(["-l", `\x1b[<0;${column};${groupRow + 1}M\x1b[<0;${column};${groupRow + 1}m`])
      await tui.waitFor("show_img_to_user", "the expanded group did not show the tool detail")
      expect(tui.pane()).toContain("Image preview: multi-step.png")

      // Appended turn, same session: a second multi-step loop (read, then show) after a
      // completed first turn. Exercises the same grouping bug on a later turn.
      e2e.proxy.mock.prependFixture({
        match: { userMessage: "E2E_SHOW_SECOND_TURN", sequenceIndex: 0 },
        response: {
          reasoning: "second turn",
          content: "Reading the file first.",
          toolCalls: [{ id: "ms2_read", name: "read", arguments: JSON.stringify({ path: file }) }],
        },
      })
      e2e.proxy.mock.prependFixture({
        // A read image result arrives as a user image message, so toolCallId matching
        // misses it. Match once the read call id is in the request history; the
        // ms2_show fixture prepended later still wins for the following request.
        match: { predicate: (request: any) => JSON.stringify(request.messages ?? []).includes("ms2_read") },
        response: { toolCalls: [{ id: "ms2_show", name: "show_img_to_user", arguments: JSON.stringify({ abs_file_path: file }) }] },
      })
      e2e.proxy.mock.prependFixture({ match: { toolCallId: "ms2_show" }, response: { content: "SECOND_TURN_DONE" } })
      await prompt(e2e, sessionID, "E2E_SHOW_SECOND_TURN")
      const afterSecond = await api<{ data: { messages: Array<Record<string, any>> } }>(e2e, `/api/experimental/session/${sessionID}/export`)
      const showParts = afterSecond.data.messages.flatMap((message) => message.content ?? [])
        .filter((part: any) => part.type === "tool" && part.name === "show_img_to_user")
      expect(showParts).toHaveLength(2)
      expect(showParts.every((part: any) => part.state.status === "completed")).toBe(true)

      // The expanded first-turn group pushes the second turn below the fold; scroll to
      // the latest output before asserting on pane text.
      tui.send(["-l", "\x1b[<65;80;30M".repeat(30)])
      await tui.waitFor("SECOND_TURN_DONE", "the second turn did not finish")
      await tui.waitFor("Reading the file first.", "the second turn first step did not render")
      await tui.waitFor("Image preview: multi-step.png", "the second turn preview did not render")
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})
