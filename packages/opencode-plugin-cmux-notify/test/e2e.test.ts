import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createOpenCodeE2E } from "../../opencode-plugin-unicorn/test/e2e-utils.js"
import { api, createSession, headers, prompt, waitFor } from "../../opencode-plugin-show-img/test/e2e-utils.js"

setDefaultTimeout(180_000)

const PACKAGE_ROOT = path.resolve(import.meta.dir, "..")

type E2E = Awaited<ReturnType<typeof createOpenCodeE2E>>
type Harness = {
  readonly e2e: E2E
  readonly log: string
  readonly close: () => Promise<void>
}

let shared: Harness

beforeAll(async () => {
  shared = await createHarness({ workspace: "workspace-e2e" })
})

afterAll(async () => {
  await shared?.close()
})

function lease(harness: Harness): Harness {
  return { ...harness, close: async () => {} }
}

async function createHarness(options: { workspace?: string; pluginOptions?: Record<string, unknown> } = {}): Promise<Harness> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cmux-notify-e2e-"))
  const log = path.join(directory, "notifications.bin")
  const quoted = log.replaceAll("'", "'\\''")
  const binary = path.join(directory, "cmux")
  await writeFile(
    binary,
    `#!/bin/sh
{
  for arg in "$@"; do printf '%s\\0' "$arg"; done
  printf '\\0'
} >> '${quoted}'
`,
    "utf8",
  )
  await chmod(binary, 0o755)

  const e2e = await createOpenCodeE2E({
    plugin: "unicorn",
    pluginPackage: PACKAGE_ROOT,
    pluginOptions: {
      ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
      binary,
      recheckMs: 500,
      interruptReasons: ["user", "shutdown", "superseded", "inactivity"],
      ...options.pluginOptions,
    },
    configure: (config) => {
      config.agents["cmux-child"] = { model: "openai/gpt-5.6-luna", mode: "subagent" }
    },
  })
  return {
    e2e,
    log,
    close: async () => {
      await e2e.close()
      await rm(directory, { recursive: true, force: true })
    },
  }
}

function locationQuery(e2e: E2E) {
  return `?location[directory]=${encodeURIComponent(e2e.workspace)}`
}

async function readNotifications(log: string): Promise<Record<string, string>[]> {
  const text = await readFile(log, "utf8").catch(() => "")
  return text
    .split("\0\0")
    .filter(Boolean)
    .map((record) => {
      const args = record.split("\0").filter(Boolean)
      const map: Record<string, string> = {}
      for (let index = 1; index < args.length; index += 2) {
        map[args[index]!] = args[index + 1] ?? ""
      }
      return map
    })
}

async function clearNotifications(log: string): Promise<void> {
  await writeFile(log, "")
}

async function notificationsFor(log: string, subtitle: string): Promise<Record<string, string>[]> {
  return (await readNotifications(log)).filter((entry) => entry["--subtitle"] === subtitle)
}

async function waitForNotification(log: string, subtitle: string, message: string, timeout = 30_000) {
  await waitFor(
    async () => (await notificationsFor(log, subtitle)).length > 0,
    message,
    timeout,
  )
}

async function busy(e2e: E2E, sessionID: string): Promise<boolean> {
  const response = await api<{ data: { time?: { busy?: number; idle?: number } } }>(e2e, `/api/session/${sessionID}`)
  const time = response.data.time
  return time?.busy !== undefined && (time.idle === undefined || time.busy > time.idle)
}

async function settled(e2e: E2E, sessionID: string): Promise<boolean> {
  const response = await api<{ data: { time?: { busy?: number; idle?: number } } }>(e2e, `/api/session/${sessionID}`)
  const time = response.data.time
  return time?.busy !== undefined && time.idle !== undefined && time.idle >= time.busy
}

