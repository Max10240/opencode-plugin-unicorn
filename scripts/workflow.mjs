import { createHash } from "node:crypto"
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { CHECK_CACHE_VERSION, cacheKey, checkCacheDirectory, checkRuntime, distHash, packageHash, pruneCache, readMarker, readTimings, snapshotRepository, writeMarker, writeTimings } from "./check-cache.mjs"
import { BUILD_MANIFEST, buildFingerprint, buildLevels, concurrency, mapLimit, treeFiles, workspacePackages } from "./workspace.mjs"
import { packWorkspace, verifyBuild } from "./test-artifacts.mjs"
import { runCommand, timed } from "./process.mjs"
import { acquireWorkspaceLock } from "./workspace-lock.mjs"

const repository = fileURLToPath(new URL("../", import.meta.url))
export { BUILD_MANIFEST } from "./workspace.mjs"

/**
 * Per-file concurrency limit for an E2E suite. Keep this policy here, not inline in the scheduler,
 * so the TUI-heavy suites that must run serially have precise regression coverage.
 */
/**
 * E2E file budget from machine load: a loaded host (load beyond the worker pool) keeps the
 * previous budget of 2, because raising it starves plugin activation (RPC waits time out);
 * a moderately loaded host gets half the pool, and an idle host gets up to 6.
 */
export function e2eBudget(load, pool, override) {
  if (override !== undefined) return Math.max(1, Number(override))
  const headroom = Math.min(4, Math.max(2, Math.floor(pool / 2)))
  const idle = Math.min(6, Math.max(headroom, pool - 2))
  return load > pool ? 2 : load > pool / 2 ? headroom : idle
}

export function e2eTestLimit(file) {
  // These TUI suites depend on terminal focus/command palette; serialize them to avoid input races.
  if (/opencode-plugin-(memories|notepad|recall)[/\\]test[/\\]tui-e2e\.test\.ts$/.test(file)) return 1
  if (file.endsWith("test/warm-tui-e2e.test.ts")) return 1
  // Each delayed-queue TUI test spawns its own tmux server; 4 at once can starve the
  // terminal/process table when other E2E suites run in parallel.
  if (/opencode-plugin-delayed-queue[/\\]test[/\\](?:tui-)?e2e\.test\.ts$/.test(file)) return Number(process.env.UNICORN_E2E_DELAYED_TESTS ?? 2)
  // Retry TUI drives shared tmux state; concurrency makes slash-command delivery flaky.
  if (/opencode-plugin-retry[/\\]test[/\\]tui-e2e\.test\.ts$/.test(file)) return Number(process.env.UNICORN_E2E_RETRY_TESTS ?? 1)
  if (/opencode-plugin-infinite-loop[/\\]test[/\\]e2e\.test\.ts$/.test(file)) return Number(process.env.UNICORN_E2E_LOOP_TESTS ?? 4)
  if (/opencode-plugin-infinite-loop[/\\]test[/\\]tui-e2e\.test\.ts$/.test(file)) return Number(process.env.UNICORN_E2E_LOOP_TUI_TESTS ?? 3)
  // Session-record TUI cases share tmux/server startup and are sensitive to parallel load.
  if (/opencode-plugin-session-record[/\\]test[/\\]tui(?:-all|-files)?-e2e\.test\.ts$/.test(file)) return Number(process.env.UNICORN_E2E_SESSION_RECORD_TESTS ?? 1)
  // Preview tests share a mock image server; concurrency corrupts fixture ordering.
  if (/opencode-plugin-image-gen[/\\]test[/\\]preview-e2e\.test\.ts$/.test(file)) return Number(process.env.UNICORN_E2E_PREVIEW_TESTS ?? 1)
  // These cases register integration IDs on a shared fixture; run them serially in one
  // process (limit 1 omits --concurrent) instead of relying on test() vs test.concurrent().
  if (/opencode-plugin-image-gen[/\\]test[/\\]auth-e2e\.test\.ts$/.test(file)) return Number(process.env.UNICORN_E2E_AUTH_TESTS ?? 1)
  // Real npm lifecycle runs are heavy; keep them serial like the packaged stage does.
  if (/test[/\\]version-lifecycle-e2e\.test\.ts$/.test(file)) return Number(process.env.UNICORN_E2E_LIFECYCLE_TESTS ?? 1)
  if (/test[/\\]rules-sync\.test\.ts$/.test(file)) return Number(process.env.UNICORN_E2E_RULES_TESTS ?? 4)
  if (/opencode-plugin-show-img[/\\]test[/\\]e2e\.test\.ts$/.test(file)) return Number(process.env.UNICORN_E2E_SHOW_TESTS ?? 2)
  if (/opencode-plugin-recomended-opencode-config[/\\]test[/\\]e2e\.test\.ts$/.test(file)) return Number(process.env.UNICORN_E2E_RECOMMENDED_TESTS ?? 4)
  // Match the basename only: an "auth-e2e" ancestor directory must not throttle unrelated suites.
  if (/(?:^|[-/\\])auth-e2e(?:[-.]|$)/.test(file.split(/[\\/]/).at(-1))) return Number(process.env.UNICORN_E2E_HEAVY_TESTS ?? process.env.UNICORN_E2E_AUTH_TESTS ?? 3)
  // This suite drives three real TUI processes against one shared server and plugin store per
  // case. Running its cases concurrently doubles that to six TUIs and the server's boot health
  // probe answers 503, killing a TUI ("TUI did not start"). Keep it serial like the other TUI suites.
  if (/test[/\\]multi-session-e2e\.test\.ts$/.test(file)) return 1
  return Number(process.env.UNICORN_E2E_WIDE_TESTS ?? 2)
}

