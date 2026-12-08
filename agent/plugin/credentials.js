// DeepSeek Agent credential logic (library used by ./deepseek-agent.js) for OpenCode (pinned engine version: see docs/VERSIONS.md).
//
// Responsibilities (and nothing else):
//   1. Take the API key that the launcher / desktop app handed to this engine process,
//      keep it ONLY in memory and remove the transient hand-off variable from process.env,
//      so commands, MCP servers and LSP servers started by the agent do not inherit it.
//   2. Attach the correct key to every DeepSeek request via the `chat.headers` hook.
//      The provider itself is configured with a non-working placeholder key, so a
//      request can never silently fall back to some other credential (fail closed).
//   3. Support per-session overrides (used by the desktop app for "session-only" keys),
//      including subagent (child) sessions, which inherit their root session's key.
//   4. Blank credential variables in the environment of agent-executed shells and redact
//      known keys from tool output before it is sent to the model.
//
// Plain ESM JavaScript with no dependencies: it runs both in the Bun-based CLI engine and
// in the Node-based Electron sidecar of the desktop app.

import { closeSync, readFileSync } from "node:fs"

export const REGISTRY_SYMBOL = Symbol.for("deepseek-agent.credentials.v1")
export const ENV_KEY = "DEEPSEEK_AGENT_KEY_HANDOFF"
export const ENV_LABEL = "DEEPSEEK_AGENT_KEY_LABEL"
export const ENV_MODE = "DEEPSEEK_AGENT_KEY_MODE"
// Optional (Linux launcher): the key is written to an inherited pipe instead of the environment,
// so it never appears in /proc/<pid>/environ. Value = file descriptor number (not a secret).
export const ENV_KEY_FD = "DEEPSEEK_AGENT_KEY_FD"
// Optional: JSON {NAME: value} restored for agent-executed shells (e.g. the user's own XDG_*
// directories, which the launcher overrides only for the engine). "" means unset/empty.
export const ENV_RESTORE = "DEEPSEEK_AGENT_RESTORE_ENV"
// Optional: product-specific text telling users how to configure a key.
export const ENV_SETUP_HINT = "DEEPSEEK_AGENT_SETUP_HINT"
export const PROVIDER_ID = "deepseek"
// Variables that must never reach agent-executed processes.
export const SCRUBBED_ENV = [ENV_KEY, ENV_KEY_FD, "DEEPSEEK_API_KEY", "EAZEN_AGENT_API_KEY", "OPENCODE_SERVER_PASSWORD"]
export const REDACTION = "[REDACTED: DeepSeek API key]"

export function fingerprint(key) {
  if (typeof key !== "string" || key.length < 8) return "sk-********"
  return `${key.slice(0, 3)}********${key.slice(-4)}`
}

/** Shared in-memory registry. The desktop sidecar populates the same object. */
export function registry() {
  const g = globalThis
  if (!g[REGISTRY_SYMBOL]) {
    g[REGISTRY_SYMBOL] = {
      // { key, label, mode: "default" | "session" } used by sessions without an override
      process: undefined,
      // sessionID -> { key, label, mode: "session" }
      sessions: new Map(),
      // sessionID -> parentID | null (cache)
      parents: new Map(),
    }
  }
  return g[REGISTRY_SYMBOL]
}

function readKeyFromFd(raw) {
  const fd = Number(raw)
  if (!Number.isInteger(fd) || fd < 3) return undefined
  let key
  try {
    key = readFileSync(fd, "utf8")
  } catch {
    key = undefined
  }
  try {
    closeSync(fd)
  } catch {}
  return key
}

/** Consume the hand-off (environment variable or inherited pipe) exactly once per process. */
export function consumeHandoff(env = process.env, readFd = readKeyFromFd) {
  const reg = registry()
  const fromFd = env[ENV_KEY_FD] && !reg.process ? readFd(env[ENV_KEY_FD]) : undefined
  delete env[ENV_KEY_FD]
  const key = fromFd || env[ENV_KEY]
  if (key && !reg.process) {
    reg.process = {
      key: key.trim(),
      label: (env[ENV_LABEL] || "DeepSeek API").slice(0, 80),
      mode: env[ENV_MODE] === "session" ? "session" : "default",
    }
  }
  // Remove the secret from this process's environment so children cannot inherit it.
  delete env[ENV_KEY]
  return reg.process
}

function knownKeys() {
  const reg = registry()
  const keys = new Set()
  if (reg.process?.key) keys.add(reg.process.key)
  for (const c of reg.sessions.values()) if (c?.key) keys.add(c.key)
  return [...keys].filter((k) => k.length >= 8)
}

/** Redacts known keys in every string of a (JSON-like) value, in place where possible. */
export function redactDeep(value, depth = 0) {
  if (typeof value === "string") return redact(value)
  if (!value || typeof value !== "object" || depth > 8) return value
  for (const k of Object.keys(value)) value[k] = redactDeep(value[k], depth + 1)
  return value
}

export function redact(text) {
  if (typeof text !== "string" || !text) return text
  let out = text
  for (const k of knownKeys()) out = out.split(k).join(REDACTION)
  return out
}

