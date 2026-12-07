// Default-credential storage for Linux.
//
//  * "secret-service": the desktop keyring (GNOME Keyring, KWallet, KeePassXC, ...) through
//    libsecret's official `secret-tool` CLI. The secret is passed on stdin, never as an argument.
//    Only used when `secret-tool` exists AND a Secret Service answers on the session D-Bus.
//  * "vault": an encrypted file for headless machines, SSH sessions, Kali without a keyring, etc.
//    AES-256-GCM (authenticated encryption) with a key derived from a user passphrase by scrypt,
//    both from Node's built-in OpenSSL bindings. The passphrase is never stored; it is asked for
//    whenever the vault is unlocked.
//
// There is deliberately NO plaintext fallback.
import { spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import { fingerprint } from "./deepseek.js"
import { appPaths, readPrivateFile, removeFileIfExists, writePrivateFile } from "./paths.js"

const SERVICE = () => process.env.EAZEN_AGENT_CREDENTIAL_SERVICE || "eazen-agent"
const ACCOUNT = "default"

// ---------------------------------------------------------------- Secret Service (secret-tool)
export function which(cmd) {
  for (const dir of (process.env.PATH || "").split(":")) {
    if (!dir) continue
    try {
      fs.accessSync(`${dir}/${cmd}`, fs.constants.X_OK)
      return `${dir}/${cmd}`
    } catch {}
  }
  return undefined
}

function secretTool(args, input, timeout = 30000) {
  const bin = which("secret-tool")
  if (!bin) return { status: 127, stdout: "", stderr: "secret-tool not found" }
  const r = spawnSync(bin, args, { input, encoding: "utf8", timeout, env: { ...process.env, EAZEN_AGENT_API_KEY: "" } })
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut: r.error?.code === "ETIMEDOUT" }
}

let secretServiceCache
/** True only if secret-tool exists and a Secret Service actually answers. */
export function secretServiceAvailable() {
  if (secretServiceCache !== undefined) return secretServiceCache
  if (process.env.EAZEN_AGENT_DISABLE_SECRET_SERVICE === "1" || !process.env.DBUS_SESSION_BUS_ADDRESS || !which("secret-tool")) {
    return (secretServiceCache = false)
  }
  // A search for a non-existent item exits 0/1 quietly when the service works; errors mention D-Bus.
  const r = secretTool(["search", "service", `${SERVICE()}-probe`, "account", "probe"], "", 5000)
  secretServiceCache = !r.timedOut && (r.status === 0 || r.status === 1) && !/dbus|secrets|autolaunch|not provided/i.test(r.stderr)
  return secretServiceCache
}

const secretService = {
  kind: "secret-service",
  title: "system keyring (Secret Service)",
  get() {
    const r = secretTool(["lookup", "service", SERVICE(), "account", ACCOUNT])
    if (r.timedOut) throw new Error("The system keyring did not answer (is it locked or waiting for an unlock prompt?).")
    if (r.status !== 0 || !r.stdout) return undefined
    return r.stdout.replace(/\r?\n$/, "")
  },
  set(key, label) {
    const r = secretTool(["store", `--label=Eazen Agent: ${label}`, "service", SERVICE(), "account", ACCOUNT], key)
    if (r.status !== 0) throw new Error(`Could not store the key in the system keyring: ${r.stderr.trim() || `exit ${r.status}`}`)
  },
  remove() {
    secretTool(["clear", "service", SERVICE(), "account", ACCOUNT])
  },
}

// ---------------------------------------------------------------- Encrypted vault
const KDF = { name: "scrypt", N: 2 ** 17, r: 8, p: 1, keyLength: 32 }

function deriveKey(passphrase, salt, kdf) {
  return crypto.scryptSync(passphrase.normalize("NFKC"), salt, kdf.keyLength, {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    maxmem: 256 * 1024 * 1024,
  })
}

function aadOf(doc) {
  // Metadata and parameters are authenticated (tampering makes decryption fail).
  return Buffer.from(JSON.stringify({ format: doc.format, version: doc.version, kdf: doc.kdf, cipher: doc.cipher, meta: doc.meta }))
}

export const vault = {
  kind: "vault",
  title: "encrypted vault (passphrase)",
  exists() {
    return readPrivateFile(appPaths().vault) !== undefined
  },
  meta() {
    const raw = readPrivateFile(appPaths().vault)
    if (!raw) return undefined
    try {
      return JSON.parse(raw).meta
    } catch {
      throw new Error(`The credential vault ${appPaths().vault} is corrupted.`)
    }
  },
  unlock(passphrase) {
    const raw = readPrivateFile(appPaths().vault)
    if (!raw) return undefined
    const doc = JSON.parse(raw)
    if (doc.format !== "eazen-agent-vault" || doc.version !== 1 || doc.cipher !== "aes-256-gcm" || doc.kdf?.name !== "scrypt") {
      throw new Error("Unsupported credential vault format.")
    }
    const key = deriveKey(passphrase, Buffer.from(doc.kdf.salt, "base64"), doc.kdf)
    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(doc.iv, "base64"))
      decipher.setAAD(aadOf(doc))
      decipher.setAuthTag(Buffer.from(doc.tag, "base64"))
      const plain = Buffer.concat([decipher.update(Buffer.from(doc.ciphertext, "base64")), decipher.final()])
      return JSON.parse(plain.toString("utf8")).key
    } catch {
      throw new Error("Wrong passphrase (or the vault was modified).")
    } finally {
      key.fill(0)
    }
  },
  write(apiKey, label, passphrase) {
    const salt = crypto.randomBytes(16)
    const iv = crypto.randomBytes(12)
    const doc = {
      format: "eazen-agent-vault",
      version: 1,
      kdf: { ...KDF, salt: salt.toString("base64") },
      cipher: "aes-256-gcm",
      meta: { label, fingerprint: fingerprint(apiKey), createdAt: new Date().toISOString() },
    }
    const key = deriveKey(passphrase, salt, doc.kdf)
    try {
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv)
      cipher.setAAD(aadOf(doc))
      const ct = Buffer.concat([cipher.update(JSON.stringify({ key: apiKey }), "utf8"), cipher.final()])
      doc.iv = iv.toString("base64")
      doc.tag = cipher.getAuthTag().toString("base64")
      doc.ciphertext = ct.toString("base64")
    } finally {
      key.fill(0)
    }
    writePrivateFile(appPaths().vault, JSON.stringify(doc, null, 2) + "\n")
  },
  remove() {
    return removeFileIfExists(appPaths().vault)
  },
}

export { secretService }

/** Store used for NEW default keys: explicit choice, else keyring if usable, else vault. */
export function preferredStore(choice) {
  const c = choice || process.env.EAZEN_AGENT_CREDENTIAL_STORE || "auto"
  if (c === "vault") return vault
  if (c === "secret-service") {
    if (!secretServiceAvailable()) throw new Error("No usable Secret Service (system keyring) was found in this session.")
    return secretService
  }
  if (c !== "auto") throw new Error(`Unknown credential store '${c}' (use auto, secret-service or vault).`)
  return secretServiceAvailable() ? secretService : vault
}

export function storeByKind(kind) {
  if (kind === "secret-service") return secretService
  if (kind === "vault") return vault
  return undefined
}
