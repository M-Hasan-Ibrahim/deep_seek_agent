// `eazen-agent --doctor`: environment, dependency, configuration and connectivity diagnostics.
// Never prints secrets (keys only as sk-********1234) and never unlocks the vault.
import fs from "node:fs"
import os from "node:os"
import { loadSettings, packageJson, pluginPath } from "./config.js"
import { secretServiceAvailable, vault, which } from "./credentials.js"
import { baseURL, probe } from "./deepseek.js"
import { enginePackageNames, pinnedEngineVersion, resolveEngine } from "./engine.js"
import { appPaths } from "./paths.js"
import { c } from "./ui.js"

export async function runDoctor() {
  let fail = 0
  let warn = 0
  const out = (status, name, detail = "") => {
    if (status === "FAIL") fail++
    if (status === "WARN") warn++
    const color = { PASS: c.green, WARN: c.yellow, FAIL: c.red, INFO: c.dim }[status]
    process.stdout.write(`${color(`[${status}]`)} ${name}${detail ? ` - ${detail}` : ""}\n`)
  }
  out("INFO", "Eazen Agent", `${packageJson().version}`)
  let osName = os.type()
  try {
    osName = fs.readFileSync("/etc/os-release", "utf8").match(/^PRETTY_NAME="?([^"\n]*)/m)?.[1] ?? osName
  } catch {}
  const wsl = /microsoft/i.test(os.release())
  out("INFO", "System", `${osName}, kernel ${os.release()}${wsl ? " (WSL)" : ""}, ${process.arch}`)
  const [major, minor] = process.versions.node.split(".").map(Number)
  if (major > 22 || (major === 22 && minor >= 13)) out("PASS", "Node.js", process.version)
  else out("FAIL", "Node.js", `${process.version}; 22.13 or newer is required`)
  if (typeof process.getuid === "function" && process.getuid() === 0) out("WARN", "User", "running as root is not recommended")
  else out("PASS", "User", `${os.userInfo().username} (not root)`)

  try {
    out("INFO", "Engine candidates", enginePackageNames().join(", "))
    const engine = resolveEngine()
    out("PASS", "Agent engine", `OpenCode ${engine.version} at ${engine.bin}`)
  } catch (e) {
    out("FAIL", "Agent engine", e.message)
  }
  if (fs.existsSync(pluginPath())) out("PASS", "Credential plugin", pluginPath())
  else out("FAIL", "Credential plugin", `missing: ${pluginPath()}`)

  const p = appPaths()
  for (const [name, dir] of [["Config", p.config], ["Data", p.data], ["Cache", p.cache], ["State", p.state]]) {
    try {
      const st = fs.lstatSync(dir)
      const mode = (st.mode & 0o777).toString(8)
      if (st.isSymbolicLink() || (st.mode & 0o077) !== 0) out("WARN", `${name} directory`, `${dir} (mode ${mode}; expected 700)`)
      else out("PASS", `${name} directory`, `${dir} (mode ${mode})`)
    } catch {
      out("INFO", `${name} directory`, `${dir} (not created yet)`)
    }
  }

  const settings = loadSettings()
  out("INFO", "Settings", `model=${settings.model} permissionMode=${settings.permissionMode} credentialStore=${settings.credentialStore}`)
  const ss = secretServiceAvailable()
  out(ss ? "PASS" : "INFO", "System keyring (Secret Service)", ss ? "available" : `not available${which("secret-tool") ? "" : " (secret-tool not installed)"}; the encrypted vault is used`)
  const d = settings.defaultCredential ?? (vault.exists() ? { store: "vault", ...vault.meta() } : null)
  if (d) out("PASS", "Default API key", `${d.label} (${d.fingerprint}) in ${d.store === "vault" ? "encrypted vault (passphrase required)" : "system keyring"}`)
  else out("WARN", "Default API key", "not configured - run 'eazen-agent --set-default'")
  if (process.env.DEEPSEEK_API_KEY || process.env.EAZEN_AGENT_API_KEY) {
    out("WARN", "Environment", "a DeepSeek key is set in an environment variable; it is not passed to agent commands, but prefer --set-default")
  }

  const others = (process.env.PATH || "").split(":").filter((dir) => dir && fs.existsSync(`${dir}/eazen-agent`))
  if (others.length > 1) out("WARN", "Command", `several eazen-agent commands on PATH: ${others.join(", ")}`)
  else if (others.length === 1) out("PASS", "Command", `${others[0]}/eazen-agent`)

  const r = await probe()
  if (r.status === 0) out("FAIL", "DeepSeek API reachable", `${baseURL()} - ${r.error}`)
  else out("PASS", "DeepSeek API reachable", `${baseURL()} (HTTP ${r.status} for an unauthenticated probe, as expected)`)

  process.stdout.write(`\nSummary: ${fail} failure(s), ${warn} warning(s).\n`)
  return fail > 0 ? 1 : 0
}