async function hold(e2e: E2E, sessionID: string, userMessage: string, content: string) {
  const marker = path.join(e2e.workspace, `${userMessage}-${crypto.randomUUID()}.marker`)
  const toolID = `call_hold_${crypto.randomUUID().slice(0, 8)}`
  e2e.proxy.mock.prependFixture({
    match: { userMessage, sequenceIndex: 0 },
    response: {
      toolCalls: [
        {
          id: toolID,
          name: "shell",
          arguments: JSON.stringify({
            command: `i=0; while [ $i -lt 600 ]; do [ -f "${marker}" ] && break; sleep 0.05; i=$((i+1)); done; echo HOLD_RELEASED`,
          }),
        },
      ],
    },
  })
  e2e.proxy.mock.prependFixture({ match: { toolCallId: toolID }, response: { content } })
  await api(e2e, `/api/session/${sessionID}/prompt`, { text: userMessage })
  await waitFor(
    async () => e2e.proxy.mock.getRequests().some((request) => JSON.stringify(request.body ?? "").includes(userMessage)),
    `${userMessage} hold request did not start`,
    20_000,
  )
  return () => writeFile(marker, "ready")
}

test.serial("posts one workspace notification when a turn completes", async () => {
  const harness = lease(shared)
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Success-E2E")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_OK", sequenceIndex: 0 },
      response: { content: "CMUX_OK" },
    })
    await prompt(harness.e2e, sessionID, "E2E_CMUX_OK")
    await waitForNotification(harness.log, "Cmux-Success-E2E", "success notification was not posted")

    const [notification] = await notificationsFor(harness.log, "Cmux-Success-E2E")
    expect(notification).toMatchObject({
      "--title": "OpenCode",
      "--body": "Task completed",
      "--workspace": "workspace-e2e",
      "--desktop": "true",
    })
    expect(notification?.["--surface"]).toBeUndefined()
    expect(await notificationsFor(harness.log, "Cmux-Success-E2E")).toHaveLength(1)
  } finally {
    await harness.close()
  }
})

test.serial("notifies once when a queued prompt follows a running turn", async () => {
  const harness = lease(shared)
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Queued-E2E")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_QUEUED", sequenceIndex: 0 },
      response: { content: "QUEUED_OK" },
    })
    const release = await hold(harness.e2e, sessionID, "E2E_CMUX_QUEUED_HOLD", "HOLD_OK")
    await waitFor(() => busy(harness.e2e, sessionID), "held turn did not start")
    await api(harness.e2e, `/api/session/${sessionID}/prompt`, { text: "E2E_CMUX_QUEUED", delivery: "queue" })
    await release()

    await waitForNotification(harness.log, "Cmux-Queued-E2E", "queued turn notification was not posted", 35_000)
    const exported = await api<{ data: { messages: Array<Record<string, any>> } }>(
      harness.e2e,
      `/api/experimental/session/${sessionID}/export`,
    )
    expect(JSON.stringify(exported.data.messages)).toContain("QUEUED_OK")
    expect(await notificationsFor(harness.log, "Cmux-Queued-E2E")).toHaveLength(1)
  } finally {
    await harness.close()
  }
})

test.serial("waits for a background shell before reporting success", async () => {
  const harness = lease(shared)
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Background-E2E")
    const marker = path.join(harness.e2e.workspace, `cmux-bg-${crypto.randomUUID()}.marker`)
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_BG", sequenceIndex: 0 },
      response: {
        toolCalls: [
          {
            id: "call_cmux_bg",
            name: "shell",
            arguments: JSON.stringify({
              command: `i=0; while [ $i -lt 600 ]; do [ -f "${marker}" ] && break; sleep 0.05; i=$((i+1)); done; echo CMUX_BG_DONE`,
              background: true,
            }),
          },
        ],
      },
    })
    harness.e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_cmux_bg" }, response: { content: "BG_STARTED" } })
    harness.e2e.proxy.mock.prependFixture({ match: { userMessage: /CMUX_BG_DONE/ }, response: { content: "BG_NOTICE_OK" } })

    await prompt(harness.e2e, sessionID, "E2E_CMUX_BG")
    await waitFor(async () => {
      const jobs = await api<{ data: Array<Record<string, any>> }>(
        harness.e2e,
        `/api/experimental/job${locationQuery(harness.e2e)}&sessionID=${sessionID}`,
      )
      return jobs.data.some((job) => job.kind === "shell" && job.status === "running")
    }, "background shell was not registered", 15_000)
    await waitFor(() => settled(harness.e2e, sessionID), "turn did not settle with the background shell running")

    // The turn's model work is finished, but the background shell is not. The notification
    // must not be posted yet.
    expect(await notificationsFor(harness.log, "Cmux-Background-E2E")).toHaveLength(0)

    await writeFile(marker, "ready")
    await waitForNotification(
      harness.log,
      "Cmux-Background-E2E",
      "success notification did not wait for the background shell",
      30_000,
    )
    expect(await notificationsFor(harness.log, "Cmux-Background-E2E")).toHaveLength(1)
  } finally {
    await harness.close()
  }
})

