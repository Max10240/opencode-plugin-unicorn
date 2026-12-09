import { spawn } from "node:child_process"

export type CmuxNotifyInput = {
  readonly binary: string
  readonly title: string
  readonly subtitle?: string
  readonly body: string
  readonly workspace?: string
  readonly surface?: string
  readonly desktop: boolean
  readonly timeoutMs: number
  readonly env?: NodeJS.ProcessEnv
}

export type CmuxRunResult = {
  readonly code: number
  readonly stderr?: string
}

export type CmuxRunner = (binary: string, args: readonly string[], timeoutMs: number, env: NodeJS.ProcessEnv) => Promise<CmuxRunResult>

export function buildCmuxNotifyArgs(input: Omit<CmuxNotifyInput, "binary" | "timeoutMs" | "env">): string[] {
  const args = ["notify", "--title", clean(input.title, 120)]
  const subtitle = input.subtitle === undefined ? "" : clean(input.subtitle, 120)
  if (subtitle) args.push("--subtitle", subtitle)
  const body = clean(input.body, 900)
  if (body) args.push("--body", body)
  if (input.workspace !== undefined) args.push("--workspace", input.workspace)
  if (input.surface !== undefined) args.push("--surface", input.surface)
  args.push("--desktop", input.desktop ? "true" : "false")
  return args
}

export async function notifyCmux(input: CmuxNotifyInput, runner: CmuxRunner = runCmux): Promise<CmuxRunResult | undefined> {
  const args = buildCmuxNotifyArgs(input)
  try {
    return await runner(input.binary, args, input.timeoutMs, input.env ?? process.env)
  } catch (error) {
    return { code: -1, stderr: error instanceof Error ? error.message : String(error) }
  }
}

/** Strip control characters and collapse whitespace so a CLI notification stays one readable line. */
export function clean(value: string, max: number): string {
  const normalized = value
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (normalized.length <= max) return normalized
  return `${normalized.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

export function describe(result: CmuxRunResult | undefined): string {
  if (result === undefined) return "cmux notify was not started"
  if (result.code === 0) return ""
  const stderr = (result.stderr ?? "").trim()
  return stderr ? `cmux notify exited ${result.code}: ${stderr}` : `cmux notify exited ${result.code}`
}

const runCmux: CmuxRunner = (binary, args, timeoutMs, env) =>
  new Promise((resolve) => {
    let settled = false
    let stderr = ""
    const finish = (result: CmuxRunResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(binary, [...args], {
        env,
        stdio: ["ignore", "ignore", "pipe"],
        detached: true,
      })
    } catch (error) {
      resolve({ code: -1, stderr: error instanceof Error ? error.message : String(error) })
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM")
      } catch {}
      finish({ code: -1, stderr: "cmux notify timed out" })
    }, timeoutMs)
    timer.unref?.()
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4_096) stderr += chunk.toString()
    })
    child.once("error", (error) => finish({ code: -1, stderr: error.message }))
    child.once("close", (code) => finish({ code: code ?? -1, stderr }))
    child.unref()
  })
