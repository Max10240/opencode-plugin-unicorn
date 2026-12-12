import { expect, setDefaultTimeout, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { createSession, headers, prompt } from "../../opencode-plugin-show-img/test/e2e-utils.js"
import { createTui } from "../../../test/tui-support.js"
import { seedConversation } from "../../../test/fixtures/conversation.js"

setDefaultTimeout(180_000)

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../../opencode-plugin-unicorn")

test.serial("typing stays in the search input and Ctrl actions work", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { sessionSearch: { keybind: "f8" } },
  })
  try {
    await writeFile(path.join(e2e.configDirectory, "cli.json"), `${JSON.stringify({
      plugins: [{ package: PACKAGE_ROOT, options: { sessionSearch: { keybind: "f8" } } }],
    }, null, 2)}\n`)
    e2e.proxy.mock.prependFixture({
      match: { userMessage: "SESSION_SEARCH_NEEDLE", sequenceIndex: 0 },
      response: { content: "SESSION_SEARCH_OK" },
    })
    const sessionID = await createSession(e2e, "Session-Search-TUI-E2E")
    await prompt(e2e, sessionID, "SESSION_SEARCH_NEEDLE")
    const tui = await createTui(e2e, sessionID, "session-search-tui", { width: 160, height: 48 })
    try {
      await tui.waitFor("Session-Search-TUI-E2E", "the TUI did not start")
      await Bun.sleep(1_000)

      tui.send(["F8"])
      await tui.waitFor("Search current session", "session search did not open")
      tui.type("SESSION_SEARCH_NEEDLE")
      await tui.waitFor("1/1 matches", "the message was not indexed")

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

      tui.send(["C-t"])
      await tui.waitFor("user only ·", "Ctrl+T did not switch the message roles")
      tui.send(["C-y"])
      await tui.waitFor("Copied user message", "Ctrl+Y did not copy the selected message")
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test.serial("deleting the current session closes session search", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { sessionSearch: { keybind: "f8" } },
  })
  try {
    await writeFile(path.join(e2e.configDirectory, "cli.json"), `${JSON.stringify({
      plugins: [{ package: PACKAGE_ROOT, options: { sessionSearch: { keybind: "f8" } } }],
    }, null, 2)}\n`)
    const sessionID = await createSession(e2e, "Session-Search-Delete-E2E")
    await prompt(e2e, sessionID, "SESSION_SEARCH_DELETE")
    const tui = await createTui(e2e, sessionID, "session-search-delete", { width: 160, height: 48 })
    try {
      await tui.waitFor("Session-Search-Delete-E2E", "the TUI did not start")
      await Bun.sleep(1_000)
      tui.send(["F8"])
      await tui.waitFor("Search current session", "session search did not open")

      const response = await fetch(`${e2e.baseURL}/api/session/${sessionID}`, { method: "DELETE", headers: headers() })
      expect(response.ok).toBe(true)
      await tui.waitUntil(() => !tui.pane().includes("Search current session"), "session search stayed open after deletion", 20_000)
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test.serial("finds and jumps to text from a later step of a multi-step turn in the full fixture", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { sessionSearch: { keybind: "f8" } },
  })
  try {
    await writeFile(path.join(e2e.configDirectory, "cli.json"), `${JSON.stringify({
      plugins: [{ package: PACKAGE_ROOT, options: { sessionSearch: { keybind: "f8" } } }],
    }, null, 2)}\n`)
    // Default fixture turns cycle shapes; turn 2's reply text sits in its third step.
    const fixture = await seedConversation(e2e, { turns: 12, prefix: "SSEED" })
    const tui = await createTui(e2e, fixture.sessionID, "session-search-fixture", { width: 160, height: 48 })
    try {
      await tui.waitFor("Fixture-SSEED", "the seeded TUI did not start")
      await Bun.sleep(1_000)
      tui.send(["F8"])
      await tui.waitFor("Search current session", "session search did not open")
      tui.type("SSEED_AGENT_002_0")
      // Search defaults to user messages only; the marker is agent text in step 3.
      tui.send(["C-t"])
      await tui.waitFor("user + agent", "Ctrl+T did not include agent messages")
      await tui.waitFor("1/1 matches", "the multi-step reply was not indexed")
      tui.send(["Tab"])
      await Bun.sleep(200)
      tui.send(["Enter"])
      await tui.waitUntil(() => !tui.pane().includes("Search current session"), "jump did not close session search", 20_000)
      await tui.waitFor("SSEED_AGENT_002_0", "the jump did not land on the multi-step reply", 20_000)
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})
