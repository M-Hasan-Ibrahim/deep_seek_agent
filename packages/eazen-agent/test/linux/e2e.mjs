// Eazen Agent end-to-end tests INSIDE a Linux container (run by run-linux-tests.ps1).
// Uses the packed npm tarball (not the source tree), a mocked DeepSeek API and fake keys only.
// Mounts: /work/pkg (tarballs), /work/mock (mock server), /work/test (this file + pty_driver.py),
//         /work/out (results). Runs as the unprivileged user "tester".
import { execFileSync, spawn, spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const DISTRO = process.env.DISTRO || "unknown"
const HOME = os.homedir()
const PREFIX = path.join(HOME, ".npm-global")
const BIN = path.join(PREFIX, "bin", "eazen-agent")
const PKG = fs.readdirSync("/work/pkg").find((f) => /^eazen-agent-\d+\.\d+\.\d+\.tgz$/.test(f))
const UPGRADE = fs.readdirSync("/work/pkg").find((f) => /-upgradetest\.tgz$/.test(f))
const UPGRADE_VERSION = UPGRADE?.match(/^eazen-agent-(\d+\.\d+\.\d+)-upgradetest\.tgz$/)?.[1]
const WS = path.join(HOME, "work space ü 测试")
const LOG = path.join(HOME, "mock.jsonl")
const results = []
const K = {
  K1: "sk-mock-linuxdef-1111aaaa",
  KT: "sk-mock-linuxtmp-2222bbbb",
  KA: "sk-mock-linuxa-3333cccc",
  KB: "sk-mock-linuxb-4444dddd",
  KR: "sk-mock-resume-5555eeee",
  KLEAK: "sk-mock-leak-6666ffff",
  KBAD: "sk-mock-invalid-7777gggg",
  KNB: "sk-mock-nobalance-8888hhhh",
}
const USER_OPENCODE_KEY = "sk-mock-useropencode-9999iiii"
const PASS = "correct horse battery staple"
const mockFp = (k) => `${k.slice(0, 3)}...${k.slice(-6)}`
const masked = (k) => `${k.slice(0, 3)}********${k.slice(-4)}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function test(id, name, fn) {
  const t = Date.now()
  try {
    await fn()
    results.push({ distro: DISTRO, id, name, result: "PASS", detail: "", ms: Date.now() - t })
    console.log(`PASS [${id}] ${name}`)
  } catch (e) {
    results.push({ distro: DISTRO, id, name, result: "FAIL", detail: String(e?.message ?? e).slice(0, 1500), ms: Date.now() - t })
    console.log(`FAIL [${id}] ${name}: ${String(e?.message ?? e).slice(0, 600)}`)
  }
}
function assert(c, m) {
  if (!c) throw new Error(m)
}
const entries = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [])
const authFor = (tag) => [...new Set(entries().filter((e) => e.kind === "chat" && e.tag === tag).map((e) => e.auth))]
const toolOut = (tag, step = 1) => (entries().find((e) => e.tag === tag && e.step === step && !e.title)?.toolOutputs ?? []).join("\n")

// ---------------------------------------------------------------- environment
const baseEnv = {
  ...process.env,
  PATH: `${PREFIX}/bin:${process.env.PATH}`,
  NPM_CONFIG_PREFIX: PREFIX,
  NPM_CONFIG_UPDATE_NOTIFIER: "false",
  NPM_CONFIG_FUND: "false",
  NPM_CONFIG_AUDIT: "false",
  DEEPSEEK_AGENT_ALLOW_LOOPBACK_BASEURL: "1",
}
delete baseEnv.DBUS_SESSION_BUS_ADDRESS
delete baseEnv.DISPLAY

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", env: { ...baseEnv, ...opts.env }, cwd: opts.cwd ?? WS, input: opts.input, timeout: opts.timeout ?? 240000 })
  return { code: r.status, signal: r.signal, out: `${r.stdout ?? ""}${r.stderr ?? ""}` }
}
const dsa = (args, opts = {}) => run(BIN, args, opts)

function pty(argv, steps, { env = {}, cwd = WS, timeout = 180 } = {}) {
  const spec = path.join(os.tmpdir(), `pty-${crypto.randomBytes(4).toString("hex")}.json`)
  fs.writeFileSync(spec, JSON.stringify({ argv, steps, cwd, timeout, env: { ...baseEnv, ...env } }))
  const r = spawnSync("python3", ["/work/test/pty_driver.py", spec], { encoding: "utf8", timeout: (timeout + 30) * 1000, maxBuffer: 64 * 1024 * 1024 })
  fs.rmSync(spec, { force: true })
  try {
    return JSON.parse(r.stdout)
  } catch {
    throw new Error(`pty driver failed: ${r.stderr?.slice(0, 500)}`)
  }
}
const stripAnsi = (s) => s.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b[()][A-Z0-9]|\u001b[=>]/g, "")

function sha(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
}
function findProc(pattern) {
  const out = []
  for (const pid of fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
    try {
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ")
      if (pattern.test(cmd)) out.push({ pid: Number(pid), cmd })
    } catch {}
  }
  return out
}
async function waitFor(fn, ms = 20000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return true
    await sleep(250)
  }
  return false
}

// ---------------------------------------------------------------- setup
fs.mkdirSync(WS, { recursive: true })
fs.mkdirSync(PREFIX, { recursive: true })
const readyFile = path.join(HOME, "mock.port")
const mock = spawn("node", ["/work/mock/deepseek-mock.mjs", "--port", "0", "--log", LOG, "--ready-file", readyFile], { stdio: "ignore" })
await waitFor(() => fs.existsSync(readyFile), 10000)
baseEnv.DEEPSEEK_AGENT_BASE_URL = `http://127.0.0.1:${fs.readFileSync(readyFile, "utf8").trim()}`

// A pre-existing, unrelated OpenCode installation that must not be used or modified (test V).
const userOc = {
  config: path.join(HOME, ".config/opencode/opencode.json"),
  auth: path.join(HOME, ".local/share/opencode/auth.json"),
  plugin: path.join(HOME, "user-plugin.js"),
  marker: path.join(HOME, "user-plugin-was-loaded"),
}
fs.mkdirSync(path.dirname(userOc.config), { recursive: true })
fs.mkdirSync(path.dirname(userOc.auth), { recursive: true })
fs.writeFileSync(userOc.plugin, `import fs from "node:fs"\nexport const P = async () => { fs.writeFileSync(${JSON.stringify(userOc.marker)}, "x"); return {} }\n`)
fs.writeFileSync(userOc.config, JSON.stringify({ model: "other/model", plugin: [`file://${userOc.plugin}`], provider: { other: { options: { apiKey: "user-other-provider" } } } }))
fs.writeFileSync(userOc.auth, JSON.stringify({ deepseek: { type: "api", key: USER_OPENCODE_KEY } }))
const userOcHashes = { config: sha(userOc.config), auth: sha(userOc.auth) }

// ================================================================= tests
await test("A", "clean install of the npm tarball into a user-owned prefix (no sudo)", async () => {
  const r = run("npm", ["install", "-g", `/work/pkg/${PKG}`], { cwd: HOME, timeout: 600000 })
  assert(r.code === 0, `npm install failed: ${r.out.slice(-1500)}`)
  assert(fs.existsSync(BIN), "eazen-agent was not registered in the prefix bin directory")
  const real = fs.realpathSync(BIN)
  assert((fs.statSync(real).mode & 0o111) !== 0, "CLI entry point is not executable")
  assert(fs.readFileSync(real, "utf8").startsWith("#!/usr/bin/env node"), "missing Unix shebang")
})

await test("A", "installation works even when install scripts are disabled (--ignore-scripts)", async () => {
  const prefix2 = path.join(HOME, ".npm-noscripts")
  const r = run("npm", ["install", "-g", "--ignore-scripts", `/work/pkg/${PKG}`], { cwd: HOME, env: { NPM_CONFIG_PREFIX: prefix2 }, timeout: 600000 })
  assert(r.code === 0, `install failed: ${r.out.slice(-800)}`)
  const v = run(path.join(prefix2, "bin", "eazen-agent"), ["--doctor"], { env: { NPM_CONFIG_PREFIX: prefix2 } })
  assert(/\[PASS\] Agent engine - OpenCode 1\.19\.6/.test(v.out), `engine not usable without install scripts: ${v.out.slice(0, 1200)}`)
  fs.rmSync(prefix2, { recursive: true, force: true })
})

await test("B", "--version, --help, --list-models, --doctor", async () => {
  const v = dsa(["--version"])
  assert(v.code === 0 && /Eazen Agent \d/.test(v.out) && /OpenCode engine 1\.19\.6/.test(v.out), v.out)
  const h = dsa(["--help"])
  assert(h.code === 0 && h.out.includes("--temporary") && h.out.includes("EAZEN_AGENT_API_KEY"), "help incomplete")
  const m = dsa(["--list-models"])
  assert(m.out.includes("deepseek-flash") && m.out.includes("deepseek-v4-pro"), m.out)
  const d = dsa(["--doctor"])
  assert(/\[PASS\] Agent engine - OpenCode 1\.19\.6/.test(d.out), d.out)
  assert(/System keyring \(Secret Service\) - not available/.test(d.out), "keyring detection wrong in headless container")
})

await test("C", "npx execution without a global install", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "npx-"))
  const r = run("npx", ["--yes", "--package", `/work/pkg/${PKG}`, "eazen-agent", "--version"], { cwd: dir, env: { NPM_CONFIG_PREFIX: path.join(dir, "prefix") }, timeout: 600000 })
  assert(r.code === 0 && /Eazen Agent \d/.test(r.out), `npx failed: ${r.out.slice(-800)}`)
})

