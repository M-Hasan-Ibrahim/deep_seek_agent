// Locating, configuring and running the pinned OpenCode engine.
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { appPaths, ensurePrivateDir, readPrivateFile, writePrivateFile } from "./paths.js"
import { packageJson, permissionModes } from "./config.js"

const require = createRequire(import.meta.url)

export const pinnedEngineVersion = () => packageJson().dependencies["opencode-ai"]

// ---------------------------------------------------------------- binary resolution
// Mirrors opencode-ai's own postinstall selection, but does not depend on that script having run
// (npm/pnpm/bun may skip install scripts).
function isMusl() {
  try {
    if (fs.existsSync("/etc/alpine-release")) return true
  } catch {}
  const r = spawnSync("ldd", ["--version"], { encoding: "utf8" })
  return `${r.stdout || ""}${r.stderr || ""}`.toLowerCase().includes("musl")
}

function hasAvx2() {
  try {
    return /(^|\s)avx2(\s|$)/i.test(fs.readFileSync("/proc/cpuinfo", "utf8"))
  } catch {
    return false
  }
}

export function enginePackageNames(arch = process.arch) {
  if (process.platform !== "linux") throw new Error("Eazen Agent supports Linux only.")
  if (arch !== "x64" && arch !== "arm64") throw new Error(`Unsupported CPU architecture '${arch}' (supported: x64, arm64).`)
  const base = `opencode-linux-${arch}`
  const musl = isMusl()
  if (arch === "arm64") return musl ? [`${base}-musl`, base] : [base, `${base}-musl`]
  const baseline = !hasAvx2()
  if (musl) return baseline ? [`${base}-baseline-musl`, `${base}-musl`] : [`${base}-musl`, `${base}-baseline-musl`]
  return baseline ? [`${base}-baseline`, base] : [base, `${base}-baseline`]
}

function versionOf(bin) {
  const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 20000, env: { ...process.env, EAZEN_AGENT_API_KEY: "" } })
  return r.status === 0 ? r.stdout.trim().split(/\s+/).pop() : undefined
}

export function resolveEngine() {
  const want = pinnedEngineVersion()
  const cacheFile = path.join(appPaths().cache, "engine.json")
  let ocDir
  try {
    ocDir = path.dirname(require.resolve("opencode-ai/package.json"))
  } catch {
    throw new Error("The OpenCode engine dependency (opencode-ai) is missing. Reinstall: npm install -g eazen-agent")
  }
  const ocRequire = createRequire(path.join(ocDir, "package.json"))
  const tried = []
  for (const name of enginePackageNames()) {
    let pkgJson
    try {
      pkgJson = ocRequire.resolve(`${name}/package.json`)
    } catch {
      try {
        pkgJson = require.resolve(`${name}/package.json`)
      } catch {
        tried.push(`${name} (not installed)`)
        continue
      }
    }
    const bin = path.join(path.dirname(pkgJson), "bin", "opencode")
    let st
    try {
      st = fs.statSync(bin)
      fs.accessSync(bin, fs.constants.X_OK)
    } catch {
      tried.push(`${name} (binary missing or not executable)`)
      continue
    }
    // Cache the successful version check (path + size + mtime) to keep start-up fast.
    try {
      const cached = JSON.parse(readPrivateFile(cacheFile) ?? "null")
      if (cached && cached.bin === bin && cached.size === st.size && cached.mtimeMs === st.mtimeMs && cached.version === want) return { bin, version: want }
    } catch {}
    const version = versionOf(bin)
    if (version === want) {
      try {
        ensurePrivateDir(appPaths().cache)
        writePrivateFile(cacheFile, JSON.stringify({ bin, size: st.size, mtimeMs: st.mtimeMs, version }))
      } catch {}
      return { bin, version }
    }
    tried.push(`${name} (reports version ${version ?? "error"}, expected ${want})`)
  }
  throw new Error(`No working OpenCode ${want} engine binary for linux-${process.arch}. Tried: ${tried.join("; ")}`)
}

// ---------------------------------------------------------------- environment
const RESTORED = [
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
  "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
]

/**
 * OpenCode installs its plugin SDK (@opencode-ai/plugin and ~30 dependencies) from npm into every
 * config directory on start-up, unless node_modules exists and package-lock.json already lists it.
 * Eazen Agent's plugin does not use that SDK, so the isolated config directory is pre-seeded:
 * no npm download and no ~2 minute CPU-bound first start. Existing files are never overwritten.
 */
