import { expect, setDefaultTimeout, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession } from "../../opencode-plugin-show-img/test/e2e-utils.js"
import { createTui, type Tui } from "../../../test/tui-support.js"

setDefaultTimeout(180_000)

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../../opencode-plugin-unicorn")
const STANDALONE_ROOT = path.resolve(import.meta.dir, "..")
const features = {
  recommendedOpencodeConfig: false,
  sendMessageAcrossSessions: true,
  imageGen: false,
  notepad: false,
  showImg: false,
  promptSearch: false,
  sessionSearch: false,
  sensitiveEncrypt: false,
  sensitiveProtection: false,
  nonBlocking: false,
  infiniteLoop: false,
  delayedQueue: false,
  retry: false,
}

function ctrlEnter(tui: Tui) {
  // tmux's C-Enter collapses to a plain newline without extended keys. Send the kitty
  // keyboard sequence OpenCode advertises for Ctrl+Enter directly.
  tui.tmux(["send-keys", "-t", tui.target, "-H", "1b", "5b", "31", "33", "3b", "35", "75"], false)
}

function ctrlShiftS(tui: Tui) {
  // Kitty protocol: Ctrl+Shift makes the modifier field 6. Lowercase s is code point 115.
  tui.tmux(["send-keys", "-t", tui.target, "-H", "1b", "5b", "31", "31", "35", "3b", "36", "75"], false)
}

async function sessionTitles(e2e: Awaited<ReturnType<typeof createOpenCodeE2E>>) {
  const listed = await api<any>(e2e, "/api/session")
  return (listed.data as any[]).map((session) => session.title)
}

async function sessionID(e2e: Awaited<ReturnType<typeof createOpenCodeE2E>>, title: string) {
  const listed = await api<any>(e2e, "/api/session")
  return (listed.data as any[]).find((session) => session.title === title)?.id as string | undefined
}

