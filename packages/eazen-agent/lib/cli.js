// Eazen Agent command-line launcher.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { loadSettings, modelCatalog, packageJson, permissionModes, resolveModel, saveSettings, UsageError, writeEngineConfig, PACKAGE_ROOT } from "./config.js"
import { preferredStore, secretServiceAvailable, storeByKind, vault } from "./credentials.js"
import { fingerprint, keyFormatError, redactText, validateKey } from "./deepseek.js"
import { engineEnvironment, pinnedEngineVersion, resolveEngine, runEngine, scrubHistory } from "./engine.js"
import { appPaths, ensurePrivateDir } from "./paths.js"
import { ask, askLabel, askSecret, c, Cancelled, confirm, isInteractive, say } from "./ui.js"

const KEY_URL = "https://platform.deepseek.com/api_keys"

const HELP = () => `Eazen Agent ${packageJson().version} — AI coding agent for the terminal, powered by DeepSeek

USAGE
  eazen-agent [options] [directory]

Without options an API-key menu is shown, then the interactive agent starts in the
current directory (or in [directory]).

KEYS
  --default              Start immediately with the default API key (no menu)
  --temporary            Ask for a session-only API key (masked, never saved), then start
  --set-default          Validate and save a new default API key, then start
  --remove-default       Delete the saved default API key
  --store <store>        Where --set-default saves the key: auto | secret-service | vault
  --label <name>         Label for a temporary key

AGENT
  -m, --model <id>       deepseek-flash | deepseek-v4-pro   (see --list-models)
  --plan                 Read-only / planning mode
  --mode <mode>          readonly | approval (default) | trusted
  --trusted              Trusted workspace (autonomous; risky operations still ask)
  -c, --continue         Continue the most recent conversation in this directory
  -s, --session <id>     Resume a specific conversation
  --run "<task>"         Run one task non-interactively (approval prompts are declined)

NON-INTERACTIVE / CI (the key is never accepted as a command-line argument)
  EAZEN_AGENT_API_KEY=…  Use the key from this environment variable for this run
  --api-key-file <path>  Read the key from a file (should be chmod 600)
  --api-key-stdin        Read the key from standard input

OTHER
  --list-models          Show the available models
  --doctor               Diagnostics (never prints secrets)
  --completions <shell>  Print a bash or zsh completion script
  --purge-data           Delete Eazen Agent settings, history and the saved key (asks first)
  --allow-root           Allow running as root (not recommended)
  --no-color             Plain output
  -v, --version          Show versions
  -h, --help             Show this help

Tools run locally as your user; inference runs remotely on the DeepSeek API: prompts, code
context and relevant tool output are sent to DeepSeek. The package is free; DeepSeek API usage
may be charged to your DeepSeek account. Get a key at ${KEY_URL}`

function banner() {
  const line = c.cyan("-".repeat(44))
  say(line)
  say(c.bold("                EAZEN AGENT"))
  say(c.dim("          Powered by DeepSeek"))
  say(line)
}

// ---------------------------------------------------------------- argument parsing
export function parseArgs(argv) {
  const o = { action: "menu", engineArgs: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new UsageError(`Option ${a} requires a value.`)
      return argv[++i]
    }
    switch (a) {
      case "-h":
      case "--help":
        o.action = "help"
        break
      case "-v":
      case "--version":
        o.action = "version"
        break
      case "--doctor":
        o.action = "doctor"
        break
      case "--list-models":
        o.action = "list-models"
        break
      case "--default":
        o.action = "default"
        break
      case "--temporary":
        o.action = "temporary"
        break
      case "--set-default":
        o.action = "set-default"
        break
      case "--remove-default":
        o.action = "remove-default"
        break
      case "--purge-data":
        o.action = "purge"
        break
      case "--completions":
        o.action = "completions"
        o.shell = next()
        break
      case "-m":
      case "--model":
        o.model = next()
        break
      case "--mode":
        o.mode = next()
        break
      case "--plan":
        o.mode = "readonly"
        break
      case "--trusted":
      case "--auto":
        o.mode = "trusted"
        break
      case "--label":
        o.label = next()
        break
      case "--store":
        o.store = next()
        break
      case "--run":
        o.run = next()
        break
      case "-c":
      case "--continue":
        o.engineArgs.push("--continue")
        break
      case "-s":
      case "--session":
        o.engineArgs.push("--session", next())
        break
      case "--api-key-file":
        o.keyFile = next()
        break
      case "--api-key-stdin":
        o.keyStdin = true
        break
      case "--allow-root":
        o.allowRoot = true
        break
      case "--yes":
        o.yes = true
        break
      case "--no-color":
        break
      case "--":
        if (i + 1 < argv.length) o.directory = argv[++i]
        break
      default:
        if (a.startsWith("-")) throw new UsageError(`Unknown option '${a}'. Run 'eazen-agent --help'.`)
        if (o.directory) throw new UsageError(`Only one directory may be given ('${o.directory}', '${a}').`)
        o.directory = a
    }
  }
  return o
}