function seedEngineConfigDir(configHome) {
  const dir = path.join(configHome, "opencode")
  ensurePrivateDir(dir)
  fs.mkdirSync(path.join(dir, "node_modules"), { recursive: true, mode: 0o700 })
  const lock = path.join(dir, "package-lock.json")
  if (!fs.existsSync(lock)) {
    const version = pinnedEngineVersion()
    writePrivateFile(
      lock,
      JSON.stringify({ name: "opencode-config", lockfileVersion: 3, requires: true, packages: { "": { dependencies: { "@opencode-ai/plugin": version } } } }, null, 2) + "\n",
    )
  }
  if (!fs.existsSync(path.join(dir, "package.json"))) writePrivateFile(path.join(dir, "package.json"), "{}\n")
}

export function engineEnvironment({ directory, permissionMode, disableProjectConfig, label, credentialMode }) {
  const p = appPaths()
  for (const dir of [p.engineData, p.engineConfigHome, p.engineCache, p.engineState]) ensurePrivateDir(dir)
  seedEngineConfigDir(p.engineConfigHome)
  const modes = permissionModes()
  if (!modes.modes[permissionMode]) throw new Error(`Unknown permission mode '${permissionMode}'.`)
  const env = { ...process.env }
  // The user's own values are restored for agent-executed commands by the plugin.
  const restore = Object.fromEntries(RESTORED.map((name) => [name, process.env[name] ?? ""]))
  for (const name of RESTORED) delete env[name]
  Object.assign(env, {
    // Isolated OpenCode directories: never reads/writes the user's own OpenCode install.
    XDG_DATA_HOME: p.engineData,
    XDG_CONFIG_HOME: p.engineConfigHome,
    XDG_CACHE_HOME: p.engineCache,
    XDG_STATE_HOME: p.engineState,
    OPENCODE_CONFIG: p.engineConfig,
    OPENCODE_PERMISSION: JSON.stringify(modes.modes[permissionMode].permission),
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1",
    OPENCODE_ENABLE_EXA: "1",
    DEEPSEEK_AGENT_PERMISSION_MODE: permissionMode,
    DEEPSEEK_AGENT_RESTORE_ENV: JSON.stringify(restore),
    DEEPSEEK_AGENT_SETUP_HINT: "Run `eazen-agent --set-default` to configure a DeepSeek API key.",
    // The key itself is passed on file descriptor 3 (never in the environment).
    DEEPSEEK_AGENT_KEY_FD: "3",
    DEEPSEEK_AGENT_KEY_LABEL: label,
    DEEPSEEK_AGENT_KEY_MODE: credentialMode,
    // OpenCode resolves its project directory from PWD before the real cwd.
    PWD: directory,
  })
  if (disableProjectConfig) env.OPENCODE_DISABLE_PROJECT_CONFIG = "1"
  else delete env.OPENCODE_DISABLE_PROJECT_CONFIG
  for (const name of ["DEEPSEEK_API_KEY", "EAZEN_AGENT_API_KEY", "DEEPSEEK_AGENT_KEY_HANDOFF"]) delete env[name]
  return env
}

// ---------------------------------------------------------------- process tracking (/proc)
function readStat(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, "utf8")
    const f = s.slice(s.lastIndexOf(")") + 2).split(" ")
    return { pid: Number(pid), ppid: Number(f[1]), pgid: Number(f[2]), start: f[19] }
  } catch {
    return undefined
  }
}

function descendantsOf(root) {
  const all = []
  for (const name of fs.readdirSync("/proc")) if (/^\d+$/.test(name)) {
    const st = readStat(name)
    if (st) all.push(st)
  }
  const children = new Map()
  for (const st of all) {
    if (!children.has(st.ppid)) children.set(st.ppid, [])
    children.get(st.ppid).push(st)
  }
  const out = []
  const queue = [root]
  while (queue.length) {
    for (const st of children.get(queue.shift()) ?? []) {
      out.push(st)
      queue.push(st.pid)
    }
  }
  return out
}

/** Records the engine's descendants so they can be cleaned up if the engine dies abnormally. */
function createWatchdog(rootPid) {
  const seen = new Map()
  const scan = () => {
    try {
      for (const st of descendantsOf(rootPid)) seen.set(st.pid, st)
    } catch {}
  }
  const timer = setInterval(scan, 250)
  timer.unref()
  scan()
  return {
    scan,
    stop: () => clearInterval(timer),
    /** Terminates recorded descendants that are still alive (same start time = same process). */
    async cleanup() {
      clearInterval(timer)
      const ownPgid = readStat(process.pid)?.pgid
      const alive = () => [...seen.values()].filter((st) => readStat(st.pid)?.start === st.start)
      const targets = alive()
      if (targets.length === 0) return 0
      const signal = (sig) => {
        for (const st of alive()) {
          try {
            if (st.pgid === st.pid && st.pgid !== ownPgid) process.kill(-st.pgid, sig)
            else process.kill(st.pid, sig)
          } catch {}
        }
      }
      signal("SIGTERM")
      for (let i = 0; i < 30 && alive().length; i++) await new Promise((r) => setTimeout(r, 100))
      signal("SIGKILL")
      return targets.length
    },
  }
}