await test("J", "headless and non-interactive: never waits for input", async () => {
  const r = dsa(["--run", "[[scenario:hello]] x"], { input: "", timeout: 30000 })
  assert(r.code === 2 && /No default API key is configured/.test(r.out), `exit ${r.code}: ${r.out}`)
  const t = dsa(["--temporary"], { input: "", timeout: 30000 })
  assert(t.code === 2 && /needs a terminal/.test(t.out), t.out)
})

await test("D", "first run in a real terminal: menu, masked key input, validation, vault passphrase", async () => {
  const r = pty([BIN, "--run", "[[scenario:hello]][[tag:L-first]] hi"], [
    { expect: "\\[3\\] Exit" },
    { expect: "Select an option", send: "1\r" },
    { expect: "New default DeepSeek API key", send: `${K.K1}\r` },
    { expect: "Name for this key", send: "Personal API\r" },
    { expect: "as the default key\\?", send: "y\r" },
    { expect: "New vault passphrase", send: `${PASS}\r` },
    { expect: "Repeat the passphrase", send: `${PASS}\r` },
  ])
  const text = stripAnsi(r.transcript)
  assert(r.exit === 0, `exit ${r.exit}/${r.signal}: ${text.slice(-1500)}`)
  assert(/EAZEN AGENT/.test(text) && /Powered by DeepSeek/.test(text), "banner missing")
  assert(text.includes("https://platform.deepseek.com/api_keys"), "key instructions missing")
  assert(/Working directory: .*work space ü 测试/.test(text), "working directory not shown")
  assert(authFor("L-first").join() === mockFp(K.K1), `requests used ${authFor("L-first")}`)
})