test.serial("waits for a subagent and does not notify for its child session", async () => {
  const harness = lease(shared)
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Subagent-E2E")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_SUBAGENT", sequenceIndex: 0 },
      response: {
        toolCalls: [
          {
            id: "call_cmux_subagent",
            name: "subagent",
            arguments: JSON.stringify({
              agent: "cmux-child",
              description: "Cmux child",
              prompt: "E2E_CMUX_CHILD",
            }),
          },
        ],
      },
    })
    harness.e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_cmux_subagent" }, response: { content: "SUBAGENT_STARTED" } })

    const childMarker = path.join(harness.e2e.workspace, `cmux-child-${crypto.randomUUID()}.marker`)
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: /E2E_CMUX_CHILD/ },
      response: {
        toolCalls: [
          {
            id: "call_cmux_child_hold",
            name: "shell",
            arguments: JSON.stringify({
              command: `i=0; while [ $i -lt 600 ]; do [ -f "${childMarker}" ] && break; sleep 0.05; i=$((i+1)); done; echo CHILD_HOLD_RELEASED`,
            }),
          },
        ],
      },
    })
    harness.e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_cmux_child_hold" }, response: { content: "CHILD_DONE" } })
    harness.e2e.proxy.mock.prependFixture({ match: { userMessage: /CHILD_DONE/ }, response: { content: "SUBAGENT_NOTICE_OK" } })

    await prompt(harness.e2e, sessionID, "E2E_CMUX_SUBAGENT")
    await waitFor(async () => {
      const jobs = await api<{ data: Array<Record<string, any>> }>(
        harness.e2e,
        `/api/experimental/job${locationQuery(harness.e2e)}&sessionID=${sessionID}`,
      )
      return jobs.data.some((job) => job.kind === "subagent" && job.status === "running")
    }, "subagent was not registered", 15_000)

    expect(await notificationsFor(harness.log, "Cmux-Subagent-E2E")).toHaveLength(0)
    await writeFile(childMarker, "ready")
    await waitForNotification(
      harness.log,
      "Cmux-Subagent-E2E",
      "success notification did not wait for the subagent",
      35_000,
    )
    const all = await readNotifications(harness.log)
    expect(all).toHaveLength(1)
    expect(all[0]?.["--workspace"]).toBe("workspace-e2e")
  } finally {
    await harness.close()
  }
})

test.serial("drops a pending notification when the session is deleted", async () => {
  const harness = lease(shared)
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Delete-E2E")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_DELETE", sequenceIndex: 0 },
      response: {
        toolCalls: [
          {
            id: "call_cmux_delete",
            name: "shell",
            arguments: JSON.stringify({
              command: `i=0; while [ $i -lt 600 ]; do sleep 0.05; i=$((i+1)); done; echo DELETE_DONE`,
              background: true,
            }),
          },
        ],
      },
    })
    harness.e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_cmux_delete" }, response: { content: "DELETE_STARTED" } })

    await prompt(harness.e2e, sessionID, "E2E_CMUX_DELETE")
    await waitFor(async () => {
      const jobs = await api<{ data: Array<Record<string, any>> }>(
        harness.e2e,
        `/api/experimental/job${locationQuery(harness.e2e)}&sessionID=${sessionID}`,
      )
      return jobs.data.some((job) => job.kind === "shell" && job.status === "running")
    }, "background shell was not registered", 15_000)
    await waitFor(() => settled(harness.e2e, sessionID), "turn did not settle before deletion")

    const response = await fetch(`${harness.e2e.baseURL}/api/session/${sessionID}`, {
      method: "DELETE",
      headers: headers(),
    })
    expect(response.ok).toBe(true)
    await waitFor(async () => {
      try {
        const jobs = await api<{ data: Array<Record<string, any>> }>(
          harness.e2e,
          `/api/experimental/job${locationQuery(harness.e2e)}&sessionID=${sessionID}`,
        )
        return !jobs.data.some((job) => job.kind === "shell" && job.status === "running")
      } catch {
        return true
      }
    }, "deleted session's background shell did not end")
    expect(await notificationsFor(harness.log, "Cmux-Delete-E2E")).toHaveLength(0)
  } finally {
    await harness.close()
  }
})

