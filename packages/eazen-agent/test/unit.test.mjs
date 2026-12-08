// Unit tests for the Eazen Agent launcher (Linux). Fake keys only; no network.
// Run: npm test   (after `node scripts/sync-shared.mjs`)
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "eazen-unit-"))
for (const v of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) {
  process.env[v] = path.join(sandbox, v.toLowerCase())
}
process.env.EAZEN_AGENT_DISABLE_SECRET_SERVICE = "1"

const { appPaths, ensurePrivateDir, readPrivateFile, writePrivateFile } = await import("../lib/paths.js")
const { vault, preferredStore } = await import("../lib/credentials.js")
const { fingerprint, keyFormatError, redactText } = await import("../lib/deepseek.js")
const { parseArgs, resolveDirectory } = await import("../lib/cli.js")
const { engineEnvironment, enginePackageNames } = await import("../lib/engine.js")
const { writeEngineConfig, loadSettings } = await import("../lib/config.js")

test("XDG paths are used for config, data, cache and state", () => {
  const p = appPaths()
  assert.equal(p.config, path.join(process.env.XDG_CONFIG_HOME, "eazen-agent"))
  assert.equal(p.data, path.join(process.env.XDG_DATA_HOME, "eazen-agent"))
  assert.equal(p.cache, path.join(process.env.XDG_CACHE_HOME, "eazen-agent"))
  assert.equal(p.state, path.join(process.env.XDG_STATE_HOME, "eazen-agent"))
})

test("relative XDG values are ignored (spec)", () => {
  const saved = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = "relative/dir"
  assert.equal(appPaths().data, path.join(os.homedir(), ".local/share", "eazen-agent"))
  process.env.XDG_DATA_HOME = saved
})

test("private directories are 0700 and private files 0600", () => {
  const dir = ensurePrivateDir(path.join(sandbox, "priv"))
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
  const file = path.join(dir, "f.json")
  writePrivateFile(file, "x")
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(readPrivateFile(file), "x")
})

test("symlinked private directories and files are refused", () => {
  const real = fs.mkdtempSync(path.join(sandbox, "real-"))
  const link = path.join(sandbox, "linkdir")
  fs.symlinkSync(real, link)
  assert.throws(() => ensurePrivateDir(link), /symbolic link/)
  const target = path.join(real, "target")
  fs.writeFileSync(target, "secret", { mode: 0o600 })
  const flink = path.join(sandbox, "linkfile")
  fs.symlinkSync(target, flink)
  assert.throws(() => readPrivateFile(flink), /not a regular file/)
})

test("vault: round trip, wrong passphrase, tamper detection, no plaintext on disk", () => {
  const key = "sk-mock-vaulttest-0123456789abcd"
  vault.write(key, "Personal API", "correct horse battery")
  const raw = fs.readFileSync(appPaths().vault, "utf8")
  assert.ok(!raw.includes(key), "plaintext key on disk")
  assert.ok(!raw.includes("correct horse"), "passphrase on disk")
  assert.equal(fs.statSync(appPaths().vault).mode & 0o777, 0o600)
  assert.equal(vault.meta().fingerprint, "sk-********abcd")
  assert.equal(vault.unlock("correct horse battery"), key)
  assert.throws(() => vault.unlock("wrong passphrase"), /Wrong passphrase/)
  const doc = JSON.parse(raw)
  doc.meta.label = "tampered"
  fs.writeFileSync(appPaths().vault, JSON.stringify(doc), { mode: 0o600 })
  assert.throws(() => vault.unlock("correct horse battery"), /Wrong passphrase|modified/)
  vault.remove()
  assert.equal(vault.exists(), false)
})

test("without a Secret Service the vault is chosen; plaintext is never an option", () => {
  assert.equal(preferredStore("auto").kind, "vault")
  assert.throws(() => preferredStore("plaintext"), /Unknown credential store/)
})

test("key helpers never expose more than the masked fingerprint", () => {
  assert.equal(fingerprint("sk-0123456789abcdef9876"), "sk-********9876")
  assert.match(keyFormatError("not-a-key") ?? "", /start with/)
  assert.equal(redactText("token sk-abcdefghijklmnop end"), "token sk-[REDACTED] end")
})

test("argument parsing", () => {
  assert.equal(parseArgs([]).action, "menu")
  assert.deepEqual(parseArgs(["-c", "-s", "ses_1"]).engineArgs, ["--continue", "--session", "ses_1"])
  assert.equal(parseArgs(["--plan"]).mode, "readonly")
  assert.equal(parseArgs(["--run", "do x", "dir with space"]).directory, "dir with space")
  assert.throws(() => parseArgs(["--api-key", "sk-x"]), /Unknown option/)
  assert.throws(() => parseArgs(["-m"]), /requires a value/)
})

test("directory resolution: relative, spaces, Unicode, symlinks, missing", () => {
  const dir = path.join(sandbox, "proj ü 测试")
  fs.mkdirSync(dir, { recursive: true })
  const link = path.join(sandbox, "proj-link")
  fs.symlinkSync(dir, link)
  assert.equal(resolveDirectory(dir), dir)
  assert.equal(resolveDirectory(link), link)
  assert.throws(() => resolveDirectory(path.join(sandbox, "missing")), /Directory not found/)
})

test("engine package selection matches the upstream rules", () => {
  const x64 = enginePackageNames("x64")
  assert.ok(x64.every((n) => n.startsWith("opencode-linux-x64")))
  assert.ok(enginePackageNames("arm64").every((n) => n.startsWith("opencode-linux-arm64")))
  assert.throws(() => enginePackageNames("ia32"), /Unsupported CPU/)
})

test("engine environment: isolated OpenCode dirs, no key, user XDG restored for commands", () => {
  process.env.EAZEN_AGENT_API_KEY = "sk-mock-shouldnotleak-1111"
  process.env.DEEPSEEK_API_KEY = "sk-mock-shouldnotleak-2222"
  writeEngineConfig(loadSettings())
  const env = engineEnvironment({ directory: sandbox, permissionMode: "approval", disableProjectConfig: true, label: "L", credentialMode: "default" })
  assert.ok(env.XDG_DATA_HOME.startsWith(appPaths().data))
  assert.equal(env.DEEPSEEK_AGENT_KEY_FD, "3")
  assert.equal(env.EAZEN_AGENT_API_KEY, undefined)
  assert.equal(env.DEEPSEEK_API_KEY, undefined)
  assert.ok(!JSON.stringify(env).includes("shouldnotleak"))
  const restore = JSON.parse(env.DEEPSEEK_AGENT_RESTORE_ENV)
  assert.equal(restore.XDG_DATA_HOME, process.env.XDG_DATA_HOME)
  assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, "1")
  assert.equal(env.PWD, sandbox)
  const perms = JSON.parse(env.OPENCODE_PERMISSION)
  assert.equal(perms.bash["*"], "ask")
  delete process.env.EAZEN_AGENT_API_KEY
  delete process.env.DEEPSEEK_API_KEY
})

test("generated engine config has no key and only the DeepSeek provider", () => {
  const cfg = JSON.parse(fs.readFileSync(appPaths().engineConfig, "utf8"))
  assert.deepEqual(cfg.enabled_providers, ["deepseek"])
  assert.match(cfg.provider.deepseek.options.apiKey, /^dsa-placeholder/)
  assert.equal(cfg.share, "disabled")
  assert.equal(cfg.shell, undefined)
})

test.after(() => fs.rmSync(sandbox, { recursive: true, force: true }))
