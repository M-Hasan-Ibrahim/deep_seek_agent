// Non-secret settings and the generated OpenCode engine configuration.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { baseURL } from "./deepseek.js"
import { appPaths, ensurePrivateDir, readPrivateFile, writePrivateFile } from "./paths.js"

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const ENGINE_DIR = path.join(PACKAGE_ROOT, "engine")
// Not a key. The plugin attaches the real key per request; a request without it fails (fail closed).
const PLACEHOLDER_KEY = "dsa-placeholder-key-managed-by-deepseek-agent-plugin"

export const packageJson = () => JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"))
export const pluginPath = () => path.join(ENGINE_DIR, "plugin", "deepseek-agent.js")
export const modelCatalog = () => JSON.parse(fs.readFileSync(path.join(ENGINE_DIR, "config", "models.json"), "utf8"))
export const permissionModes = () => JSON.parse(fs.readFileSync(path.join(ENGINE_DIR, "config", "permission-modes.json"), "utf8"))

const DEFAULTS = {
  schemaVersion: 1,
  model: "deepseek/deepseek-flash",
  permissionMode: "approval",
  trustProjectConfig: false,
  trustedProjects: [],
  credentialStore: "auto",
  // { store: "secret-service" | "vault", label, fingerprint } — never the key itself
  defaultCredential: null,
}

export function loadSettings() {
  const raw = readPrivateFile(appPaths().settings)
  let data = {}
  if (raw) {
    try {
      data = JSON.parse(raw)
    } catch {
      process.stderr.write(`warning: ${appPaths().settings} is not valid JSON; using defaults.\n`)
    }
  }
  const s = { ...DEFAULTS, ...data }
  if (!String(s.model).includes("/")) s.model = `deepseek/${s.model}`
  if (!Array.isArray(s.trustedProjects)) s.trustedProjects = []
  return s
}

export function saveSettings(settings) {
  ensurePrivateDir(appPaths().config)
  writePrivateFile(appPaths().settings, JSON.stringify(settings, null, 2) + "\n")
}

export function resolveModel(value) {
  const bare = String(value).replace(/^deepseek\//, "")
  const ids = modelCatalog().models.map((m) => m.id)
  if (!ids.includes(bare)) throw new UsageError(`Unknown model '${value}'. Available: ${ids.join(", ")}`)
  return `deepseek/${bare}`
}

export class UsageError extends Error {}

/** Writes the OpenCode config used by the engine. Contains no secrets. */
export function writeEngineConfig(settings = loadSettings()) {
  const modes = permissionModes()
  const p = appPaths()
  ensurePrivateDir(p.config)
  const config = {
    $schema: "https://opencode.ai/config.json",
    model: settings.model,
    small_model: "deepseek/deepseek-flash",
    enabled_providers: ["deepseek"],
    share: "disabled",
    autoupdate: false,
    plugin: [pathToFileURL(pluginPath()).href],
    provider: { deepseek: { options: { apiKey: PLACEHOLDER_KEY, baseURL: baseURL() } } },
    permission: modes.modes[modes.default].permission,
  }
  writePrivateFile(p.engineConfig, JSON.stringify(config, null, 2) + "\n")
  return p.engineConfig
}