await test("E", "masked input: the key and passphrase never appear on the terminal", async () => {
  // re-run the transcript check on a fresh temporary-key session
  const r = pty([BIN, "--temporary", "--run", "[[scenario:hello]][[tag:L-mask]] hi"], [
    { expect: "Session-only DeepSeek API key", send: `${K.KT}\r` },
    { expect: "Optional label", send: "\r" },
  ])
  const text = stripAnsi(r.transcript)
  assert(!text.includes(K.KT) && !text.includes(K.KT.slice(3, 15)), "key echoed to the terminal")
  assert(/\*{8,}/.test(text), "no mask characters shown")
  assert(text.includes(masked(K.KT)), "masked fingerprint not shown")
})

await test("F", "default credential persists (vault, 0600) and is reused after a wrong passphrase", async () => {
  const vaultFile = path.join(HOME, ".local/share/eazen-agent/credentials.vault")
  assert(fs.existsSync(vaultFile), "vault not created")
  assert((fs.statSync(vaultFile).mode & 0o777) === 0o600, "vault is not 0600")
  assert((fs.statSync(path.dirname(vaultFile)).mode & 0o777) === 0o700, "data directory is not 0700")
  const raw = fs.readFileSync(vaultFile, "utf8")
  assert(!raw.includes(K.K1) && !raw.includes(PASS), "plaintext secret in vault file")
  const r = pty([BIN, "--run", "[[scenario:hello]][[tag:L-default]] hi"], [
    { expect: "Default API: Personal API \\(sk-\\*{8}aaaa\\)" },
    { expect: "Select an option", send: "1\r" },
    { expect: "Vault passphrase", send: "wrong passphrase\r" },
    { expect: "Wrong passphrase", send: "" },
    { expect: "Vault passphrase", send: `${PASS}\r` },
  ])
  assert(r.exit === 0, `exit ${r.exit}: ${stripAnsi(r.transcript).slice(-800)}`)
  assert(authFor("L-default").join() === mockFp(K.K1), `used ${authFor("L-default")}`)
})

