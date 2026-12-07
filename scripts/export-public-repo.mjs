// Assembles a clean, sanitized source tree for the PUBLIC "eazen-agent" repository.
// - Copies only the Linux distribution, the shared plugin/config and the tests it needs.
// - No Windows desktop/launcher code, no private repository history, no build artifacts.
// - Creates a fresh git repository with a single commit (author passed explicitly).
// It never pushes anything. Usage:
//   node scripts/export-public-repo.mjs <target-dir> "<Author Name>" "<author-email>"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const [target, authorName, authorEmail] = process.argv.slice(2)
if (!target || !authorName || !authorEmail) {
  console.error('usage: node scripts/export-public-repo.mjs <target-dir> "<Author Name>" "<author-email>"')
  process.exit(2)
}
if (fs.existsSync(target) && fs.readdirSync(target).length) throw new Error(`${target} is not empty`)

const include = [
  "packages/eazen-agent/bin",
  "packages/eazen-agent/lib",
  "packages/eazen-agent/completions",
  "packages/eazen-agent/scripts",
  "packages/eazen-agent/test/unit.test.mjs",
  "packages/eazen-agent/test/check-package.mjs",
  "packages/eazen-agent/test/run-linux-tests.sh",
  "packages/eazen-agent/test/linux",
  "packages/eazen-agent/package.json",
  "packages/eazen-agent/package-lock.json",
  "packages/eazen-agent/README.md",
  "packages/eazen-agent/LICENSE",
  "packages/eazen-agent/THIRD_PARTY_NOTICES.md",
  "packages/eazen-agent/CHANGELOG.md",
  "packages/eazen-agent/.gitignore",
  "agent/plugin/deepseek-agent.js",
  "agent/plugin/credentials.js",
  "agent/config/models.json",
  "agent/config/permission-modes.linux.json",
  "tests/mock/deepseek-mock.mjs",
  "tests/plugin.test.mjs",
  ".github/workflows/release.yml",
  ".gitleaks.toml",
]
const copy = (rel) => {
  const src = path.join(repo, rel)
  const dst = path.join(target, rel)
  if (!fs.existsSync(src)) throw new Error(`missing ${rel}`)
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  fs.cpSync(src, dst, { recursive: true, filter: (s) => !/[\\/](node_modules|out|engine)([\\/]|$)/.test(s) || s.includes(`${path.sep}test${path.sep}linux`) })
}
fs.mkdirSync(target, { recursive: true })
for (const rel of include) copy(rel)

// Public CI: the private repository's workflow minus the Windows edition.
const ci = fs.readFileSync(path.join(repo, ".github/workflows/ci.yml"), "utf8")
const publicCi = ci.replace(/\n  windows-regression:[\s\S]*?(?=\n  secret-scan:)/, "\n")
if (publicCi.includes("windows")) throw new Error("public CI still references Windows jobs")
fs.mkdirSync(path.join(target, ".github/workflows"), { recursive: true })
fs.writeFileSync(path.join(target, ".github/workflows/ci.yml"), publicCi)

fs.copyFileSync(path.join(repo, "packages/eazen-agent/LICENSE"), path.join(target, "LICENSE"))
fs.writeFileSync(
  path.join(target, "README.md"),
  `# Eazen Agent\n\nAI coding agent for the Linux terminal, powered by the DeepSeek API and built on OpenCode.\n` +
    `Independent distribution; not affiliated with DeepSeek or OpenCode.\n\n` +
    "```bash\nnpm install -g eazen-agent\neazen-agent\n```\n\n" +
    `Documentation: [packages/eazen-agent/README.md](packages/eazen-agent/README.md)\n`,
)
fs.writeFileSync(
  path.join(target, "SECURITY.md"),
  `# Security policy\n\nPlease report vulnerabilities privately through GitHub's "Report a vulnerability" ` +
    `(Security tab) instead of a public issue. Never include API keys in reports.\n`,
)
fs.writeFileSync(path.join(target, ".gitignore"), "node_modules/\n*.tgz\npackages/eazen-agent/engine/\npackages/eazen-agent/test/out/\n")

// Normalize line endings for Linux.
for (const file of fs.readdirSync(target, { recursive: true })) {
  const p = path.join(target, file)
  if (fs.statSync(p).isFile() && /\.(m?js|json|md|sh|py|toml|yml|bash)$|_eazen-agent$|Dockerfile$|LICENSE$/.test(p)) {
    fs.writeFileSync(p, fs.readFileSync(p, "utf8").replace(/\r\n/g, "\n"))
  }
}

const git = (...args) => execFileSync("git", ["-C", target, ...args], { stdio: "inherit" })
git("init", "-q", "-b", "main")
git("add", "-A")
execFileSync("git", ["-C", target, "update-index", "--chmod=+x", "packages/eazen-agent/bin/eazen-agent.js", "packages/eazen-agent/test/run-linux-tests.sh", "packages/eazen-agent/test/linux/pty_driver.py"])
git("-c", `user.name=${authorName}`, "-c", `user.email=${authorEmail}`, "commit", "-q", "-m", "Eazen Agent 1.0.0")
console.log(`Sanitized public repository created at ${target} (not pushed).`)
