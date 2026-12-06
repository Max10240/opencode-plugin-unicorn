import { execFileSync } from "node:child_process"
import { rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import solidPlugin from "@opentui/solid/bun-plugin"
import { withWorkspaceLock } from "../../scripts/workspace-lock.mjs"

const directory = path.dirname(fileURLToPath(import.meta.url))

await withWorkspaceLock(async () => {
  rmSync(path.join(directory, "dist"), { recursive: true, force: true })
  execFileSync("bun", ["x", "tsc", "-p", "tsconfig.build.json"], { cwd: directory, stdio: "inherit" })
  const result = await Bun.build({
    entrypoints: ["./src/index.ts", "./src/tui.tsx"],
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
  writeFileSync(path.join(directory, "dist/index.js"), 'export { default } from "./src/index.js"\n')
}, { root: path.resolve(directory, "../.."), label: "build recall" })