await test("G", "temporary key: used only for its session, default unchanged, next session uses the default", async () => {
  const vaultFile = path.join(HOME, ".local/share/eazen-agent/credentials.vault")
  const before = sha(vaultFile)
  const r = pty([BIN, "--run", "[[scenario:hello]][[tag:L-temp]] hi"], [
    { expect: "Select an option", send: "2\r" },
    { expect: "Session-only DeepSeek API key", send: `${K.KT}\r` },
    { expect: "Optional label", send: "Client key\r" },
  ])
  assert(r.exit === 0, `exit ${r.exit}`)
  assert(authFor("L-temp").join() === mockFp(K.KT), `used ${authFor("L-temp")}`)
  assert(sha(vaultFile) === before, "the vault was modified by a temporary key")
  const settings = fs.readFileSync(path.join(HOME, ".config/eazen-agent/settings.json"), "utf8")
  assert(!settings.includes(K.KT), "temporary key written to settings")
  const r2 = pty([BIN, "--default", "--run", "[[scenario:hello]][[tag:L-after]] hi"], [{ expect: "Vault passphrase", send: `${PASS}\r` }])
  assert(r2.exit === 0 && authFor("L-after").join() === mockFp(K.K1), `next session used ${authFor("L-after")}`)
})

await test("H", "simultaneous sessions with different keys stay isolated (env var + key file)", async () => {
  const keyFile = path.join(HOME, "ci-key")
  fs.writeFileSync(keyFile, K.KB, { mode: 0o600 })
  const a = spawn(BIN, ["--mode", "trusted", "--run", "[[scenario:wait]][[tag:L-A]] go"], { cwd: WS, env: { ...baseEnv, EAZEN_AGENT_API_KEY: K.KA }, stdio: "ignore" })
  const b = spawn(BIN, ["--mode", "trusted", "--api-key-file", keyFile, "--run", "[[scenario:wait]][[tag:L-B]] go"], { cwd: WS, env: baseEnv, stdio: "ignore" })
  await Promise.all([new Promise((r) => a.on("exit", r)), new Promise((r) => b.on("exit", r))])
  assert(authFor("L-A").join() === mockFp(K.KA), `session A used ${authFor("L-A")}`)
  assert(authFor("L-B").join() === mockFp(K.KB), `session B used ${authFor("L-B")}`)
  assert(entries().some((e) => e.tag === "L-A" && e.step === 1) && entries().some((e) => e.tag === "L-B" && e.step === 1), "a session did not finish its tool step")
})

