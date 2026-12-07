// Copies the shared, platform-independent agent files from the repository into the package
// (run automatically by `npm pack` / `npm publish` through the "prepack" script).
// Source of truth: <repo>/agent/plugin and <repo>/agent/config.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const repo = path.resolve(pkg, "..", "..")
const copies = [
  ["agent/plugin/deepseek-agent.js", "engine/plugin/deepseek-agent.js"],
  ["agent/plugin/credentials.js", "engine/plugin/credentials.js"],
  ["agent/config/models.json", "engine/config/models.json"],
  ["agent/config/permission-modes.linux.json", "engine/config/permission-modes.json"],
]
fs.rmSync(path.join(pkg, "engine"), { recursive: true, force: true })
for (const [from, to] of copies) {
  const src = path.join(repo, from)
  if (!fs.existsSync(src)) throw new Error(`Shared file missing: ${src}`)
  fs.mkdirSync(path.dirname(path.join(pkg, to)), { recursive: true })
  // Normalize line endings (the repository is checked out on Windows too).
  fs.writeFileSync(path.join(pkg, to), fs.readFileSync(src, "utf8").replace(/\r\n/g, "\n"))
}
// The plugin directory is ESM.
fs.writeFileSync(path.join(pkg, "engine", "plugin", "package.json"), JSON.stringify({ type: "module" }, null, 2) + "\n")
console.error(`synced ${copies.length} shared files into engine/`)