test("Ctrl+Shift+S opens a selector, filter edits pick result #1, and Ctrl+Enter inserts session IDs into the prompt", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: { features },
  })
  try {
    await writeFile(path.join(e2e.configDirectory, "cli.json"), `${JSON.stringify({ plugins: [{ package: PACKAGE_ROOT, options: { features } }], keybinds: { "command.palette.show": "f10" } }, null, 2)}\n`)
    const olderID = await createSession(e2e, "Filter Peer Older")
    const newerID = await createSession(e2e, "Filter Peer Newer")
    const originID = await createSession(e2e, "Target Selector Origin")
    const tui = await createTui(e2e, originID, "target-selector-tui", { width: 160, height: 48 })
    try {
      await tui.waitFor("Target Selector Origin", "the TUI did not start")
      await tui.waitFor("Compaction-E2e · GPT-5.6 Luna", "the TUI composer did not settle", 30_000)
      // Wait until the TUI plugin command is registered and discoverable in the palette.
      tui.send(["F10"])
      await tui.waitFor("Select target sessions", "the command palette did not list the selector", 30_000)
      tui.send(["Escape"])
      await tui.waitUntil(() => !tui.pane().includes("Select target sessions"), "the command palette did not close", 10_000)

      // Existing draft text stays in place; the template is inserted at the prompt cursor.
      tui.type("Existing draft: ")
      await tui.waitFor("Existing draft:", "typing into the current prompt failed")
      ctrlShiftS(tui)
      await tui.waitFor("Select target sessions", "Ctrl+Shift+S did not open the selector", 15_000)
      await tui.waitFor("Filter target sessions", "the selector did not focus its filter", 10_000)
      const opened = tui.pane()
      expect(opened).not.toContain("Write a message")
      expect(opened).toContain("ctrl+enter insert IDs")

      // Click the older row: it only moves the highlight, then Enter toggles that row.
      tui.clickText("Filter Peer Older")
      await tui.waitUntil(() => !tui.pane().includes("1 selected"), "mouse click toggled the checkbox instead of only moving the highlight", 5_000)
      tui.send(["Enter"])
      await tui.waitFor("1 selected", "Enter did not toggle the clicked row")

      // Type a filter that still shows both. The highlight must reset to the first visible row,
      // so Enter keeps the previously clicked older row selected and adds the newer row.
      tui.type("Filter Peer")
      await tui.waitFor("Filter Peer Older", "filtered sessions did not render")
      await tui.waitFor("Filter Peer Newer", "newer filtered session did not render")
      tui.send(["Enter"])
      await tui.waitFor("2 selected", "filter edit did not select the reset first result alongside the older target")

      // Ctrl+N creates a real session; the filter clears and the new session is pinned, checked and highlighted.
      tui.send(["C-n"])
      await tui.waitFor("Required session title", "Ctrl+N did not open creation")
      tui.send(["Tab"])
      tui.send(["Enter"])
      await tui.waitFor("Choose working directory", "Tab+Enter did not open the directory picker")
      expect(tui.pane()).toContain("Recent directories")
      tui.type("filter peer")
      await tui.waitFor("1 of 1 directories", "directory picker did not search historical titles")
      tui.send(["Escape"])
      await tui.waitFor("Required session title", "Esc did not return from the directory picker")
      tui.send(["Tab"])
      tui.send(["Enter"])
      await tui.waitFor("Choose model", "Tab+Enter did not open the model picker")
      expect(tui.pane()).toContain("GPT-5.6 Luna")
      tui.send(["Escape"])
      await tui.waitFor("Required session title", "Esc did not return from the model picker")
      tui.send(["Tab"])
      tui.send(["Enter"])
      await tui.waitFor("Title is required", "empty required title was accepted")
      tui.type("E2E New Peer")
      tui.send(["Enter"])
      await tui.waitFor("E2E New Peer", "created session did not return to the list")
      await tui.waitFor("3 selected", "the created session was not auto-selected alongside the two existing targets")
      expect(await sessionTitles(e2e)).toContain("E2E New Peer")

      // Rename inline, then delete only after the second Ctrl+D.
      await tui.sendUntil(["C-r"], () => tui.pane().includes("enter save title"), "Ctrl+R did not enter inline rename", 8_000)
      tui.send(["End"])
      tui.type(" Renamed")
      tui.send(["Enter"])
      await tui.waitFor("E2E New Peer Renamed", "rename did not save")
      await tui.waitUntil(() => !tui.pane().includes("enter save title"), "rename editor did not close", 10_000)
      expect(await sessionTitles(e2e)).toContain("E2E New Peer Renamed")
      await tui.sendUntil(["C-d"], () => tui.pane().includes("ctrl+d again to delete"), "first Ctrl+D did not arm deletion", 8_000)
      expect(await sessionTitles(e2e)).toContain("E2E New Peer Renamed")
      await tui.sendUntil(["C-d"], () => !tui.pane().includes("E2E New Peer Renamed"), "second Ctrl+D did not delete the new session", 15_000)
      expect(await sessionTitles(e2e)).not.toContain("E2E New Peer Renamed")
      await tui.waitFor("2 selected", "deleting the new session dropped the existing selections")

      // Create another selected NEW session. Output order follows the displayed list: NEW first, then updated order.
      tui.send(["C-n"])
      await tui.waitFor("Required session title", "second Ctrl+N did not open creation")
      tui.type("E2E Recipient")
      tui.send(["Enter"])
      await tui.waitFor("E2E Recipient", "second new session missing")
      await tui.waitFor("3 selected", "second new session was not auto-selected")
      const recipientID = await sessionID(e2e, "E2E Recipient")
      if (!recipientID) throw new Error("E2E Recipient was not created")
      ctrlEnter(tui)
      await tui.waitUntil(() => !tui.pane().includes("Select target sessions"), "Ctrl+Enter did not close the selector", 15_000)
      await tui.waitFor(`Existing draft: Target Session ID(s): ${recipientID}`, "the prompt did not preserve its draft before the inserted template", 10_000)
      const insertedPane = tui.pane()
      const recipientAt = insertedPane.indexOf(recipientID)
      const newerAt = insertedPane.indexOf(newerID)
      const olderAt = insertedPane.indexOf(olderID)
      expect(newerAt).toBeGreaterThan(recipientAt)
      expect(olderAt).toBeGreaterThan(newerAt)
      expect(insertedPane).toContain("---")

      // The inserted text is editable in the current prompt and has not been sent.
      tui.type("Please continue below")
      await tui.waitFor("Please continue below", "typing below the inserted template failed")
      expect(olderID).not.toBe(newerID)
      const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(e2e, `/api/experimental/session/${originID}/export`)
      const sentTexts = exported.data.messages.filter((message) => message.type === "user").flatMap((message) => typeof message.text === "string" ? [message.text] : [])
      expect(sentTexts.some((text) => text.includes("Target Session ID(s):"))).toBe(false)
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test("the standalone package registers the same selector and slash command", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const e2e = await createOpenCodeE2E({ pluginPackage: STANDALONE_ROOT })
  try {
    await writeFile(path.join(e2e.configDirectory, "cli.json"), `${JSON.stringify({ plugins: [{ package: STANDALONE_ROOT }], keybinds: { "command.palette.show": "f10" } }, null, 2)}\n`)
    const originID = await createSession(e2e, "Standalone Selector Origin")
    const tui = await createTui(e2e, originID, "target-selector-standalone", { width: 160, height: 48 })
    try {
      await tui.waitFor("Standalone Selector Origin", "the TUI did not start")
      await tui.waitFor("Compaction-E2e · GPT-5.6 Luna", "the TUI composer did not settle", 30_000)
      tui.send(["F10"])
      await tui.waitFor("Select target sessions", "standalone palette missing selector", 30_000)
      tui.send(["Escape"])
      await tui.waitUntil(() => !tui.pane().includes("Select target sessions"), "palette did not close", 10_000)
      tui.type("/send-msg-across-to-session")
      await tui.waitFor("Choose sessions and insert their IDs into the current prompt", "standalone slash command missing", 15_000)
      tui.send(["Enter"])
      await tui.waitFor("Filter target sessions", "standalone selector dialog did not open")
      expect(tui.pane()).toContain("Select target sessions")
      expect(tui.pane()).not.toContain("Write a message")
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})

test("Unicorn disables the selector and shortcut with the same feature switch", async () => {
  if (Bun.spawnSync(["tmux", "-V"]).exitCode !== 0) throw new Error("tmux is required for this E2E test")
  const disabled = { ...features, sendMessageAcrossSessions: false }
  const e2e = await createOpenCodeE2E({ plugin: "unicorn", pluginPackage: PACKAGE_ROOT, pluginOptions: { features: disabled } })
  try {
    await writeFile(path.join(e2e.configDirectory, "cli.json"), `${JSON.stringify({ plugins: [{ package: PACKAGE_ROOT, options: { features: disabled } }] }, null, 2)}\n`)
    const originID = await createSession(e2e, "Disabled Selector Origin")
    const tui = await createTui(e2e, originID, "target-selector-disabled", { width: 160, height: 48 })
    try {
      await tui.waitFor("Disabled Selector Origin", "the TUI did not start")
      await tui.waitFor("Compaction-E2e · GPT-5.6 Luna", "the TUI composer did not settle", 30_000)
      tui.type("/send-msg-across-to-session")
      await tui.waitFor("No matching commands", "disabled command is still listed", 10_000)
      expect(tui.pane()).not.toContain("Select target sessions")
      expect(tui.pane()).not.toContain("Filter target sessions")
    } finally {
      tui.close()
    }
  } finally {
    await e2e.close()
  }
})