test.serial("reports a failed execution with the error", async () => {
  const harness = lease(shared)
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Failure-E2E")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_FAIL", sequenceIndex: 0 },
      response: { error: { message: "E2E intentional failure", type: "invalid_request_error" }, status: 400 },
    })
    await prompt(harness.e2e, sessionID, "E2E_CMUX_FAIL")
    await waitForNotification(harness.log, "Cmux-Failure-E2E", "failure notification was not posted")

    const [notification] = await notificationsFor(harness.log, "Cmux-Failure-E2E")
    expect(notification?.["--body"]).toStartWith("Execution failed:")
    expect(notification?.["--body"]).toContain("E2E intentional failure")
    expect(await notificationsFor(harness.log, "Cmux-Failure-E2E")).toHaveLength(1)
  } finally {
    await harness.close()
  }
})

test.serial("reports a user interruption", async () => {
  const harness = lease(shared)
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Interrupt-E2E")
    const release = await hold(harness.e2e, sessionID, "E2E_CMUX_INTERRUPT", "INTERRUPT_OK")
    await waitFor(() => busy(harness.e2e, sessionID), "held turn did not start")
    await api(harness.e2e, `/api/session/${sessionID}/interrupt`, {})
    await waitForNotification(harness.log, "Cmux-Interrupt-E2E", "interrupt notification was not posted")
    expect((await notificationsFor(harness.log, "Cmux-Interrupt-E2E"))[0]?.["--body"]).toBe("Interrupted (user)")
    await release()
  } finally {
    await harness.close()
  }
})

test.serial("reports a forked child's turn separately from its parent", async () => {
  const harness = lease(shared)
  try {
    await clearNotifications(harness.log)
    const parent = await createSession(harness.e2e, "Cmux-Fork-Parent")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_FORK_PARENT", sequenceIndex: 0 },
      response: { content: "PARENT_OK" },
    })
    await prompt(harness.e2e, parent, "E2E_CMUX_FORK_PARENT")
    await waitForNotification(harness.log, "Cmux-Fork-Parent", "parent notification was not posted")

    const forked = await api<{ data: { id: string } }>(harness.e2e, `/api/session/${parent}/fork`, {})
    const child = forked.data.id
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_FORK_CHILD", sequenceIndex: 0 },
      response: { content: "CHILD_OK" },
    })
    await prompt(harness.e2e, child, "E2E_CMUX_FORK_CHILD")
    await waitFor(
      async () => (await readNotifications(harness.log)).length >= 2,
      "forked child notification was not posted",
    )
    expect(await readNotifications(harness.log)).toHaveLength(2)
  } finally {
    await harness.close()
  }
})

test.serial("does not add a notification for a compaction-only boundary", async () => {
  const harness = lease(shared)
  try {
    await clearNotifications(harness.log)
    await harness.e2e.runLargePrompt()
    await waitForNotification(
      harness.log,
      "OpenCode plugin compaction E2E",
      "compaction session notification was not posted",
      60_000,
    )
    expect(await notificationsFor(harness.log, "OpenCode plugin compaction E2E")).toHaveLength(1)
  } finally {
    await harness.close()
  }
})