// ---------------------------------------------------------------- directories
export function resolveDirectory(arg) {
  // Keep the logical path the user sees (symlinks) when PWD matches the real cwd.
  let cwd = process.cwd()
  const pwd = process.env.PWD
  try {
    if (pwd && path.isAbsolute(pwd) && fs.realpathSync(pwd) === fs.realpathSync(cwd)) cwd = pwd
  } catch {}
  const dir = arg ? path.resolve(cwd, arg) : cwd
  let st
  try {
    st = fs.statSync(dir)
  } catch {
    throw new UsageError(`Directory not found: ${dir}`)
  }
  if (!st.isDirectory()) throw new UsageError(`Not a directory: ${dir}`)
  return dir
}

function projectConfigMarkers(directory) {
  const found = []
  let dir = directory
  const globalDir = path.join(os.homedir(), ".config", "opencode")
  while (dir) {
    for (const name of ["opencode.json", "opencode.jsonc", ".opencode"]) {
      const p = path.join(dir, name)
      if (fs.existsSync(p) && !p.startsWith(globalDir)) found.push(p)
    }
    if (fs.existsSync(path.join(dir, ".git"))) break
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return found
}

async function confirmProjectTrust(directory, settings) {
  if (settings.trustProjectConfig) return true
  const markers = projectConfigMarkers(directory)
  if (markers.length === 0) return true
  const root = path.dirname(markers[0])
  if (settings.trustedProjects.includes(root)) return true
  if (!isInteractive()) return false
  say("")
  say(c.yellow("This project contains its own OpenCode configuration:"))
  for (const m of markers) say(`  ${m}`)
  say("Project configuration can add plugins, MCP servers and commands that run code on your computer.")
  if (await confirm("Trust this project and load its configuration?", false)) {
    if (await confirm("Remember this decision for this project?", true)) {
      settings.trustedProjects = [...new Set([...settings.trustedProjects, root])]
      saveSettings(settings)
    }
    return true
  }
  say(c.dim("Project configuration will be ignored for this session."))
  return false
}

// ---------------------------------------------------------------- credentials
function describeDefault(settings) {
  const d = settings.defaultCredential
  if (d?.fingerprint) return d
  // settings.json may have been deleted while the vault still exists
  try {
    const meta = vault.meta()
    if (meta) return { store: "vault", label: meta.label, fingerprint: meta.fingerprint }
  } catch {}
  return undefined
}

async function validateWithMessage(key, model) {
  say(c.dim("Validating the key with the official DeepSeek API (free balance/models check)..."))
  const r = await validateKey(key, { model })
  say(r.ok ? c.green(`  OK - ${r.message}`) : c.red(`  FAILED - ${r.message}`))
  return r
}

async function askNewPassphrase() {
  say("")
  say(c.yellow("No system keyring is available, so the key will be stored in an encrypted vault."))
  say(`The vault (${appPaths().vault}) is encrypted with AES-256-GCM using a key derived from your`)
  say("passphrase (scrypt). The passphrase is never stored: you will need it whenever the default")
  say("key is used. If you forget it, delete the vault and set the key again.")
  for (let attempt = 0; attempt < 3; attempt++) {
    const p1 = await askSecret("New vault passphrase (min. 8 characters): ")
    if (p1.length < 8) {
      say(c.red("Too short."))
      continue
    }
    const p2 = await askSecret("Repeat the passphrase: ")
    if (p1 !== p2) {
      say(c.red("The passphrases do not match."))
      continue
    }
    return p1
  }
  throw new Error("No passphrase set; the default key was NOT saved.")
}

async function loadDefaultKey(settings) {
  const d = describeDefault(settings)
  if (!d) return undefined
  const store = storeByKind(d.store)
  if (!store) return undefined
  if (store.kind === "secret-service") {
    if (!secretServiceAvailable()) throw new Error("The default key is stored in the system keyring, but no keyring is available in this session (e.g. over SSH). Use --temporary, or move the key to the vault with --set-default --store vault.")
    const key = store.get()
    if (!key) throw new Error("The default key is missing from the system keyring. Run 'eazen-agent --set-default'.")
    return { key, label: d.label, mode: "default" }
  }
  if (!isInteractive()) throw new Error("The default key is in the passphrase-protected vault, which cannot be unlocked without a terminal. In CI use EAZEN_AGENT_API_KEY, --api-key-file or --api-key-stdin.")
  for (let attempt = 1; attempt <= 3; attempt++) {
    const pass = await askSecret(`Vault passphrase for '${d.label}': `)
    say(c.dim("Unlocking..."))
    try {
      return { key: vault.unlock(pass), label: d.label, mode: "default" }
    } catch (e) {
      say(c.red(e.message))
    }
  }
  throw new Error("Could not unlock the vault.")
}

async function setNewDefault(settings, model, storeChoice) {
  const key = (await askSecret("New default DeepSeek API key (input hidden): ")).trim()
  const fmt = keyFormatError(key)
  if (fmt && process.env.DEEPSEEK_AGENT_ALLOW_LOOPBACK_BASEURL !== "1") {
    say(c.red(fmt))
    return undefined
  }
  const label = await askLabel("Name for this key", "Personal API")
  const r = await validateWithMessage(key, model)
  if (!r.ok) {
    say(c.yellow("The default key was NOT changed."))
    return undefined
  }
  const old = describeDefault(settings)
  const question = old
    ? `Replace the current default ${old.label} (${old.fingerprint}) with '${label}' (${fingerprint(key)})?`
    : `Save '${label}' (${fingerprint(key)}) as the default key?`
  if (!(await confirm(question, true))) {
    say(c.yellow("Cancelled. The default key was NOT changed."))
    return undefined
  }
  const store = preferredStore(storeChoice || settings.credentialStore)
  if (store.kind === "vault") vault.write(key, label, await askNewPassphrase())
  else store.set(key, label)
  if (old && old.store !== store.kind) storeByKind(old.store)?.remove()
  settings.defaultCredential = { store: store.kind, label, fingerprint: fingerprint(key) }
  saveSettings(settings)
  say(c.green(`Default key saved in the ${store.title} as '${label}' (${fingerprint(key)}).`))
  say(c.dim("New sessions will use it. Sessions that are already running keep their key."))
  return { key, label, mode: "default" }
}

async function temporaryKey(model, label) {
  const key = (await askSecret("Session-only DeepSeek API key (input hidden, not saved): ")).trim()
  const fmt = keyFormatError(key)
  if (fmt && process.env.DEEPSEEK_AGENT_ALLOW_LOOPBACK_BASEURL !== "1") {
    say(c.red(fmt))
    return undefined
  }
  const name = label || (await askLabel("Optional label for this session", "Session key"))
  const r = await validateWithMessage(key, model)
  if (!r.ok && !(await confirm("Use this key anyway?", false))) return undefined
  return { key, label: name, mode: "session" }
}

async function firstRun(settings, model) {
  say("")
  say(c.yellow("No default DeepSeek API key is configured yet."))
  say(`Create one at ${KEY_URL}`)
  say("")
  say("[1] Configure a default API key")
  say("[2] Use a temporary API key")
  say("[3] Exit")
  const choice = (await ask("Select an option: ")).trim()
  if (choice === "1") return setNewDefault(settings, model)
  if (choice === "2") return temporaryKey(model)
  return undefined
}

async function menu(settings, directory, model, mode) {
  for (;;) {
    banner()
    say("")
    say(`Working directory: ${directory}`)
    const d = describeDefault(settings)
    if (!d) {
      say(c.yellow("Default API: (not configured)"))
      say(c.dim(`Model: ${model}    Permissions: ${mode}`))
      return firstRun(settings, model)
    }
    say(`Default API: ${d.label} (${d.fingerprint})${d.store === "vault" ? c.dim("  [encrypted vault: passphrase required]") : ""}`)
    say(c.dim(`Model: ${model}    Permissions: ${mode}`))
    say("")
    say("[1] Use default API key")
    say("[2] Use another API key for this session only")
    say("[3] Change default API key")
    say("[4] Exit")
    say("")
    const choice = (await ask("Select an option: ")).trim()
    say(c.cyan("-".repeat(44)))
    if (choice === "1") return loadDefaultKey(settings)
    if (choice === "2") {
      const cred = await temporaryKey(model)
      if (cred) return cred
    } else if (choice === "3") {
      const cred = await setNewDefault(settings, model)
      if (cred) return cred
    } else if (choice === "4") return undefined
    else say(c.yellow("Please enter 1, 2, 3 or 4."))
    say("")
  }
}

function readKeyFile(file) {
  const st = fs.statSync(file)
  if (!st.isFile()) throw new UsageError(`${file} is not a regular file.`)
  if ((st.mode & 0o077) !== 0) process.stderr.write(c.yellow(`warning: ${file} is readable by other users; use chmod 600.\n`))
  return fs.readFileSync(file, "utf8").trim()
}

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString("utf8").trim()
}

