import { execFileSync } from "node:child_process"
import { rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const directory = path.dirname(fileURLToPath(import.meta.url))

rmSync(path.join(directory, "dist"), { recursive: true, force: true })
execFileSync("bun", ["x", "tsc", "-p", "tsconfig.build.json"], { cwd: directory, stdio: "inherit" })
execFileSync(
  "bun",
  [
    "build",
    "src/index.ts",
    "--target=bun",
    "--format=esm",
    "--external",
    "@opencode/plugin*",
    "--external",
    "effect*",
    "--outfile",
    "dist/src/index.js",
  ],
  { cwd: directory, stdio: "inherit" },
)
writeFileSync(path.join(directory, "dist/index.js"), 'export { default } from "./src/index.js"\n')
