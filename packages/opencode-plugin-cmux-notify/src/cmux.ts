import { execFile, spawn } from "node:child_process"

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

export type CmuxSessionTarget = {
  readonly workspace?: string
  readonly surface?: string
}

export type CmuxCurrentResult = {
  readonly code: number
  readonly stdout?: string
  readonly stderr?: string
}

export type CmuxCurrentRunner = (
  binary: string,
  args: readonly string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
) => Promise<CmuxCurrentResult>

/** Read one Session's real cmux placement from `cmux current --json`. */
export function parseCmuxCurrent(value: string, sessionID: string): CmuxSessionTarget | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return undefined
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.items)) return undefined
  for (const item of parsed.items) {
    if (!isRecord(item)) continue
    const agents = Array.isArray(item.agents) ? item.agents : []
    const matched = agents.some(
      (agent) =>
        isRecord(agent) &&
        agent.session_id === sessionID &&
        (agent.kind === undefined || agent.kind === "opencode"),
    )
    if (!matched) continue
    const projections = Array.isArray(item.projections) ? item.projections : []
    const projection = projections.find(
      (entry) => isRecord(entry) && (typeof entry.workspace_id === "string" || typeof entry.panel_id === "string"),
    )
    const workspace =
      isRecord(projection) && typeof projection.workspace_id === "string"
        ? projection.workspace_id.trim()
        : typeof item.workspace_id === "string"
          ? item.workspace_id.trim()
          : undefined
    const surface =
      isRecord(projection) && typeof projection.panel_id === "string"
        ? projection.panel_id.trim()
        : typeof item.durable_surface_id === "string"
          ? item.durable_surface_id.trim()
          : undefined
    if (!workspace && !surface) continue
    return {
      ...(workspace ? { workspace } : {}),
      ...(surface ? { surface } : {}),
    }
  }
  return undefined
}

export async function resolveCmuxSessionTarget(
  input: {
    readonly binary: string
    readonly sessionID: string
    readonly timeoutMs: number
    readonly env?: NodeJS.ProcessEnv
  },
  runner: CmuxCurrentRunner = runCmuxCurrent,
): Promise<CmuxSessionTarget | undefined> {
  let result: CmuxCurrentResult
  try {
    result = await runner(input.binary, ["current", "--json"], input.timeoutMs, input.env ?? process.env)
  } catch {
    return undefined
  }
  if (result.code !== 0 || typeof result.stdout !== "string") return undefined
  return parseCmuxCurrent(result.stdout, input.sessionID)
}

export function parseSelectedWorkspaces(value: string): readonly string[] | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return undefined
  }
  if (!Array.isArray(parsed)) return undefined
  const selected: string[] = []
  for (const item of parsed) {
    if (!isRecord(item)) continue
    if (typeof item.selected_workspace_id !== "string") continue
    const workspace = item.selected_workspace_id.trim()
    if (workspace) selected.push(workspace.toLowerCase())
  }
  return selected
}

/** Whether any cmux window currently displays the workspace; undefined when the query fails. */
export async function isWorkspaceDisplayed(
  input: {
    readonly binary: string
    readonly workspace: string
    readonly timeoutMs: number
    readonly env?: NodeJS.ProcessEnv
  },
  runner: CmuxCurrentRunner = runCmuxCurrent,
): Promise<boolean | undefined> {
  let result: CmuxCurrentResult
  try {
    result = await runner(input.binary, ["list-windows", "--json"], input.timeoutMs, input.env ?? process.env)
  } catch {
    return undefined
  }
  if (result.code !== 0 || typeof result.stdout !== "string") return undefined
  const selected = parseSelectedWorkspaces(result.stdout)
  if (selected === undefined) return undefined
  return selected.includes(input.workspace.trim().toLowerCase())
}

const runCmuxCurrent: CmuxCurrentRunner = (binary, args, timeoutMs, env) =>
  new Promise((resolve) => {
    execFile(
      binary,
      [...args],
      { timeout: timeoutMs, env, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({
          code: error === null ? 0 : -1,
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : error?.message,
        })
      },
    )
  })

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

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