/** Non-interactive key sources (CI). Never command-line arguments. */
async function externalKey(o) {
  if (o.keyStdin) {
    if (process.stdin.isTTY) throw new UsageError("--api-key-stdin expects the key on a pipe, e.g. from a secret manager.")
    return { key: await readStdin(), label: "key from stdin", mode: "session" }
  }
  if (o.keyFile) return { key: readKeyFile(o.keyFile), label: `key file ${path.basename(o.keyFile)}`, mode: "session" }
  const env = process.env.EAZEN_AGENT_API_KEY
  delete process.env.EAZEN_AGENT_API_KEY
  if (env) return { key: env.trim(), label: "EAZEN_AGENT_API_KEY", mode: "session" }
  return undefined
}

// ---------------------------------------------------------------- other actions
async function doctor() {
  const { runDoctor } = await import("./doctor.js")
  return runDoctor()
}

function printCompletions(shell) {
  const file = { bash: "eazen-agent.bash", zsh: "_eazen-agent" }[shell]
  if (!file) throw new UsageError("Supported shells: bash, zsh")
  process.stdout.write(fs.readFileSync(path.join(PACKAGE_ROOT, "completions", file), "utf8"))
}

async function purge(o) {
  const p = appPaths()
  const dirs = [p.config, p.data, p.cache, p.state, p.runtime].filter((d) => fs.existsSync(d))
  say("This permanently deletes Eazen Agent data:")
  for (const d of dirs) say(`  ${d}`)
  say("  and the default key in the system keyring (if any).")
  if (!o.yes) {
    if (!isInteractive()) throw new UsageError("Refusing to delete without a terminal; add --yes to confirm.")
    const answer = (await ask("Type 'delete' to continue: ")).trim()
    if (answer !== "delete") {
      say("Nothing was deleted.")
      return 0
    }
  }
  try {
    if (secretServiceAvailable()) storeByKind("secret-service").remove()
  } catch {}
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
  say(c.green("Eazen Agent data deleted. To remove the program itself: npm uninstall -g eazen-agent"))
  return 0
}