/**
 * Scheduler weight for one E2E file within the budget. The TUI suites that e2eTestLimit
 * serializes within a file also run alone across files: at weight 1 a budget-6 pool admits
 * six server+TUI suites at once, and their 20-30 s pane/RPC waits starve past timeout
 * under the combined load (observed in warm-tui, retry, and notepad suites, all passing
 * solo). Reserving the whole budget keeps the "serial" policy true across files too.
 */
export function e2eJobWeight(file, budget) {
  if (/opencode-plugin-(?:memories|notepad|recall)[/\\]test[/\\]tui-e2e\.test\.ts$/.test(file)) return budget
  if (file.endsWith("test/warm-tui-e2e.test.ts")) return budget
  if (/opencode-plugin-retry[/\\]test[/\\]tui-e2e\.test\.ts$/.test(file)) return budget
  if (/opencode-plugin-session-record[/\\]test[/\\]tui(?:-all|-files)?-e2e\.test\.ts$/.test(file)) return budget
  if (/test[/\\]multi-session-e2e\.test\.ts$/.test(file)) return budget
  return Math.min(e2eTestLimit(file), budget)
}

async function typescriptVersion(root, packages) {
  for (const directory of [root, ...packages.map((item) => item.directory)]) {
    try {
      const manifest = JSON.parse(await readFile(path.join(directory, "node_modules", "typescript", "package.json"), "utf8"))
      if (typeof manifest.version === "string") return manifest.version
    } catch {}
  }
  return "unavailable"
}

export async function buildWorkspace(root, run = runCommand, { cache = false, snapshot, cacheRoot, environment = process.env, tscVersion = "unavailable", prepared = false } = {}) {
  if (!prepared) {
    await run(["bun", "run", "check:versions"], { cwd: root })
    await run(["bun", "run", "sync:rules"], { cwd: root })
  }
  const packages = await workspacePackages(root)
  const byName = new Map(packages.map((item) => [item.manifest.name, item]))
  const distHashes = new Map()
  const runtime = checkRuntime(environment)
  for (const level of buildLevels(packages)) {
    await mapLimit(level, concurrency, async (item) => {
      const name = item.manifest.name
      const dependencies = Object.keys({ ...item.manifest.dependencies, ...item.manifest.optionalDependencies }).filter((value) => byName.has(value))
      let key
      if (cache && snapshot) {
        key = cacheKey([
          CHECK_CACHE_VERSION, "build", snapshot.root, snapshot.lockHash, packageHash(snapshot, path.basename(item.directory), "build"),
          dependencies.map((dependency) => [dependency, distHashes.get(dependency)]), runtime.bun, tscVersion,
        ])
        const stored = await readMarker(cacheRoot, "build", key)
        const current = await distHash(item.directory)
        if (stored?.distHash && current && stored.distHash === current) {
          distHashes.set(name, current)
          return
        }
      }
      if (process.env.UNICORN_CACHE_DEBUG && cache) console.error(`[check] build rerun: ${name}`)
      await run(["bun", "run", "build"], { cwd: item.directory })
      const current = await distHash(item.directory)
      distHashes.set(name, current)
      if (key) await writeMarker(cacheRoot, "build", key, { distHash: current })
    })
  }
  return { packages, distHashes }
}

