import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  authExpiredInstruction,
  authInstruction,
  authWaitingInstruction,
  buildResumeCommand,
  createSession,
  loadSession,
  parseResumeArgs,
  pendingAuthEvent,
  readDone,
  removeSession,
  watchSession,
} from "../scripts/release-session.mjs"

async function waitFor(check: () => boolean, message: string, timeout = 2_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
  throw new Error(message)
}

test("instructs the agent to run the blocking resume command immediately", () => {
  const command = "npm run release -- --release-type=local-publish --resume 123e4567-e89b-42d3-a456-426614174000"
  const instruction = authInstruction("https://www.npmjs.com/auth/cli/one", command)
  expect(instruction).toContain("run this resume command immediately")
  expect(instruction).toContain("no reply is needed")
  expect(instruction).toContain(command)
  expect(instruction).not.toContain("Please run")
  const waiting = authWaitingInstruction("https://www.npmjs.com/auth/cli/two")
  expect(waiting).toContain("continues automatically")
  expect(waiting).not.toContain("--resume")
  const expired = authExpiredInstruction("https://www.npmjs.com/auth/cli/three", "expired")
  expect(expired).toContain("Authentication failed")
  expect(expired).toContain("Rerun the release command")
})

test("builds a resume command from the original release arguments", () => {
  const args = ["--release-type=local-publish", "--version=minor", "--registry=https://registry.npmjs.org/"]
  expect(parseResumeArgs([...args, "--resume", "123e4567-e89b-42d3-a456-426614174000"]).resume)
    .toBe("123e4567-e89b-42d3-a456-426614174000")
  expect(buildResumeCommand(args, "123e4567-e89b-42d3-a456-426614174000")).toBe(
    "npm run release -- --release-type=local-publish --version=minor --registry=https://registry.npmjs.org/ --resume 123e4567-e89b-42d3-a456-426614174000",
  )
  expect(buildResumeCommand(["--registry=https://example.test/?a=1&b=2"], "123e4567-e89b-42d3-a456-426614174000"))
    .toContain("'--registry=https://example.test/?a=1&b=2'")
})

test("ignores authorization links that have already been resolved", () => {
  const events = [
    { type: "auth", challenge: "one", url: "https://www.npmjs.com/auth/cli/one" },
    { type: "resolved", challenge: "one" },
    { type: "auth", challenge: "two", url: "https://www.npmjs.com/auth/cli/two" },
  ]
  expect(pendingAuthEvent(events, [])?.challenge).toBe("two")
  expect(pendingAuthEvent(events, ["two"])).toBeUndefined()
})

test("treats expired and approved links as closed", () => {
  for (const type of ["expired", "approved"] as const) {
    const events = [
      { type: "auth", challenge: "one", url: "https://www.npmjs.com/auth/cli/one" },
      { type, challenge: "one" },
    ]
    expect(pendingAuthEvent(events, [])).toBeUndefined()
  }
})

test("blocks across auth links while resuming until the detached release completes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "release-session-"))
  const sessionRoot = path.join(root, "sessions")
  await mkdir(sessionRoot, { recursive: true })
  const script = path.join(root, "fake-release.mjs")
  await writeFile(script, [
    'import { appendFileSync, existsSync, writeFileSync } from "node:fs"',
    'import path from "node:path"',
    'const directory = process.env.RELEASE_SESSION_DIR',
    'const events = process.env.RELEASE_AUTH_EVENT_FILE',
    'const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))',
    'console.log("fake release starting")',
    'appendFileSync(events, JSON.stringify({ type: "auth", challenge: "one", url: "https://www.npmjs.com/auth/cli/one" }) + "\\n")',
    'while (!existsSync(path.join(directory, "authorized-one"))) await sleep(20)',
    'appendFileSync(events, JSON.stringify({ type: "resolved", challenge: "one" }) + "\\n")',
    'appendFileSync(events, JSON.stringify({ type: "auth", challenge: "two", url: "https://www.npmjs.com/auth/cli/two" }) + "\\n")',
    'while (!existsSync(path.join(directory, "authorized-two"))) await sleep(20)',
    'appendFileSync(events, JSON.stringify({ type: "resolved", challenge: "two" }) + "\\n")',
    'writeFileSync(path.join(directory, "done.json"), JSON.stringify({ code: 0, result: { ok: true } }))',
  ].join("\n"))

  const session = createSession({
    args: ["--release-type=local-publish"],
    cwd: root,
    command: process.execPath,
    commandArgs: [script],
    root: sessionRoot,
  })
  let output = ""
  const write = (text: string) => { output += text }
  try {
    const first = await watchSession(session, { write, relayOutput: true, pollMs: 20 })
    expect(first).toMatchObject({ type: "auth", url: "https://www.npmjs.com/auth/cli/one" })
    expect(output).toContain("fake release starting")
    expect(output).toContain("--resume")
    expect(output).toContain("run this resume command immediately")

    let settled = false
    const donePromise = watchSession(session, { write, relayOutput: true, pollMs: 20, continueOnAuth: true }).then((value) => {
      settled = true
      return value
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(settled).toBe(false)

    await writeFile(path.join(session.directory, "authorized-one"), "")
    await waitFor(() => output.includes("https://www.npmjs.com/auth/cli/two"), "second auth URL was not printed")
    expect(output).toContain("continues automatically")
    expect(output).not.toContain("Please run")
    expect(settled).toBe(false)

    await writeFile(path.join(session.directory, "authorized-two"), "")
    const done = await donePromise
    expect(done).toMatchObject({ type: "done", code: 0, result: { ok: true } })
    expect(loadSession(session.id, { root: sessionRoot })).toMatchObject({
      status: "completed",
      reportedChallenges: ["one", "two"],
    })
    expect(removeSession(session)).toBe(true)
    expect(existsSync(session.directory)).toBe(false)
  } finally {
    if (existsSync(session.directory) && !readDone(session) && Number.isInteger(session.pid)) {
      try { process.kill(-session.pid, "SIGTERM") } catch { try { process.kill(session.pid, "SIGTERM") } catch {} }
    }
    await rm(root, { recursive: true, force: true })
  }
})
