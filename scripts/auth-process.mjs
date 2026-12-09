import { randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import { appendFileSync, chmodSync, mkdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g
const AUTH_URL = /https:\/\/www\.npmjs\.com\/(?:auth|login)[^\s"'<>]*/g
const AUTH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const EXIT_MARKER = /__AUTH_EXIT__\s+(-?\d+)/
const DEFAULT_AUTH_TIMEOUT_MS = 5 * 60_000 + 30_000
const AUTH_EXPIRY_WARNING_MS = 60_000
// npm expires a publish approval (/auth/cli/<id>) in about a minute; only the login link lives longer.
const PUBLISH_AUTH_TTL_MS = positiveNumber(process.env.RELEASE_PUBLISH_AUTH_TTL_MS, 60_000)

function positiveNumber(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

const AUTH_TIMEOUT_MS = positiveNumber(process.env.RELEASE_AUTH_TIMEOUT_MS, DEFAULT_AUTH_TIMEOUT_MS)

export function stripAnsi(text) {
  return text.replace(ANSI, "")
}

export function extractAuthUrls(text) {
  return [...stripAnsi(text).matchAll(AUTH_URL)].map((match) => match[0].replace(/[),.;]+$/, ""))
}

/**
 * npm's publish OTP link carries the challenge id in `/auth/cli/<id>`. The
 * matching status endpoint is the registry's done URL, the same one npm polls:
 * 200 = approved, 202 = pending, 404/410 = expired or consumed.
 *
 * `npm login` prints `/login?next=/login/cli/<id>` instead; that id is a login
 * session, not a done authId, so there is no derivable status endpoint. Login
 * links rely on the local expiry window.
 */
export function authChallenge(url, registry = "https://registry.npmjs.org/") {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  const direct = /^\/auth\/cli\/([^/]+)\/?$/.exec(parsed.pathname)
  const id = direct?.[1]
  if (id === undefined || !AUTH_ID.test(id)) return undefined
  return {
    id,
    doneUrl: `${registry.replace(/\/+$/, "")}/-/v1/done?authId=${encodeURIComponent(id)}`,
  }
}

export function expectCommand(args) {
  const script = fileURLToPath(new URL("./auth-expect.tcl", import.meta.url))
  const environment = { AUTH_ARGC: String(args.length) }
  args.forEach((value, index) => { environment[`AUTH_ARG_${index}`] = value })
  return { command: "expect", args: [script], environment }
}

function authMessage(url, expiresAt) {
  return [
    "",
    "[release] Verification required. Open this URL and complete authentication:",
    "",
    `  ${url}`,
    "",
    ...(expiresAt === undefined ? [] : [`[release] This link expires at ${expiresAt}.`]),
    "[release] The command continues automatically after verification.",
    "",
  ].join("\n")
}

function appendAuthEvent(file, event) {
  if (!file) return false
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    appendFileSync(file, `${JSON.stringify(event)}\n`, { mode: 0o600 })
    try { chmodSync(file, 0o600) } catch {}
    return true
  } catch {
    return false
  }
}

/**
 * Runs an npm command through expect so npm gets a pseudo-terminal and can emit
 * its web-auth URL. Every URL is printed once; the command continues after the
 * user completes verification in the browser.
 *
 * When authEventFile is set, URLs are also appended as JSON lines so a detached
 * release supervisor can pause the foreground command and resume it later.
 */
export function runWithAuthLinks(args, {
  cwd,
  env = process.env,
  log = (...values) => console.error(...values),
  timeoutMs = 15 * 60_000,
  authTimeoutMs = AUTH_TIMEOUT_MS,
  now = Date.now,
  spawnImpl = spawn,
  authEventFile,
} = {}) {
  return new Promise((resolve, reject) => {
    const invocation = expectCommand(args)
    const challenge = randomUUID()
    let child
    let fallback
    let output = ""
    let settled = false
    let resolved = false
    let announced = false
    let approvalCarry = ""
    const seen = new Set()
    const approvedUrls = new Set()
    const monitors = new Set()
    const expiryTimers = new Set()

    const record = (event) => appendAuthEvent(authEventFile, { challenge, ...event, at: new Date().toISOString() })
    const settle = () => {
      if (resolved) return
      resolved = true
      record({ type: "resolved" })
    }

    const killChild = () => {
      const target = fallback ?? child
      if (!target) return
      try { target.kill?.("SIGTERM") } catch {}
      const timer = setTimeout(() => {
        try { target.kill?.("SIGKILL") } catch {}
      }, 2_000)
      timer.unref?.()
    }

    const failAuth = (url, reason) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      for (const handle of expiryTimers) clearTimeout(handle)
      expiryTimers.clear()
      for (const monitor of monitors) monitor.closed = true
      record({ type: "expired", url, reason })
      settle()
      killChild()
      const detail = reason === "timeout"
        ? "the browser verification window expired"
        : reason === "network"
          ? "the npm registry could not confirm the verification status"
          : "the browser verification link expired or was rejected"
      reject(new Error(`${args.join(" ")} failed: ${detail} (${url}). Rerun the release command to get a new link.`))
    }

    // npm polls the registry's /-/v1/done endpoint itself, and that response is one-shot: the
    // first 200 consumes the approval. Never poll it here or we steal the credential npm needs
    // and its publish dies with a 404. Only track the local expiry window and let the child
    // report the actual result.
    const trackAuth = (url, timeoutMs) => {
      const monitor = { url, deadline: now() + timeoutMs, closed: false }
      monitors.add(monitor)
      if (timeoutMs > AUTH_EXPIRY_WARNING_MS) {
        const warnTimer = setTimeout(() => {
          expiryTimers.delete(warnTimer)
          if (!settled && !monitor.closed) log(`[release] Authentication link expires in ${Math.ceil(AUTH_EXPIRY_WARNING_MS / 1000)}s: ${url}`)
        }, Math.max(0, timeoutMs - AUTH_EXPIRY_WARNING_MS))
        warnTimer.unref?.()
        expiryTimers.add(warnTimer)
      }
      const expiryTimer = setTimeout(() => {
        expiryTimers.delete(expiryTimer)
        if (!settled && !monitor.closed) failAuth(url, "timeout")
      }, timeoutMs)
      expiryTimer.unref?.()
      expiryTimers.add(expiryTimer)
    }

    const finish = (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      for (const handle of expiryTimers) clearTimeout(handle)
      expiryTimers.clear()
      for (const monitor of monitors) monitor.closed = true
      const marked = EXIT_MARKER.exec(stripAnsi(output))
      const status = marked ? Number(marked[1]) : code
      if (status === 0) {
        for (const url of seen) if (!approvedUrls.has(url)) record({ type: "approved", url })
        settle()
        resolve(output)
      } else {
        settle()
        reject(new Error(`${args.join(" ")} failed (${signal ?? status})\n${stripAnsi(output).slice(-4_000)}`))
      }
    }

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      for (const handle of expiryTimers) clearTimeout(handle)
      expiryTimers.clear()
      for (const monitor of monitors) monitor.closed = true
      settle()
      killChild()
      reject(new Error(`${args.join(" ")} timed out waiting for authentication`))
    }, timeoutMs)

    const handle = (chunk) => {
      const text = stripAnsi(chunk.toString())
      const combined = `${output}${text}`
      for (const url of extractAuthUrls(combined)) {
        if (seen.has(url)) continue
        seen.add(url)
        // Publish approvals expire server-side in about a minute; keep advertising that short
        // window so the operator does not wait too long. Do not arm a local deadline for them:
        // npm prints "Publishing to" before the approval link and deduplicates it, so the
        // deadline can never be cleared reliably and would kill uploads that start after a
        // timely approval. npm aborts by itself when the link expires.
        const publishAuth = /\/auth\/cli\//.test(url)
        const expiryMs = publishAuth ? Math.min(authTimeoutMs, PUBLISH_AUTH_TTL_MS) : authTimeoutMs
        const expiresAt = new Date(now() + expiryMs).toISOString()
        const recorded = record({ type: "auth", url, expiresAt })
        if (!publishAuth) trackAuth(url, expiryMs)
        if (authEventFile && recorded) {
          if (!announced) {
            log("[release] Browser authentication required. Complete it in the browser; the release will continue in the background.")
            announced = true
          }
        } else {
          log(authMessage(url, expiresAt))
        }
      }
      output = combined.slice(-16_000)
      // npm reports the token exchange at verbose level right after the browser approves the
      // link, before the first upload finishes. Record it so the active resume can return.
      // Keep a short carry so the marker is still found when the PTY splits it across chunks.
      const approvalScan = approvalCarry + text
      if (authEventFile && /web auth done-check finished/.test(approvalScan) && seen.size > 0) {
        const url = [...seen].at(-1)
        if (url && !approvedUrls.has(url)) {
          approvedUrls.add(url)
          record({ type: "approved", url })
        }
        approvalCarry = ""
      } else {
        approvalCarry = approvalScan.slice(-64)
      }
      if (seen.size > 0 && /npm notice Publishing to|Publishing to https?:\/\//.test(text)) {
        for (const monitor of monitors) monitor.closed = true
        for (const handle of expiryTimers) clearTimeout(handle)
        expiryTimers.clear()
      }
    }

    try {
      child = spawnImpl(invocation.command, invocation.args, {
        cwd,
        env: {
          ...env,
          ...invocation.environment,
          npm_config_progress: "false",
          npm_config_loglevel: "verbose",
          NPM_CONFIG_LOGLEVEL: "verbose",
          NO_COLOR: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      })
    } catch (error) {
      settled = true
      clearTimeout(timer)
      settle()
      reject(error)
      return
    }

    child.stdout?.on("data", handle)
    child.stderr?.on("data", handle)
    child.once("error", (error) => {
      if (settled || fallback) return
      if (error.code !== "ENOENT") {
        settled = true
        clearTimeout(timer)
        settle()
        reject(error)
        return
      }
      try {
        fallback = spawnImpl(args[0], args.slice(1), { cwd, env, stdio: "inherit" })
      } catch (next) {
        settled = true
        clearTimeout(timer)
        settle()
        reject(next)
        return
      }
      fallback.once("close", (code, signal) => finish(code, signal))
      fallback.once("error", (next) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        settle()
        reject(next)
      })
    })
    child.once("close", (code, signal) => {
      if (!fallback) finish(code, signal)
    })
  })
}

export async function ensureNpmLogin({
  registry,
  run,
  authRun,
  log = (...values) => console.error(...values),
} = {}) {
  try {
    await run(["npm", "whoami", `--registry=${registry}`], { capture: true })
    return false
  } catch {
    log("[release] npm login required")
    await authRun(["npm", "login", "--auth-type=web", `--registry=${registry}`])
    return true
  }
}
