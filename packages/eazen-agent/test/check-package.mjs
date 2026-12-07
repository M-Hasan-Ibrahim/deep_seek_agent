// Validates exactly what `npm pack` would publish (run from packages/eazen-agent).
// Checks: file allowlist, required files, size, shebang, no secrets / tokens / private data /
// machine-specific paths / Windows-only components.
import { execSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const npm = process.platform === "win32" ? "npm.cmd" : "npm"
const report = JSON.parse(execSync(`${npm} pack --dry-run --json`, { cwd: pkgDir, encoding: "utf8", shell: true }))[0]
const files = report.files.map((f) => f.path.replace(/\\/g, "/"))
const problems = []

const allowed = [/^bin\/eazen-agent\.js$/, /^lib\/[a-z-]+\.js$/, /^engine\/plugin\/(deepseek-agent|credentials)\.js$/, /^engine\/plugin\/package\.json$/, /^engine\/config\/(models|permission-modes)\.json$/, /^completions\/(eazen-agent\.bash|_eazen-agent)$/, /^(package\.json|README\.md|LICENSE|THIRD_PARTY_NOTICES\.md|CHANGELOG\.md)$/]
for (const f of files) if (!allowed.some((re) => re.test(f))) problems.push(`unexpected file in package: ${f}`)
for (const req of ["bin/eazen-agent.js", "lib/cli.js", "engine/plugin/deepseek-agent.js", "engine/plugin/credentials.js", "engine/config/models.json", "engine/config/permission-modes.json", "README.md", "LICENSE", "THIRD_PARTY_NOTICES.md"]) {
  if (!files.includes(req)) problems.push(`required file missing: ${req}`)
}
if (report.size > 200 * 1024) problems.push(`package too large: ${report.size} bytes`)
if (!fs.readFileSync(path.join(pkgDir, "bin/eazen-agent.js"), "utf8").startsWith("#!/usr/bin/env node\n")) problems.push("bin/eazen-agent.js: missing Unix shebang or CRLF line ending")

const forbidden = [
  [/sk-[a-f0-9]{32}/, "DeepSeek-format API key"],
  [/npm_[A-Za-z0-9]{36}/, "npm token"],
  [/gh[pousr]_[A-Za-z0-9]{36}/, "GitHub token"],
  [/github_pat_[A-Za-z0-9_]{40,}/, "GitHub token"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY/, "private key"],
  [/proxima/i, "private provider name"],
  [/@gmail\.com|@proxima/i, "personal e-mail"],
  [/[A-Z]:\\\\(Users|DeepSeekAgent)|\/c\/Users\/|\/home\/[a-z]+\/(?!\.npm-global|project|user)/i, "machine-specific path"],
  [/powershell\.exe|\.ps1\b|Credential Manager/, "Windows-only component"],
  [/deep_seek_agent/, "private repository name"],
]
const textExt = /\.(js|json|md|bash)$|(^|\/)(LICENSE|_eazen-agent)$/
for (const f of files) {
  if (!textExt.test(f)) continue
  const content = fs.readFileSync(path.join(pkgDir, f), "utf8")
  if (content.includes("\r\n")) problems.push(`${f}: CRLF line endings`)
  for (const [re, what] of forbidden) {
    if (f.startsWith("engine/plugin/") && what === "Windows-only component") continue // shared plugin mentions the Windows edition in a help text
    if (re.test(content)) problems.push(`${f}: contains ${what} (${content.match(re)[0].slice(0, 30)})`)
  }
}

console.log(`${report.name}@${report.version}: ${files.length} files, ${report.size} bytes packed, ${report.unpackedSize} bytes unpacked`)
for (const f of files) console.log(`  ${f}`)
if (problems.length) {
  console.error(`\n${problems.length} problem(s):\n  ${problems.join("\n  ")}`)
  process.exit(1)
}
console.log("\npackage OK")