test.serial("isolates notifications between two concurrent workspaces", async () => {
  const [left, right] = await Promise.all([
    createHarness({ workspace: "workspace-a" }),
    createHarness({ workspace: "workspace-b" }),
  ])
  try {
    await clearNotifications(left.log)
    await clearNotifications(right.log)

    const leftSession = await createSession(left.e2e, "Cmux-Workspace-A")
    left.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_A", sequenceIndex: 0 },
      response: { content: "A_OK" },
    })
    await prompt(left.e2e, leftSession, "E2E_CMUX_A")
    await waitForNotification(left.log, "Cmux-Workspace-A", "workspace A notification was not posted")
    expect(await readNotifications(right.log)).toHaveLength(0)

    const rightSession = await createSession(right.e2e, "Cmux-Workspace-B")
    right.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_B", sequenceIndex: 0 },
      response: { content: "B_OK" },
    })
    await prompt(right.e2e, rightSession, "E2E_CMUX_B")
    await waitForNotification(right.log, "Cmux-Workspace-B", "workspace B notification was not posted")

    const leftEntries = await readNotifications(left.log)
    const rightEntries = await readNotifications(right.log)
    expect(leftEntries).toHaveLength(1)
    expect(rightEntries).toHaveLength(1)
    expect(leftEntries[0]?.["--workspace"]).toBe("workspace-a")
    expect(rightEntries[0]?.["--workspace"]).toBe("workspace-b")
  } finally {
    await Promise.all([left.close(), right.close()])
  }
})

test.serial("does not replay an already delivered notification after a server restart", async () => {
  const harness = await createHarness({ workspace: "workspace-restart" })
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Restart-E2E")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_RESTART", sequenceIndex: 0 },
      response: { content: "RESTART_OK" },
    })
    await prompt(harness.e2e, sessionID, "E2E_CMUX_RESTART")
    await waitForNotification(harness.log, "Cmux-Restart-E2E", "notification was not posted before restart")
    await clearNotifications(harness.log)
    await harness.e2e.restart()
    expect(await readNotifications(harness.log)).toHaveLength(0)
  } finally {
    await harness.close()
  }
})

test.serial("targets a surface and omits the subtitle when configured", async () => {
  const harness = await createHarness({
    workspace: "workspace-surface",
    pluginOptions: {
      target: "surface",
      surface: "surface-e2e",
      includeSessionTitle: false,
      desktop: false,
    },
  })
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Surface-E2E")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_SURFACE", sequenceIndex: 0 },
      response: { content: "SURFACE_OK" },
    })
    await prompt(harness.e2e, sessionID, "E2E_CMUX_SURFACE")
    await waitFor(async () => (await readNotifications(harness.log)).length > 0, "surface notification was not posted")
    const [notification] = await readNotifications(harness.log)
    expect(notification?.["--workspace"]).toBe("workspace-surface")
    expect(notification?.["--surface"]).toBe("surface-e2e")
    expect(notification?.["--desktop"]).toBe("false")
    expect(notification?.["--subtitle"]).toBeUndefined()
  } finally {
    await harness.close()
  }
})

test.serial("honors disabled success and failure notifications", async () => {
  const harness = await createHarness({
    workspace: "workspace-disabled",
    pluginOptions: { notifyOnSuccess: false, notifyOnFailure: false },
  })
  try {
    await clearNotifications(harness.log)
    const success = await createSession(harness.e2e, "Cmux-Disabled-Success")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_DISABLED_OK", sequenceIndex: 0 },
      response: { content: "DISABLED_OK" },
    })
    await prompt(harness.e2e, success, "E2E_CMUX_DISABLED_OK")
    await waitFor(() => settled(harness.e2e, success), "success turn did not settle")

    const failure = await createSession(harness.e2e, "Cmux-Disabled-Failure")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_DISABLED_FAIL", sequenceIndex: 0 },
      response: { error: { message: "DISABLED_FAILURE", type: "invalid_request_error" }, status: 400 },
    })
    await prompt(harness.e2e, failure, "E2E_CMUX_DISABLED_FAIL")
    await waitFor(async () => {
      const info = await api<{ data: { outcome?: string } }>(harness.e2e, `/api/session/${failure}`)
      return info.data.outcome === "failed"
    }, "failure turn did not settle")
    expect(await readNotifications(harness.log)).toHaveLength(0)
  } finally {
    await harness.close()
  }
})

