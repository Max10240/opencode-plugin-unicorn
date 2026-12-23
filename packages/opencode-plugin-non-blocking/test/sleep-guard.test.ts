import { expect, test } from "bun:test"
import { isBashToolName, isSleepCommand, SLEEP_BLOCK_MESSAGE, SleepGuard } from "../src/sleep-guard.js"

test("matches a real sleep command with leading whitespace but not sleepy", () => {
  for (const command of ["sleep", "sleep 1", "  sleep 0", "\tsleep 5", "\n sleep 1; echo done", "sleep&&true", "sleep; true"]) {
    expect(isSleepCommand(command)).toBe(true)
  }
  for (const command of ["sleepy", "sleeping 1", "echo sleep 1", "true && sleep 1", "", "  ", 42, undefined, null]) {
    expect(isSleepCommand(command)).toBe(false)
  }
  expect(SLEEP_BLOCK_MESSAGE).toBe(
    "Don’t sleep or poll; if you have nothing else to do, briefly update the user and end your turn—you’ll resume automatically when the task finishes.",
  )
  expect(isBashToolName("shell")).toBe(true)
  expect(isBashToolName("bash")).toBe(true)
  expect(isBashToolName("read")).toBe(false)
})

test("allows the first sleep, rejects consecutive sleeps, and resets on non-sleep Bash", () => {
  const guard = new SleepGuard()
  expect(guard.before("shell", "s", { command: "sleep 1" })).toBe(false)
  expect(guard.before("shell", "s", { command: "  sleep 1" })).toBe(true)
  expect(guard.before("bash", "s", { command: "sleep 1" })).toBe(true)
  expect(guard.size).toBe(1)

  expect(guard.before("shell", "s", { command: "true" })).toBe(false)
  expect(guard.size).toBe(0)
  expect(guard.before("shell", "s", { command: "sleep 1" })).toBe(false)
  expect(guard.before("shell", "s", { command: "sleep 1" })).toBe(true)

  expect(guard.before("shell", "s", { command: "sleepy" })).toBe(false)
  expect(guard.before("shell", "s", { command: "sleep 1" })).toBe(false)
})

test("tracks sessions independently and ignores non-Bash tools and inputs", () => {
  const guard = new SleepGuard()
  expect(guard.before("shell", "a", { command: "sleep 1" })).toBe(false)
  expect(guard.before("shell", "a", { command: "sleep 1" })).toBe(true)
  expect(guard.before("shell", "b", { command: "sleep 1" })).toBe(false)
  expect(guard.before("read", "a", { command: "sleep 1" })).toBe(false)
  expect(guard.before("execute", "a", { command: "sleep 1" })).toBe(false)
  expect(guard.before("shell", "a", { command: "sleep 1" })).toBe(true)
  expect(guard.before("shell", "a", { command: undefined })).toBe(false)
  expect(guard.before("shell", "a", null)).toBe(false)
  expect(guard.before("shell", "", { command: "sleep 1" })).toBe(false)

  guard.forget("a")
  expect(guard.size).toBe(1)
  expect(guard.before("shell", "a", { command: "sleep 1" })).toBe(false)
  guard.clear()
  expect(guard.size).toBe(0)
})