// ---------------------------------------------------------------- running the engine
export function runEngine({ bin, args, directory, env, key }) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd: directory, env, stdio: ["inherit", "inherit", "inherit", "pipe"] })
    child.stdio[3].on("error", () => {})
    child.stdio[3].end(key)
    const watchdog = createWatchdog(child.pid)
    const interactiveTty = Boolean(process.stdin.isTTY)
    let killTimer
    let termTimer
    const escalate = () => {
      if (killTimer) return
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL")
        } catch {}
      }, 10000)
      killTimer.unref()
    }
    const forward = (sig) => () => {
      // Record the engine's current commands BEFORE it may die (OpenCode does not always stop
      // its command process groups when it exits on a signal).
      watchdog.scan()
      // A terminal's Ctrl+C already reaches the engine (same process group); forward only
      // signals that were sent to the launcher alone.
      if (sig === "SIGINT" && interactiveTty) return
      try {
        child.kill(sig)
      } catch {}
      if (sig === "SIGINT") {
        // Cancellation must not depend on the engine honouring SIGINT: escalate.
        if (!termTimer) {
          termTimer = setTimeout(() => {
            try {
              child.kill("SIGTERM")
            } catch {}
            escalate()
          }, 5000)
          termTimer.unref()
        }
        return
      }
      escalate()
    }
    const handlers = { SIGINT: forward("SIGINT"), SIGTERM: forward("SIGTERM"), SIGHUP: forward("SIGHUP"), SIGQUIT: forward("SIGQUIT") }
    for (const [sig, fn] of Object.entries(handlers)) process.on(sig, fn)
    child.on("exit", async (code, signal) => {
      clearTimeout(killTimer)
      clearTimeout(termTimer)
      const cleaned = await watchdog.cleanup()
      for (const [sig, fn] of Object.entries(handlers)) process.off(sig, fn)
      resolve({ code, signal, cleaned })
    })
  })
}

// ---------------------------------------------------------------- history secret scrub
/**
 * OpenCode stores the live output of running commands in its local event log before any plugin
 * hook can redact it. After a session ends, known keys are replaced in the local history database.
 * SQLite secure_delete overwrites the freed content; the WAL is checkpointed and truncated.
 */
export async function scrubHistory(keys) {
  const db = path.join(appPaths().engineData, "opencode", "opencode.db")
  if (!fs.existsSync(db) || keys.length === 0) return { scrubbed: 0, skipped: false }
  const emit = process.emitWarning
  process.emitWarning = () => {} // hide node:sqlite's ExperimentalWarning on some Node versions
  let sqlite
  try {
    sqlite = await import("node:sqlite")
  } catch {
    return { scrubbed: 0, skipped: true }
  } finally {
    process.emitWarning = emit
  }
  const handle = new sqlite.DatabaseSync(db)
  let scrubbed = 0
  try {
    handle.exec("PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;")
    const targets = [
      ["event", "data"],
      ["part", "data"],
      ["message", "data"],
      ["session_message", "data"],
      ["session_input", "prompt"],
    ]
    const tables = new Set(handle.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name))
    for (const key of keys) {
      if (!key || key.length < 12) continue
      for (const [table, column] of targets) {
        if (!tables.has(table)) continue
        const r = handle
          .prepare(`UPDATE "${table}" SET "${column}" = replace("${column}", ?, ?) WHERE instr("${column}", ?) > 0`)
          .run(key, "[REDACTED: DeepSeek API key]", key)
        scrubbed += Number(r.changes)
      }
    }
    try {
      handle.exec("PRAGMA wal_checkpoint(TRUNCATE);")
    } catch {}
    // Rows the engine overwrote during the session leave stale bytes in free pages, which
    // secure_delete does not clean retroactively. If a key is still present anywhere in the
    // files, rebuild the database (skipped while another session holds it open).
    if (keys.some((k) => fileContains(db, k) || fileContains(`${db}-wal`, k))) {
      try {
        handle.exec("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);")
      } catch {}
    }
  } finally {
    handle.close()
  }
  return { scrubbed, skipped: false }
}

/** Streams a file looking for a string (handles matches across chunk boundaries). */
function fileContains(file, needle) {
  if (!needle || needle.length < 12) return false
  let fd
  try {
    fd = fs.openSync(file, "r")
  } catch {
    return false
  }
  try {
    const target = Buffer.from(needle)
    const chunk = Buffer.alloc(1 << 20)
    let carry = Buffer.alloc(0)
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null)
      if (n <= 0) return false
      const buf = Buffer.concat([carry, chunk.subarray(0, n)])
      if (buf.indexOf(target) !== -1) return true
      carry = buf.subarray(Math.max(0, buf.length - target.length + 1))
    }
  } finally {
    fs.closeSync(fd)
  }
}