test.serial("can post success before background work drains when configured", async () => {
  const harness = await createHarness({
    workspace: "workspace-no-wait",
    pluginOptions: { waitForBackground: false },
  })
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-NoWait-E2E")
    const marker = path.join(harness.e2e.workspace, `cmux-nowait-${crypto.randomUUID()}.marker`)
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_NOWAIT", sequenceIndex: 0 },
      response: {
        toolCalls: [
          {
            id: "call_cmux_nowait",
            name: "shell",
            arguments: JSON.stringify({
              command: `i=0; while [ $i -lt 600 ]; do [ -f "${marker}" ] && break; sleep 0.05; i=$((i+1)); done; echo NOWAIT_DONE`,
              background: true,
            }),
          },
        ],
      },
    })
    harness.e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_cmux_nowait" }, response: { content: "NOWAIT_STARTED" } })
    await prompt(harness.e2e, sessionID, "E2E_CMUX_NOWAIT")
    await waitFor(async () => {
      const jobs = await api<{ data: Array<Record<string, any>> }>(
        harness.e2e,
        `/api/experimental/job${locationQuery(harness.e2e)}&sessionID=${sessionID}`,
      )
      return jobs.data.some((job) => job.kind === "shell" && job.status === "running")
    }, "background shell was not registered", 15_000)
    await waitForNotification(
      harness.log,
      "Cmux-NoWait-E2E",
      "success was not posted at the idle boundary",
    )
    await writeFile(marker, "ready")
  } finally {
    await harness.close()
  }
})

test.serial("notifies for subagent child sessions when enabled", async () => {
  const harness = await createHarness({
    workspace: "workspace-subagents",
    pluginOptions: { notifySubagents: true },
  })
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Subagents-E2E")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_SUBAGENTS", sequenceIndex: 0 },
      response: {
        toolCalls: [
          {
            id: "call_cmux_subagents",
            name: "subagent",
            arguments: JSON.stringify({
              agent: "cmux-child",
              description: "Cmux child",
              prompt: "E2E_CMUX_CHILD_ONLY",
            }),
          },
        ],
      },
    })
    harness.e2e.proxy.mock.prependFixture({ match: { toolCallId: "call_cmux_subagents" }, response: { content: "SUBAGENTS_STARTED" } })
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: /E2E_CMUX_CHILD_ONLY/ },
      response: { content: "CHILD_ONLY_DONE" },
    })
    await prompt(harness.e2e, sessionID, "E2E_CMUX_SUBAGENTS")
    await waitFor(
      async () => (await readNotifications(harness.log)).length >= 2,
      "parent and child notifications were not both posted",
      35_000,
    )
    expect(await readNotifications(harness.log)).toHaveLength(2)
  } finally {
    await harness.close()
  }
})

test.serial("omits the error text when includeError is false", async () => {
  const harness = await createHarness({
    workspace: "workspace-no-error",
    pluginOptions: { includeError: false },
  })
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-NoError-E2E")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_NO_ERROR", sequenceIndex: 0 },
      response: { error: { message: "SECRET_FAILURE_TEXT", type: "invalid_request_error" }, status: 400 },
    })
    await prompt(harness.e2e, sessionID, "E2E_CMUX_NO_ERROR")
    await waitForNotification(harness.log, "Cmux-NoError-E2E", "failure notification was not posted")
    const [notification] = await notificationsFor(harness.log, "Cmux-NoError-E2E")
    expect(notification?.["--body"]).toBe("Execution failed")
  } finally {
    await harness.close()
  }
})

test.serial("does not post outside cmux without an explicit workspace", async () => {
  const harness = await createHarness()
  try {
    await clearNotifications(harness.log)
    const sessionID = await createSession(harness.e2e, "Cmux-Outside-E2E")
    harness.e2e.proxy.mock.prependFixture({
      match: { userMessage: "E2E_CMUX_OUTSIDE", sequenceIndex: 0 },
      response: { content: "OUTSIDE_OK" },
    })
    await prompt(harness.e2e, sessionID, "E2E_CMUX_OUTSIDE")
    await waitFor(() => settled(harness.e2e, sessionID), "outside turn did not settle")
    expect(await readNotifications(harness.log)).toHaveLength(0)
  } finally {
    await harness.close()
  }
})