export function testGroup(file) {
  // Classify only on the path inside the test tree. Matching the full path misclassifies every
  // suite when an ancestor directory happens to contain an "e2e" token (for example a checkout
  // or worktree named "improve-e2e-performance"): unit suites then run as E2E, one process per
  // file, and the everyday check silently skips them.
  const parts = file.split(/[\\/]/)
  const base = parts[parts.length - 1]
  const testIndex = parts.lastIndexOf("test")
  const insideTest = testIndex >= 0 ? parts.slice(testIndex + 1).join("/") : base
  if (testIndex >= 0 && parts[testIndex + 1] === "tui") return "render"
  if (base === "e2e-environment.test.ts") return "unit"
  // Packaged tarball validation is a build artifact check, not plugin behavior in OpenCode.
  if (/packaged-e2e\.test\.ts$/.test(base)) return "packaged"
  if (base === "rules-sync.test.ts" || /(?:^|[-./\\])e2e(?:[-./]|$)/.test(insideTest)) return "e2e"
  return "unit"
}

export function isTestFile(file) {
  return /[._](?:test|spec)\.[cm]?[jt]sx?$/.test(file)
}

export async function testSuites(root) {
  const directories = [path.join(root, "test"), ...(await workspacePackages(root)).filter((item) => item.manifest.scripts?.test).map((item) => path.join(item.directory, "test"))]
  const groups = { unit: [], e2e: [], render: [], packaged: [], isolated: [] }
  // Tests that replace global fetch must run in their own process: the AI SDK caches its fetch
  // layer, so a sibling unit test's mock can leak into them and vice versa.
  const isolated = (file) => path.basename(file) === "auth-sdk.test.ts"
  for (const directory of directories) {
    const files = (await treeFiles(directory, new Set(["node_modules", "dist", "coverage"]))).filter(isTestFile)
    for (const kind of Object.keys(groups)) {
      const selected = files.filter((file) =>
        kind === "isolated" ? isolated(file) : testGroup(file) === kind && !isolated(file))
      if (selected.length) groups[kind].push(selected)
    }
  }
  return groups
}

const LOCKED_MODES = new Set(["build", "packaged", "e2e", "e2e-changed", "test", "check"])

export async function executeWorkflow(mode, options = {}) {
  const root = options.root ?? repository
  // Unit/render/typecheck only read sources. Everything that reads or rewrites build output is
  // serialized across sessions in the same checkout, because a build removes dist before
  // recreating it and readers would otherwise observe missing workspace packages.
  if (path.resolve(root) !== path.resolve(repository) || !LOCKED_MODES.has(mode)) return runWorkflow(mode, options)
  const release = await acquireWorkspaceLock({ root, label: `${mode} ${process.pid}` })
  const previousLock = process.env.UNICORN_WORKSPACE_LOCK
  process.env.UNICORN_WORKSPACE_LOCK = "held"
  try {
    return await runWorkflow(mode, options)
  } finally {
    if (previousLock === undefined) delete process.env.UNICORN_WORKSPACE_LOCK
    else process.env.UNICORN_WORKSPACE_LOCK = previousLock
    await release()
  }
}

