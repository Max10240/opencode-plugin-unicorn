import { expect, setDefaultTimeout, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, prompt } from "../../opencode-plugin-show-img/test/e2e-utils.js"
import { createTui } from "../../../test/tui-support.js"
import { seedConversation } from "../../../test/fixtures/conversation.js"

setDefaultTimeout(180_000)

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../../opencode-plugin-unicorn")

test.serial("typing stays in the search input and Ctrl actions work", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { promptSearch: { keybind: "f7" } },
  })
  try {
    await writeFile(path.join(e2e.configDirectory, "cli.json"), `${JSON.stringify({
      plugins: [{ package: PACKAGE_ROOT, options: { promptSearch: { keybind: "f7" } } }],
    }, null, 2)}\n`)
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "PROMPT_SEARCH_NEEDLE", sequenceIndex: 0 },
      response: { content: "PROMPT_SEARCH_OK" },
    })
    const sessionID = await createSession(e2e, "Prompt-Search-TUI-E2E")
    await prompt(e2e, sessionID, "PROMPT_SEARCH_NEEDLE")
    const tui = await createTui(e2e, sessionID, "prompt-search-tui", { width: 160, height: 48 })
    try {
      await tui.waitFor("Prompt-Search-TUI-E2E", "the TUI did not start")
      await Bun.sleep(1_000)

      tui.send(["F7"])
      await tui.waitFor("Search previous prompts", "prompt search did not open")
      tui.type("PROMPT_SEARCH_NEEDLE")
      await tui.waitFor("1. prompt", "the prompt was not indexed")

      // Results used to accept ? and j/k. Only Ctrl combos and navigation keys remain.
      tui.send(["Tab"])
      await Bun.sleep(200)
      tui.type("?")
      await Bun.sleep(300)
      expect(tui.pane()).not.toContain("Keyboard help")
      tui.send(["F1"])
      await tui.waitFor("Keyboard help", "F1 did not open help from the results list")
      tui.send(["F1"])
      await tui.waitUntil(() => !tui.pane().includes("Keyboard help"), "F1 did not close help")
      await Bun.sleep(200)

      tui.send(["C-y"])
      await tui.waitFor("Copied prompt", "Ctrl+Y did not copy the selected prompt")
      tui.send(["C-p"])
      await tui.waitFor("current project ·", "Ctrl+P did not switch the scope while the dialog was open")
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test.serial("a committed revert refreshes the open prompt index", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { promptSearch: { keybind: "f7" } },
  })
  try {
    await writeFile(path.join(e2e.configDirectory, "cli.json"), `${JSON.stringify({
      plugins: [{ package: PACKAGE_ROOT, options: { promptSearch: { keybind: "f7" } } }],
    }, null, 2)}\n`)
    for (const [index, marker] of ["PROMPT_REVERT_OLD", "PROMPT_REVERT_NEW"].entries()) {
      e2e.proxy.mock.prependFixture({
        match: { userMessage: marker, sequenceIndex: 0 },
        response: { content: `${marker}_OK_${index}` },
      })
    }
    const sessionID = await createSession(e2e, "Prompt-Search-Revert-E2E")
    await prompt(e2e, sessionID, "PROMPT_REVERT_OLD")
    await prompt(e2e, sessionID, "PROMPT_REVERT_NEW")
    const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(
      e2e,
      `/api/experimental/session/${sessionID}/export`,
    )
    const boundary = exported.data.messages
      .filter((message) => message.type === "user")
      .find((message) => typeof message.text === "string" && message.text.includes("PROMPT_REVERT_NEW"))?.id
    expect(boundary).toBeString()

    const tui = await createTui(e2e, sessionID, "prompt-search-revert", { width: 160, height: 48 })
    try {
      await tui.waitFor("Prompt-Search-Revert-E2E", "the TUI did not start")
      await Bun.sleep(1_000)
      tui.send(["F7"])
      await tui.waitFor("Search previous prompts", "prompt search did not open")
      tui.type("PROMPT_REVERT_")
      await tui.waitFor("2 matches", "both prompts were not indexed before the revert")

      await api(e2e, `/api/session/${sessionID}/revert/stage`, { messageID: boundary })
      await api(e2e, `/api/session/${sessionID}/revert/commit`, {})
      await tui.waitFor("1 matches", "the open prompt index did not drop the reverted prompt", 20_000)
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test.serial("finds prompts from the seeded full-history fixture", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { promptSearch: { keybind: "f7" } },
  })
  try {
    await writeFile(path.join(e2e.configDirectory, "cli.json"), `${JSON.stringify({
      plugins: [{ package: PACKAGE_ROOT, options: { promptSearch: { keybind: "f7" } } }],
    }, null, 2)}\n`)
    const fixture = await seedConversation(e2e, { turns: 6, prefix: "PSEED" })
    const tui = await createTui(e2e, fixture.sessionID, "prompt-search-fixture", { width: 160, height: 48 })
    try {
      await tui.waitFor("Fixture-PSEED", "the seeded TUI did not start")
      await Bun.sleep(1_000)
      tui.send(["F7"])
      await tui.waitFor("Search previous prompts", "prompt search did not open")
      tui.type("PSEED_USER_003")
      await tui.waitFor("1. prompt", "the seeded prompt was not indexed")
      expect(tui.pane()).toContain("PSEED_USER_003")
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})