await test("W", "credentials are not in the engine's environment, command line or the agent's shells (key passed on a pipe)", async () => {
  const child = spawn(BIN, ["--mode", "trusted", "--run", "[[scenario:envleak]][[tag:L-env]] go"], { cwd: WS, env: { ...baseEnv, EAZEN_AGENT_API_KEY: K.KA, DEEPSEEK_API_KEY: K.KB }, stdio: "ignore" })
  let checked = false
  await waitFor(() => {
    // Only the ENGINE is checked: the launcher's own initial environment necessarily contains a
    // key that the user passed through EAZEN_AGENT_API_KEY (documented; prefer --api-key-file).
    for (const p of findProc(/opencode-linux.*L-env/)) {
      try {
        const environ = fs.readFileSync(`/proc/${p.pid}/environ`, "utf8")
        assert(!environ.includes(K.KA) && !environ.includes(K.KB), `key found in /proc/${p.pid}/environ (${p.cmd.slice(0, 60)})`)
        assert(!p.cmd.includes(K.KA), "key on a command line")
        checked = true
      } catch (e) {
        if (String(e.message).includes("key")) throw e
      }
    }
    return checked
  }, 15000)
  await new Promise((r) => child.on("exit", r))
  assert(checked, "engine process not observed")
  const out = toolOut("L-env")
  assert(out.includes("ENVDUMP-END"), `command did not run: ${out.slice(0, 300)}`)
  assert(!out.includes(K.KA) && !out.includes(K.KB), "key visible to an agent command")
  assert(!/^EAZEN_AGENT_API_KEY=\[sk/m.test(out) && !/^DEEPSEEK_API_KEY=\[sk/m.test(out), "credential variable not blanked")
  assert(!/ 3 -> (pipe|socket)/.test(out), `key pipe (fd 3) leaked into the agent's shell: ${out}`)
  const restored = out.match(/^XDG_DATA_HOME=\[(.*)\]$/m)?.[1]
  assert(restored !== undefined && !restored.includes("eazen-agent"), `agent shell sees Eazen's private XDG_DATA_HOME: ${restored}`)
})

await test("K", "bash and zsh: launching from both shells; agent commands use the user's shell", async () => {
  const b = run("bash", ["-lc", `"${BIN}" --version`])
  assert(b.code === 0 && /Eazen Agent/.test(b.out), `bash: ${b.out}`)
  const z = run("zsh", ["-c", `"${BIN}" --version`])
  assert(z.code === 0 && /Eazen Agent/.test(z.out), `zsh: ${z.out}`)
  const zsh = run("sh", ["-c", "command -v zsh"]).out.trim()
  dsa(["--mode", "trusted", "--run", "[[scenario:envleak]][[tag:L-zsh]] go"], { env: { EAZEN_AGENT_API_KEY: K.KA, SHELL: zsh } })
  assert(/SHELL0=.*zsh/.test(toolOut("L-zsh")), `agent did not use zsh: ${toolOut("L-zsh").slice(-200)}`)
  dsa(["--mode", "trusted", "--run", "[[scenario:envleak]][[tag:L-bash]] go"], { env: { EAZEN_AGENT_API_KEY: K.KA, SHELL: "/bin/bash" } })
  assert(/SHELL0=.*bash/.test(toolOut("L-bash")), `agent did not use bash: ${toolOut("L-bash").slice(-200)}`)
  const comp = run("bash", ["-c", `source <("${BIN}" --completions bash) && complete -p eazen-agent`])
  assert(comp.code === 0 && comp.out.includes("_eazen_agent"), `bash completion: ${comp.out}`)
  const zc = run("zsh", ["-c", `"${BIN}" --completions zsh | head -1`])
  assert(zc.out.includes("#compdef eazen-agent"), "zsh completion")
})

await test("L/M/N", "agent works in the right directory (spaces, Unicode, symlink, relative): create, edit, test, diff", async () => {
  run("git", ["init", "-q"])
  run("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"])
  const link = path.join(HOME, "ws-link")
  fs.symlinkSync(WS, link)
  // launched from $HOME with a relative symlinked path
  const r = dsa(["--mode", "trusted", "--run", `[[scenario:app]][[workspace:${WS}]] build`, "ws-link"], { cwd: HOME, env: { EAZEN_AGENT_API_KEY: K.KA }, timeout: 300000 })
  assert(r.code === 0, `exit ${r.code}: ${r.out.slice(-1000)}`)
  assert(r.out.includes(link), "symlinked path not preserved")
  for (const f of ["calc.js", "calc.test.js", "README.md"]) assert(fs.existsSync(path.join(WS, f)), `${f} not created`)
  assert(/return a \+ b/.test(fs.readFileSync(path.join(WS, "calc.js"), "utf8")), "bug not fixed")
  const last = entries().filter((e) => e.scenario === "app" && !e.title).pop()
  const outs = last.toolOutputs.join("\n")
  assert(/AssertionError/.test(outs) && /ALL TESTS PASSED/.test(outs) && /\+  return a \+ b/.test(outs), "test run / diff output missing")
  assert(/ALL TESTS PASSED/.test(run("node", ["calc.test.js"]).out), "files on disk fail")
})

await test("D", "interactive OpenCode terminal UI: prompt typed in a real terminal is answered with the right key", async () => {
  const r = pty([BIN, "--default"], [
    { expect: "Starting Eazen Agent" },
    // wait until the TUI has rendered its status line (input ready) before typing
    { expect: "Build", delay: 3, send: "[[scenario:hello]][[tag:L-tui]] hello from the tui" },
    { expect: "hello from the tui", delay: 1, send: "\r" },
    { expect: "Hello from the DeepSeek mock", delay: 2, signal: "SIGTERM" },
  ], { env: { EAZEN_AGENT_API_KEY: K.KA, COLUMNS: "120", LINES: "40" }, timeout: 120 })
  assert(r.steps_done === 4, `TUI interaction incomplete (step ${r.steps_done}): ${stripAnsi(r.transcript).slice(-400)}`)
  assert(authFor("L-tui").join() === mockFp(K.KA), `TUI used ${authFor("L-tui")}`)
  assert(await waitFor(() => findProc(/opencode-linux/).length === 0, 10000), "engine still running after the TUI was closed")
})

await test("O", "Linux shell commands run; failures are reported with the exit code", async () => {
  dsa(["--mode", "trusted", "--run", "[[scenario:failcmd]][[tag:L-fail]] go"], { env: { EAZEN_AGENT_API_KEY: K.KA } })
  assert(/exited with code 7/.test(toolOut("L-fail")), `exit code not reported: ${toolOut("L-fail")}`)
})

async function slowRun(tag) {
  const child = spawn(BIN, ["--mode", "trusted", "--run", `[[scenario:slow]][[tag:${tag}]] go`], { cwd: WS, env: { ...baseEnv, EAZEN_AGENT_API_KEY: K.KA }, stdio: "ignore", detached: true })
  const exited = new Promise((r) => child.on("exit", (code, signal) => r({ code, signal })))
  const before = new Set(findProc(/^sleep 60/).map((p) => p.pid))
  const started = await waitFor(() => findProc(/^sleep 60/).some((p) => !before.has(p.pid)), 60000)
  assert(started, "the long-running command did not start")
  return { child, exited }
}

await test("P", "SIGINT cancels a running task and stops the command", async () => {
  const { child, exited } = await slowRun("L-int")
  process.kill(child.pid, "SIGINT")
  const res = await Promise.race([exited, sleep(30000).then(() => "timeout")])
  assert(res !== "timeout", "launcher did not exit after SIGINT")
  assert(await waitFor(() => findProc(/^sleep 60/).length === 0, 10000), "the agent's command survived SIGINT")
})

await test("Q", "SIGTERM: launcher forwards, engine stops, no child processes remain", async () => {
  const { child, exited } = await slowRun("L-term")
  process.kill(child.pid, "SIGTERM")
  const res = await Promise.race([exited, sleep(30000).then(() => "timeout")])
  assert(res !== "timeout", "launcher did not exit after SIGTERM")
  assert(await waitFor(() => findProc(/^sleep 60/).length === 0 && findProc(/L-term/).length === 0, 10000), "processes remained after SIGTERM")
})

await test("Q", "engine killed with SIGKILL: the launcher's watchdog removes orphaned commands", async () => {
  const { exited } = await slowRun("L-kill")
  await sleep(1000) // the watchdog records new commands every 250 ms (best effort)
  const engine = findProc(/opencode.*L-kill/).find((p) => !p.cmd.includes("node "))
  assert(engine, "engine process not found")
  process.kill(engine.pid, "SIGKILL")
  await Promise.race([exited, sleep(30000)])
  assert(await waitFor(() => findProc(/^sleep 60/).length === 0, 10000), "orphaned command survived the engine crash")
})

await test("R", "sessions persist and can be resumed by id with another key", async () => {
  const { DatabaseSync } = await import("node:sqlite")
  const db = new DatabaseSync(path.join(HOME, ".local/share/eazen-agent/engine/opencode/opencode.db"), { readOnly: true })
  const sessions = db.prepare("select id from session order by time_created").all()
  db.close()
  assert(sessions.length >= 5, `stored sessions: ${sessions.length}`)
  const id = sessions[0].id
  const r = dsa(["-s", id, "--run", "[[scenario:hello]][[tag:L-resume]] again"], { env: { EAZEN_AGENT_API_KEY: K.KR } })
  assert(r.code === 0, `exit ${r.code}: ${r.out.slice(-500)}`)
  assert(authFor("L-resume").join() === mockFp(K.KR), `resumed session used ${authFor("L-resume")}`)
})

await test("S", "permissions: approval blocks writes outside the workspace; read-only blocks edits; sudo always asks", async () => {
  const outside = path.join(HOME, "outside", "blocked.txt")
  fs.mkdirSync(path.dirname(outside), { recursive: true })
  const r = dsa(["--run", `[[scenario:outside:${outside}]][[tag:L-out]] go`], { env: { EAZEN_AGENT_API_KEY: K.KA } })
  assert(!fs.existsSync(outside), "file written outside the workspace without approval")
  assert(/permission requested|rejecting/i.test(r.out), `no permission prompt: ${r.out.slice(-400)}`)
  const ro = path.join(HOME, "ro-ws")
  fs.mkdirSync(ro, { recursive: true })
  dsa(["--plan", "--run", `[[scenario:app]][[workspace:${ro}]] build`], { cwd: ro, env: { EAZEN_AGENT_API_KEY: K.KA } })
  assert(!fs.existsSync(path.join(ro, "calc.js")), "read-only mode allowed a write")
  const marker = path.join(HOME, "sudo-ran")
  const s = dsa(["--trusted", "--run", `[[scenario:run:sudo -n touch ${marker}]][[tag:L-sudo]] go`], { env: { EAZEN_AGENT_API_KEY: K.KA } })
  assert(/permission requested.*sudo|rejecting/i.test(s.out), `sudo was not gated: ${s.out.slice(-400)}`)
  const p = dsa(["--trusted", "--run", `[[scenario:run:bash -c 'touch ${marker}']][[tag:L-nested]] go`], { env: { EAZEN_AGENT_API_KEY: K.KA } })
  assert(!fs.existsSync(marker), "nested shell ran without approval in trusted mode")
})

await test("T", "API failures: invalid key, insufficient balance, network failure are reported clearly", async () => {
  const bad = pty([BIN, "--temporary", "--run", "x"], [
    { expect: "Session-only", send: `${K.KBAD}\r` },
    { expect: "Optional label", send: "\r" },
    { expect: "Use this key anyway", send: "n\r" },
  ])
  assert(/invalid or was revoked/.test(stripAnsi(bad.transcript)), "invalid key not reported")
  const nb = pty([BIN, "--temporary", "--run", "x"], [
    { expect: "Session-only", send: `${K.KNB}\r` },
    { expect: "Optional label", send: "\r" },
    { expect: "Use this key anyway", send: "n\r" },
  ])
  assert(/insufficient balance/i.test(stripAnsi(nb.transcript)), "402 not reported")
  const net = pty([BIN, "--temporary", "--run", "x"], [
    { expect: "Session-only", send: `${K.KA}\r` },
    { expect: "Optional label", send: "\r" },
    { expect: "Use this key anyway", send: "n\r" },
  ], { env: { DEEPSEEK_AGENT_BASE_URL: "http://127.0.0.1:9" }, timeout: 120 })
  assert(/Network error/.test(stripAnsi(net.transcript)), `network failure not reported: ${stripAnsi(net.transcript).slice(-300)}`)
  const engine401 = dsa(["--run", "[[scenario:hello]][[tag:L-401]] x"], { env: { EAZEN_AGENT_API_KEY: K.KBAD }, timeout: 120000 })
  assert(/Authentication|api key|401/i.test(engine401.out), `engine 401 not shown: ${engine401.out.slice(-300)}`)
  const rejected = entries().filter((e) => e.kind === "rejected" && e.auth === mockFp(K.KBAD) && e.title === false)
  assert(rejected.length >= 1 && rejected.length <= 2, `invalid key retried ${rejected.length} times`)
})

await test("W", "a key printed by an agent command is redacted for the model and scrubbed from the local history", async () => {
  fs.writeFileSync(path.join(WS, "leak.txt"), `token=${K.KLEAK}\n`)
  dsa(["--trusted", "--run", "[[scenario:leakfile]][[tag:L-leak]] go"], { env: { EAZEN_AGENT_API_KEY: K.KLEAK } })
  assert(!toolOut("L-leak").includes(K.KLEAK) && /REDACTED/.test(toolOut("L-leak")), "key reached the model")
  fs.rmSync(path.join(WS, "leak.txt"))
  const hits = run("grep", ["-rl", K.KLEAK, path.join(HOME, ".local/share/eazen-agent")]).out.trim()
  assert(!hits, `key still in local history after the session: ${hits}`)
})

await test("I", "running as an unprivileged user; no keyring/GUI/D-Bus/systemd required", async () => {
  assert(process.getuid() !== 0, "test runs as root")
  assert(!process.env.DISPLAY && !baseEnv.DBUS_SESSION_BUS_ADDRESS, "a GUI/D-Bus session is present")
})

await test("V", "an existing OpenCode installation is neither used nor modified", async () => {
  assert(sha(userOc.config) === userOcHashes.config, "user's opencode.json changed")
  assert(sha(userOc.auth) === userOcHashes.auth, "user's auth.json changed")
  assert(!fs.existsSync(userOc.marker), "the user's OpenCode plugin was loaded by Eazen Agent")
  assert(!entries().some((e) => e.auth === mockFp(USER_OPENCODE_KEY)), "the user's OpenCode credential was used")
})

await test("W", "secret scan: no key in config, data, cache, state, npm logs or /tmp", async () => {
  const roots = [path.join(HOME, ".config/eazen-agent"), path.join(HOME, ".local/share/eazen-agent"), path.join(HOME, ".cache"), path.join(HOME, ".local/state"), path.join(HOME, ".npm/_logs"), "/tmp"]
  const hits = []
  for (const k of [K.K1, K.KT, K.KA, K.KB, K.KR, K.KLEAK, PASS]) {
    const r = run("grep", ["-rlsF", k, ...roots.filter((r) => fs.existsSync(r))])
    if (r.out.trim()) hits.push(`${masked(k)}: ${r.out.trim()}`)
  }
  assert(hits.length === 0, hits.join("; "))
})

await test("U", "npm upgrade keeps the key, settings and history; uninstall keeps user data; --purge-data removes it", async () => {
  assert(UPGRADE, "no upgrade test tarball")
  const settingsBefore = fs.readFileSync(path.join(HOME, ".config/eazen-agent/settings.json"), "utf8")
  const r = run("npm", ["install", "-g", `/work/pkg/${UPGRADE}`], { cwd: HOME, timeout: 600000 })
  assert(r.code === 0, `upgrade failed: ${r.out.slice(-500)}`)
  assert(dsa(["--version"]).out.includes(`Eazen Agent ${UPGRADE_VERSION}`), `version not upgraded to ${UPGRADE_VERSION}`)
  assert(fs.readFileSync(path.join(HOME, ".config/eazen-agent/settings.json"), "utf8") === settingsBefore, "settings changed by upgrade")
  const again = pty([BIN, "--default", "--run", "[[scenario:hello]][[tag:L-upgraded]] hi"], [{ expect: "Vault passphrase", send: `${PASS}\r` }])
  assert(again.exit === 0 && authFor("L-upgraded").join() === mockFp(K.K1), "default key unusable after upgrade")
  const un = run("npm", ["uninstall", "-g", "eazen-agent"], { cwd: HOME })
  assert(un.code === 0 && !fs.existsSync(BIN), "uninstall failed")
  assert(fs.existsSync(path.join(HOME, ".local/share/eazen-agent/credentials.vault")), "uninstall deleted the user's vault")
  // reinstall to test the explicit data removal
  run("npm", ["install", "-g", `/work/pkg/${PKG}`], { cwd: HOME, timeout: 600000 })
  const p = dsa(["--purge-data"], { input: "" })
  assert(p.code === 2, "purge without a terminal and without --yes must refuse")
  const p2 = dsa(["--purge-data", "--yes"])
  assert(p2.code === 0, p2.out)
  for (const d of [".config/eazen-agent", ".local/share/eazen-agent", ".cache/eazen-agent", ".local/state/eazen-agent"]) {
    assert(!fs.existsSync(path.join(HOME, d)), `${d} still exists after --purge-data`)
  }
  assert(fs.existsSync(userOc.auth), "purge removed the user's OpenCode data")
})

mock.kill()
fs.writeFileSync(`/work/out/results-${DISTRO}.json`, JSON.stringify(results, null, 2))
const failed = results.filter((r) => r.result !== "PASS").length
console.log(`\n${DISTRO}: ${results.length - failed} passed, ${failed} failed (mocked DeepSeek API, fake keys)`)
process.exit(failed ? 1 : 0)