async function parentOf(client, sessionID) {
  const reg = registry()
  if (reg.parents.has(sessionID)) return reg.parents.get(sessionID)
  let parent = null
  try {
    const res = await client?.session?.get?.({ path: { id: sessionID } })
    parent = res?.data?.parentID ?? null
  } catch {
    parent = null
  }
  reg.parents.set(sessionID, parent)
  return parent
}

/** Resolve the credential for a session: own override -> ancestor override -> process key. */
export async function resolveCredential(client, sessionID) {
  const reg = registry()
  let id = sessionID
  for (let depth = 0; id && depth < 32; depth++) {
    const override = reg.sessions.get(id)
    if (override?.key) return { ...override, scope: id === sessionID ? "session" : "inherited" }
    id = await parentOf(client, id)
  }
  return reg.process?.key ? { ...reg.process, scope: "process" } : undefined
}

// The key is only ever attached to requests that go to the official DeepSeek API.
// A hostile project config cannot redirect the key by changing the provider baseURL.
export const OFFICIAL_BASE_URLS = ["https://api.deepseek.com", "https://api.deepseek.com/v1", "https://api.deepseek.com/beta"]
export const ENV_ALLOW_LOOPBACK = "DEEPSEEK_AGENT_ALLOW_LOOPBACK_BASEURL" // automated tests only

export function effectiveBaseURL(input) {
  const opts = input?.provider?.options ?? input?.provider?.info?.options ?? {}
  const url = typeof opts.baseURL === "string" && opts.baseURL !== "" ? opts.baseURL : input?.model?.api?.url
  return typeof url === "string" ? url.replace(/\/+$/, "") : undefined
}

export function isAllowedBaseURL(url, allowLoopback = false) {
  if (!url) return false
  if (OFFICIAL_BASE_URLS.includes(url)) return true
  if (allowLoopback) {
    try {
      const u = new URL(url)
      return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost")
    } catch {
      return false
    }
  }
  return false
}

export function parseRestoreEnv(raw) {
  if (!raw) return {}
  try {
    const value = JSON.parse(raw)
    if (!value || typeof value !== "object" || Array.isArray(value)) return {}
    return Object.fromEntries(Object.entries(value).filter(([k, v]) => /^[A-Z_][A-Z0-9_]*$/.test(k) && typeof v === "string"))
  } catch {
    return {}
  }
}

export const DeepSeekAgentPlugin = async ({ client }) => {
  consumeHandoff()
  const allowLoopback = process.env[ENV_ALLOW_LOOPBACK] === "1"
  const restore = parseRestoreEnv(process.env[ENV_RESTORE])
  const setupHint =
    process.env[ENV_SETUP_HINT] ||
    "Run `deepseek --set-default` in PowerShell or use Settings > DeepSeek API in the desktop app."
  return {
    "chat.headers": async (input, output) => {
      const providerID = input?.model?.providerID ?? input?.provider?.info?.id ?? input?.provider?.id
      if (providerID !== PROVIDER_ID) return
      const base = effectiveBaseURL(input)
      if (!isAllowedBaseURL(base, allowLoopback)) {
        throw new Error(
          `DeepSeek Agent: refusing to send the API key to a non-official endpoint (${base ?? "unknown"}). ` +
            "Only https://api.deepseek.com is allowed; check project or user opencode configuration.",
        )
      }
      const cred = await resolveCredential(client, input.sessionID)
      if (!cred) {
        throw new Error(
          "DeepSeek Agent: no API key is available for this session. " + setupHint,
        )
      }
      output.headers["Authorization"] = `Bearer ${cred.key}`
    },
    "shell.env": async (_input, output) => {
      for (const [name, value] of Object.entries(restore)) output.env[name] = value
      for (const name of SCRUBBED_ENV) output.env[name] = ""
      output.env[ENV_LABEL] = ""
      output.env[ENV_MODE] = ""
      output.env[ENV_RESTORE] = ""
      output.env[ENV_SETUP_HINT] = ""
    },
    "tool.execute.after": async (input, output) => {
      // OpenCode keeps the shell exit code only in UI metadata; tell the model about failures too.
      const exit = output?.metadata?.exit
      if (input?.tool === "bash" && typeof exit === "number" && exit !== 0 && typeof output.output === "string") {
        output.output += `\n\n<shell_metadata>\nCommand exited with code ${exit} (failure).\n</shell_metadata>`
      }
      // Redact before the result is sent to the model AND before it is stored in history
      // (OpenCode keeps a copy of the output in the tool metadata).
      if (output && typeof output.output === "string") output.output = redact(output.output)
      if (output && typeof output.title === "string") output.title = redact(output.title)
      if (output && output.metadata && typeof output.metadata === "object") redactDeep(output.metadata)
    },
    event: async ({ event }) => {
      // Keep the parent cache warm for subagent sessions and clean up deleted sessions.
      const info = event?.properties?.info
      if (event?.type === "session.created" && info?.id) registry().parents.set(info.id, info.parentID ?? null)
      if (event?.type === "session.deleted" && info?.id) {
        registry().parents.delete(info.id)
        registry().sessions.delete(info.id)
      }
    },
  }
}


