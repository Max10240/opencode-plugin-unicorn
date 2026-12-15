import { rmSync } from "node:fs"
import path from "node:path"
import { onProcessCleanup, removeProcessCleanup, type OpenCodeE2E } from "../packages/opencode-plugin-unicorn/test/e2e-utils.js"
import { createTmux } from "./tmux.js"

const PASSWORD = "opencode-plugin-unicorn-e2e"

function tmuxSocketPath(socket: string) {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0
  return path.join(process.env.TMUX_TMPDIR || "/tmp", `tmux-${uid}`, socket)
}

export type Tui = Awaited<ReturnType<typeof createTui>>

export async function createTui(e2e: OpenCodeE2E, sessionID: string, name: string, options: { width?: number; height?: number; directory?: string; environment?: Record<string, string> } = {}) {
  // The CLI probes /api/info once on boot and exits if it answers 503. Under full parallel E2E
  // load the server can briefly be unavailable, so gate the launch on that exact endpoint and
  // observable state rather than letting a TUI start against a not-ready server.
  await waitFor(async () => {
    const response = await fetch(`${e2e.baseURL}/api/info`, {
      headers: { authorization: `Basic ${btoa(`opencode:${PASSWORD}`)}` },
      signal: AbortSignal.timeout(1_000),
    }).catch(() => undefined)
    return response?.ok === true
  }, `server ${e2e.baseURL} did not become healthy before TUI ${name} started`, 30_000)

  const socket = `unicorn-test-${process.pid}-${crypto.randomUUID()}`
  const tmux = createTmux(undefined, socket)
  const stopTmux = () => {
    tmux(["kill-server"], false)
    try { rmSync(tmuxSocketPath(socket), { force: true }) } catch {}
  }
  onProcessCleanup(stopTmux)
  const target = name
  const environment = {
    PATH: process.env.PATH ?? "/usr/bin:/bin:/opt/homebrew/bin",
    TERM: "xterm-256color",
    ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
    HOME: e2e.root,
    OPENCODE_CONFIG_DIR: e2e.configDirectory,
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    OPENCODE_DB: path.join(e2e.root, "opencode.db"),
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_PASSWORD: PASSWORD,
    OPENCODE_TEST_HOME: e2e.root,
    XDG_CONFIG_HOME: path.join(e2e.root, "xdg-config"),
    XDG_DATA_HOME: path.join(e2e.root, "xdg-data"),
    XDG_CACHE_HOME: path.join(e2e.root, "xdg-cache"),
    XDG_STATE_HOME: path.join(e2e.root, "xdg-state"),
    ...options.environment,
  }
  const binary = process.env.OPENCODE_BIN ?? "opencode"
  const command = [
    `cd ${quote(options.directory ?? e2e.workspace)} && env -i`,
    ...Object.entries(environment).map(([key, value]) => `${key}=${quote(value)}`),
    [binary, "--server", e2e.baseURL, "--session", sessionID].map(quote).join(" "),
  ].join(" ")
  tmux(["new-session", "-d", "-s", target, "-x", String(options.width ?? 160), "-y", String(options.height ?? 48), command])
  const handle = {
    tmux,
    target,
    pane: () => tmux(["capture-pane", "-p", "-t", target], false).stdout.toString(),
    send: (keys: string[]) => tmux(["send-keys", "-t", target, ...keys]),
    type: (text: string) => tmux(["send-keys", "-t", target, "-l", text]),
    clickText(text: string) {
      const lines = handle.pane().split("\n")
      for (let index = lines.length - 1; index >= 0; index--) {
        const column = lines[index].indexOf(text)
        if (column < 0) continue
        const x = column + 1
        const y = index + 1
        // SGR mouse press and release at the cell; tmux forwards these bytes to the TUI.
        tmux(["send-keys", "-t", target, "-l", `\u001b[<0;${x};${y}M`])
        tmux(["send-keys", "-t", target, "-l", `\u001b[<0;${x};${y}m`])
        return
      }
      throw new Error(`could not find clickable text: ${text}\n--- ${target} ---\n${handle.pane()}`)
    },
    async waitFor(text: string, message: string, timeout = 30_000) {
      try {
        await waitFor(async () => handle.pane().includes(text), message, timeout)
      } catch (error) {
        throw new Error(`${error instanceof Error ? error.message : String(error)}\n--- ${target} ---\n${handle.pane()}`)
      }
    },
    async waitUntil(check: () => boolean, message: string, timeout = 30_000) {
      try {
        await waitFor(async () => check(), message, timeout)
      } catch (error) {
        throw new Error(`${error instanceof Error ? error.message : String(error)}\n--- ${target} ---\n${handle.pane()}`)
      }
    },
    async sendUntil(keys: string[], check: () => boolean, message: string, timeout = 120_000) {
      // A tmux keypress can be lost when the machine is saturated by parallel suites;
      // re-send only while the observable state has not arrived, bounded by the deadline.
      const deadline = Date.now() + timeout
      let lastError: unknown
      while (Date.now() < deadline) {
        handle.send(keys)
        try {
          await handle.waitUntil(check, message, Math.min(30_000, Math.max(1, deadline - Date.now())))
          return
        } catch (error) {
          lastError = error
        }
      }
      throw lastError instanceof Error ? lastError : new Error(message)
    },
    async close() {
      stopTmux()
      removeProcessCleanup(stopTmux)
    },
  }
  return handle
}

export async function waitFor<T>(check: () => Promise<T | false>, message: string, timeout = 30_000): Promise<T> {
  const started = Date.now()
  const deadline = started + timeout
  let delay = 25
  while (Date.now() < deadline) {
    const result = await check()
    if (result !== false) return result
    await Bun.sleep(delay)
    // Each poll spawns a tmux capture-pane; poll fast for the first second, then back off so
    // long waits under parallel load do not churn the process table.
    if (Date.now() - started > 1_000) delay = Math.min(250, delay * 2)
  }
  throw new Error(message)
}

function quote(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`
}