async function runWorkflow(mode, { root = repository, run = runCommand, fresh = false, pack = packWorkspace, cache = !fresh, cacheRoot = checkCacheDirectory(), e2eFilter } = {}) {
  if (!["build", "typecheck", "test", "unit", "e2e", "packaged", "quick", "check", "e2e-changed"].includes(mode)) throw new Error(`Unknown workflow: ${mode}`)
  const started = performance.now()
  const environment = { ...process.env }
  delete environment[BUILD_MANIFEST]
  delete environment.UNICORN_TEST_FRESH_INSTALL
  if (mode === "build") return timed("build", () => buildWorkspace(root, run))
  const suites = await testSuites(root)
  // `test:e2e:changed` passes the selected files through this env var so scheduling stays
  // identical to the full gate (same budget, concurrency and priority policy).
  const filtered = e2eFilter ?? process.env.UNICORN_E2E_FILES?.split("\n").filter(Boolean)
  const e2eFiles = filtered ? suites.e2e.flat().filter((file) => filtered.includes(file)) : suites.e2e.flat()
  const cacheEnabled = cache && !fresh
  await run(["bun", "run", "check:versions"], { cwd: root })
  await run(["bun", "run", "sync:rules"], { cwd: root })
  const packages = await workspacePackages(root)
  const packageByName = new Map(packages.map((item) => [item.manifest.name, item]))
  const snapshot = cacheEnabled || mode !== "build" ? await snapshotRepository(root, packages) : undefined
  const runtime = checkRuntime(environment)
  const tscVersion = await typescriptVersion(root, packages)
  await pruneCache(cacheRoot).catch(() => {})
  let distHashes = new Map()
  await mapLimit(packages, concurrency, async (item) => { distHashes.set(item.manifest.name, await distHash(item.directory)) })

  const timings = cacheEnabled ? await readTimings(cacheRoot, "e2e") : {}
  const e2eStarted = performance.now()
  const e2e = (files, fileLimit, testLimit) => mapLimit(files, fileLimit, async (file) => {
    const limit = typeof testLimit === "function" ? testLimit(file) : testLimit
    const began = performance.now()
    if (process.env.UNICORN_CACHE_DEBUG) console.error(`[check] e2e start ${((began - e2eStarted) / 1000).toFixed(2)}s ${path.relative(root, file)} weight=${limit}`)
    await run([
      "bun", "test", ...(limit > 1 ? ["--concurrent", `--max-concurrency=${limit}`] : []), "--timeout=60000", file,
    ], { cwd: root, env: environment })
    const elapsed = (performance.now() - began) / 1000
    if (cacheEnabled) timings[path.relative(root, file)] = elapsed
    if (process.env.UNICORN_CACHE_DEBUG) console.error(`[check] e2e ${elapsed.toFixed(2)}s ${path.relative(root, file)} limit=${limit} at=${((performance.now() - e2eStarted) / 1000).toFixed(2)}s`)
  })

  const test = (kind) => timed(kind, async () => {
    if (kind === "e2e") {
      // Warm TUI drives a shared server with real tmux input; keep it serial to avoid flakes
      // under parallel E2E load. It is scheduled first and reserves the whole budget
      // (see e2eJobWeight), so no other suite runs alongside it.
      const shared = (file) => file.endsWith("test/warm-tui-e2e.test.ts")
      const selected = e2eFiles
      if (selected.length === 0) return
      const testLimit = e2eTestLimit
      // Start the files with the longest sequential work first. Ordering by the recorded wall time
      // is unstable because a loaded run inflates whichever files ran under contention; these
      // relative ranks only decide which files enter the first budget window.
      const priority = (file) => {
        if (shared(file)) return 10_000
        if (/opencode-plugin-delayed-queue[/\\]test[/\\]tui-e2e\.test\.ts$/.test(file)) return 900
        if (/opencode-plugin-infinite-loop[/\\]test[/\\]e2e\.test\.ts$/.test(file)) return 800
        if (/opencode-plugin-retry[/\\]test[/\\]tui-e2e\.test\.ts$/.test(file)) return 700
        if (/opencode-plugin-delayed-queue[/\\]test[/\\]e2e\.test\.ts$/.test(file)) return 600
        if (/opencode-plugin-image-gen[/\\]test[/\\]preview-e2e\.test\.ts$/.test(file)) return 500
        if (/opencode-plugin-recomended-opencode-config[/\\]test[/\\]e2e\.test\.ts$/.test(file)) return 400
        if (/test[/\\]rules-sync\.test\.ts$/.test(file)) return 300
        if (/opencode-plugin-send-message-across-sessions[/\\]test[/\\]cross-session-e2e\.test\.ts$/.test(file)) return 200
        if (/opencode-plugin-image-gen[/\\]test[/\\]auth-e2e\.test\.ts$/.test(file)) return 100
        return 0
      }
      // A fixed budget of 2 leaves most cores idle during the long tail of server/TUI suites;
      // a budget near the core count oversubscribes and makes every file ~1.5x slower.
      const averages = os.loadavg?.() ?? [0, 0, 0]
      const load = Math.max(averages[0], averages[1])
      const budget = e2eBudget(load, concurrency, process.env.UNICORN_E2E_BUDGET)
      const jobs = selected
        .map((file) => {
          const limit = testLimit(file)
          const duration = timings[path.relative(root, file)] ?? 0
          return { file, limit, weight: e2eJobWeight(file, budget), priority: priority(file), duration }
        })
        // Longest-processing-time first once timings exist, so the longest suite cannot become
        // the tail. Ordering only affects makespan, never correctness. Files without a recorded
        // timing use their static priority as a duration estimate (priority/100 seconds), so a
        // newly added heavy suite is not deferred to the tail; with no timings at all this is
        // exactly the previous priority order. The shared warm-TUI suite always stays first.
        .sort((left, right) => {
          const sharedOrder = Number(right.priority >= 10_000) - Number(left.priority >= 10_000)
          if (sharedOrder) return sharedOrder
          const estimate = (job) => job.duration > 0 ? job.duration : job.priority / 100
          if (estimate(left) !== estimate(right)) return estimate(right) - estimate(left)
          return right.priority - left.priority
        })
      const schedule = async (queue, limit) => {
        const pending = [...queue]
        let used = 0
        let failed = false
        let failure
        const active = new Set()
        await new Promise((resolve, reject) => {
          const pump = () => {
            while (!failed) {
              const index = pending.findIndex((job) => used + job.weight <= limit)
              if (index === -1) break
              const [job] = pending.splice(index, 1)
              used += job.weight
              const running = e2e([job.file], 1, job.limit).then(() => {}, (error) => {
                failed = true
                failure ??= error
              })
              active.add(running)
              running.finally(() => {
                used -= job.weight
                active.delete(running)
                pump()
              })
            }
            if (active.size === 0 && (failed || pending.length === 0)) {
              if (failure) reject(failure)
              else resolve()
            }
          }
          pump()
        })
      }
      await schedule(jobs, budget)
      if (cacheEnabled) await writeTimings(cacheRoot, "e2e", timings)
      return
    }
    const groups = suites[kind]
    await mapLimit(groups, concurrency, async (files) => {
      const cwd = kind === "render" ? path.dirname(path.dirname(files[0])) : root
      await run([
        "bun", "test", ...(kind === "render" ? ["--conditions=browser", "--preload", "@opentui/solid/preload"] : []), ...files,
      ], {
        cwd,
        env: kind === "packaged" && fresh ? { ...environment, UNICORN_TEST_FRESH_INSTALL: "1" } : environment,
      })
    })
  })

  if (mode === "unit") {
    await test("unit"); await test("isolated"); await test("render")
    console.log(`[check] total: ${((performance.now() - started) / 1000).toFixed(2)}s`)
    return
  }
  if (mode === "e2e-changed") {
    // Selection was computed by scripts/e2e-changed.mjs and passed via UNICORN_E2E_FILES.
    // Run only E2E in-process so the same build lease and scheduler are used as `test:e2e`.
    if (e2eFiles.length === 0) {
      console.log("[e2e-changed] no suites selected")
      return
    }
    await test("e2e")
    console.log(`[e2e-changed] ${e2eFiles.length} suite(s) passed`)
    return
  }

  const typecheck = async () => {
    if (!cacheEnabled) {
      return timed("typecheck", () => mapLimit(packages, concurrency, (item) => run(["bun", "run", "typecheck"], { cwd: item.directory, env: environment })))
    }
    const pending = []
    for (const item of packages) {
      const dependencies = Object.keys({ ...item.manifest.dependencies, ...item.manifest.optionalDependencies }).filter((name) => packageByName.has(name))
      const key = cacheKey([
        CHECK_CACHE_VERSION, "typecheck", snapshot.root, snapshot.lockHash, packageHash(snapshot, path.basename(item.directory), "all"),
        dependencies.map((name) => [name, packageHash(snapshot, path.basename(packageByName.get(name).directory), "source"), distHashes.get(name)]), runtime.bun, tscVersion,
      ])
      if (await readMarker(cacheRoot, "typecheck", key)) continue
      pending.push({ item, key })
    }
    if (pending.length === 0) return timed("typecheck", async () => {})
    return timed("typecheck", () => mapLimit(pending, concurrency, async ({ item, key }) => {
      await run(["bun", "run", "typecheck"], { cwd: item.directory, env: environment })
      await writeMarker(cacheRoot, "typecheck", key, { directory: item.directory })
    }))
  }
  const built = await timed("build", () => buildWorkspace(root, run, { cache: cacheEnabled, snapshot, cacheRoot, environment, tscVersion, prepared: true }))
  distHashes = built.distHashes
  const temporary = await mkdtemp(path.join(os.tmpdir(), "unicorn-test-build-"))
  try {
    environment[BUILD_MANIFEST] = path.join(temporary, "build.json")
    const lease = { root, fingerprint: await buildFingerprint(root) }
    const writeLease = async () => {
      const target = environment[BUILD_MANIFEST]
      const file = `${target}.${process.pid}.tmp`
      await writeFile(file, JSON.stringify(lease), { mode: 0o600 })
      await rename(file, target)
    }
    await writeLease()
    const packaged = async () => {
      await timed("packaged", async () => {
        const archives = await timed("pack", () => pack(path.join(temporary, "artifacts"), {
          root, run, env: environment, cache: cacheEnabled, cacheRoot, snapshot, distHashes,
        }))
        lease.archives = await Promise.all(archives.map(async (item) => ({ ...item, digest: createHash("sha256").update(await readFile(item.file)).digest("hex") })))
        await writeLease()
        await mapLimit(suites.packaged, concurrency, async (files) => {
          await run(["bun", "test", ...files], {
            cwd: root,
            env: {
              ...environment,
              ...(fresh ? { UNICORN_TEST_FRESH_INSTALL: "1" } : {}),
            },
          })
        })
      })
    }
    if (mode === "check") {
      if (fresh) {
        // typecheck/render/isolated never touch the shared build lease, so they can overlap;
        // unit, packaged and e2e all read/write that lease and must stay serial. E2E also
        // thrashes tmux/processes, so overlapping it makes it slower, not faster.
        const results = await Promise.allSettled([typecheck(), test("render"), test("isolated")])
        const failure = results.find((result) => result.status === "rejected")
        if (failure) throw failure.reason
        await test("unit")
        await packaged()
        await test("e2e")
      } else {
        // Everyday gate: fast feedback only. The slow real-server/TUI suites run in
        // `test:e2e`; the release gate (`--fresh`) still runs every stage.
        const results = await Promise.allSettled([typecheck(), test("unit"), test("isolated"), test("render"), packaged()])
        const failure = results.find((result) => result.status === "rejected")
        if (failure) throw failure.reason
      }
    } else if (mode === "typecheck") {
      await typecheck()
    } else if (mode === "test") {
      await test("unit")
      await test("isolated")
      await test("render")
      await test("e2e")
    } else if (mode === "unit" || mode === "quick") {
      await test("unit")
      await test("isolated")
      await test("render")
      if (mode === "quick") await typecheck()
    } else if (mode === "e2e") {
      await test("e2e")
    } else if (mode === "packaged") {
      await packaged()
    }
    await verifyBuild(root, lease)
    return lease
  } finally {
    await rm(temporary, { recursive: true, force: true })
    console.log(`[check] total: ${((performance.now() - started) / 1000).toFixed(2)}s`)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const mode = process.argv[2] ?? "check"
    const fresh = process.argv.includes("--fresh")
    await executeWorkflow(mode, { fresh })
  }
  catch (error) { console.error(error); process.exitCode = 1 }
}
