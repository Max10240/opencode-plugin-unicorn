import { execFileSync } from "node:child_process"
import { rmSync } from "node:fs"
import solidPlugin from "@opentui/solid/bun-plugin"
import { withWorkspaceLock } from "../../scripts/workspace-lock.mjs"

const directory = new URL(".", import.meta.url).pathname
await withWorkspaceLock(async () => {
  rmSync(`${directory}dist`, { recursive: true, force: true })
  execFileSync("bun", ["x", "tsc", "-p", "tsconfig.build.json"], { cwd: directory, stdio: "inherit" })
  const result = await Bun.build({
    entrypoints: ["./tui.tsx", "./src/tui.tsx", "./src/index.ts"],
    outdir: "./dist",
    root: ".",
    naming: "[dir]/[name].js",
    target: "bun",
    external: ["*"],
    plugins: [solidPlugin],
  })
  if (!result.success) {
    for (const log of result.logs) console.error(log)
    process.exitCode = 1
  }
}, { root: new URL("../..", import.meta.url).pathname, label: "build memories" })