async function rootGuard(o) {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) return true
  say(c.red(c.bold("WARNING: Eazen Agent is running as root.")))
  say(c.red("The agent can create, modify and delete files and run commands with full system privileges."))
  say(c.red("Run it as a normal user and approve privileged commands individually instead."))
  if (o.allowRoot) return true
  if (!isInteractive()) {
    say("Refusing to start as root without a terminal; pass --allow-root to override.")
    return false
  }
  return (await ask("Type 'run as root' to continue anyway: ")).trim() === "run as root"
}

// ---------------------------------------------------------------- main
export async function main(argv) {
  if (process.platform !== "linux") {
    say("Eazen Agent supports Linux (including WSL2). On Windows use the DeepSeek Agent installer.")
    return 1
  }
  let o
  try {
    o = parseArgs(argv)
    switch (o.action) {
      case "help":
        process.stdout.write(HELP() + "\n")
        return 0
      case "version":
        process.stdout.write(`Eazen Agent ${packageJson().version}\nOpenCode engine ${pinnedEngineVersion()} (pinned)\nNode.js ${process.version}\n`)
        return 0
      case "list-models":
        for (const m of modelCatalog().models) process.stdout.write(`${m.id.padEnd(18)} ${m.title} - ${m.description}\n`)
        return 0
      case "doctor":
        return await doctor()
      case "completions":
        printCompletions(o.shell)
        return 0
      case "purge":
        return await purge(o)
    }

    const settings = loadSettings()
    const model = o.model ? resolveModel(o.model) : settings.model
    const mode = o.mode || settings.permissionMode
    const modes = permissionModes()
    if (!modes.modes[mode]) throw new UsageError(`Unknown permission mode '${mode}'. Use readonly, approval or trusted.`)
    const directory = resolveDirectory(o.directory)

    if (o.action === "remove-default") {
      const d = describeDefault(settings)
      if (!d) {
        say("No default API key is configured.")
        return 0
      }
      if (!o.yes && !(await confirm(`Delete the default key '${d.label}' (${d.fingerprint}) from the ${storeByKind(d.store)?.title}?`, false))) return 0
      storeByKind(d.store)?.remove()
      settings.defaultCredential = null
      saveSettings(settings)
      say(c.green("Default key removed. Session history and settings were kept."))
      return 0
    }

    if (!(await rootGuard(o))) return 1

    let cred = await externalKey(o)
    if (!cred) {
      if (!isInteractive() && o.action !== "default" && o.action !== "menu") {
        throw new UsageError(`${o.action === "set-default" ? "--set-default" : "--temporary"} needs a terminal. In CI use EAZEN_AGENT_API_KEY, --api-key-file or --api-key-stdin.`)
      }
      if (o.action === "default" || (o.action === "menu" && !isInteractive())) {
        cred = await loadDefaultKey(settings)
        if (!cred) {
          if (!isInteractive()) throw new UsageError(`No default API key is configured. Run 'eazen-agent --set-default' in a terminal, or provide EAZEN_AGENT_API_KEY (get a key at ${KEY_URL}).`)
          say(c.yellow("No default API key is configured."))
          cred = await firstRun(settings, model)
        }
      } else if (o.action === "temporary") cred = await temporaryKey(model, o.label)
      else if (o.action === "set-default") cred = await setNewDefault(settings, model, o.store)
      else cred = await menu(settings, directory, model, mode)
    }
    if (!cred) {
      say("Exiting.")
      return 0
    }

    const trusted = await confirmProjectTrust(directory, settings)
    ensurePrivateDir(appPaths().data)
    writeEngineConfig(settings)
    const engine = resolveEngine()
    say("")
    say(c.cyan(`Starting Eazen Agent in ${directory}`))
    say(c.dim(`  API: ${cred.label} (${fingerprint(cred.key)}) - ${cred.mode === "session" ? "session-only key (not saved)" : "default key"}`))
    say(c.dim(`  Model: ${model}   Permissions: ${modes.modes[mode].title}`))
    say(c.dim("  Tools run locally; prompts, code context and tool output are sent to the DeepSeek API."))
    say("")
    const args = o.run ? ["run", "--model", model, ...o.engineArgs, o.run] : [directory, "--model", model, ...o.engineArgs]
    const env = engineEnvironment({ directory, permissionMode: mode, disableProjectConfig: !trusted, label: cred.label, credentialMode: cred.mode })
    const result = await runEngine({ bin: engine.bin, args, directory, env, key: cred.key })
    try {
      await scrubHistory([cred.key])
    } catch (e) {
      say(c.yellow(`warning: could not scrub the local history: ${redactText(e.message)}`))
    }
    cred.key = undefined
    if (result.cleaned > 0) say(c.dim(`Stopped ${result.cleaned} leftover process(es) started by the agent.`))
    if (result.signal) return 128 + (os.constants.signals[result.signal] ?? 1)
    return result.code ?? 1
  } catch (e) {
    if (e instanceof Cancelled) {
      say("Cancelled.")
      return 130
    }
    say(c.red(`eazen-agent: ${redactText(e?.message ?? e)}`))
    return e instanceof UsageError ? 2 : 1
  }
}
