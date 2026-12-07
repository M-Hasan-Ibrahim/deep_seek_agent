// XDG Base Directory locations and private file/directory helpers.
// Everything sensitive is created 0700/0600, must be owned by the current user and must not be
// a symlink; writes are atomic (exclusive temp file in the same directory + rename).
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"

export const APP = "eazen-agent"

function xdg(name, fallback) {
  const value = process.env[name]
  // The spec says relative paths must be ignored.
  return value && path.isAbsolute(value) ? value : path.join(os.homedir(), fallback)
}

export function appPaths() {
  const config = path.join(xdg("XDG_CONFIG_HOME", ".config"), APP)
  const data = path.join(xdg("XDG_DATA_HOME", ".local/share"), APP)
  const cache = path.join(xdg("XDG_CACHE_HOME", ".cache"), APP)
  const state = path.join(xdg("XDG_STATE_HOME", ".local/state"), APP)
  const runtimeBase = process.env.XDG_RUNTIME_DIR
  const runtime = runtimeBase && path.isAbsolute(runtimeBase) ? path.join(runtimeBase, APP) : path.join(cache, "run")
  return {
    config,
    data,
    cache,
    state,
    runtime,
    settings: path.join(config, "settings.json"),
    engineConfig: path.join(config, "opencode.json"),
    vault: path.join(data, "credentials.vault"),
    // Isolated OpenCode directories (the user's own OpenCode install is never read or written).
    engineData: path.join(data, "engine"),
    engineConfigHome: path.join(config, "engine"),
    engineCache: path.join(cache, "engine"),
    engineState: path.join(state, "engine"),
  }
}

const uid = () => (typeof process.getuid === "function" ? process.getuid() : -1)

/** Creates (if needed) and verifies a directory that only the current user can access. */
export function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const st = fs.lstatSync(dir)
  if (st.isSymbolicLink()) throw new Error(`Refusing to use ${dir}: it is a symbolic link.`)
  if (!st.isDirectory()) throw new Error(`Refusing to use ${dir}: not a directory.`)
  if (uid() >= 0 && st.uid !== uid()) throw new Error(`Refusing to use ${dir}: owned by another user (uid ${st.uid}).`)
  if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700)
  return dir
}

/** Reads a private file; returns undefined if it does not exist. Rejects unsafe files. */
export function readPrivateFile(file) {
  let st
  try {
    st = fs.lstatSync(file)
  } catch (e) {
    if (e.code === "ENOENT") return undefined
    throw e
  }
  if (st.isSymbolicLink() || !st.isFile()) throw new Error(`Refusing to read ${file}: not a regular file.`)
  if (uid() >= 0 && st.uid !== uid()) throw new Error(`Refusing to read ${file}: owned by another user.`)
  if ((st.mode & 0o077) !== 0) fs.chmodSync(file, 0o600)
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  try {
    return fs.readFileSync(fd, "utf8")
  } finally {
    fs.closeSync(fd)
  }
}

/** Atomically writes a file readable only by the current user. */
export function writePrivateFile(file, content) {
  const dir = path.dirname(file)
  ensurePrivateDir(dir)
  const tmp = path.join(dir, `.${path.basename(file)}.${crypto.randomBytes(6).toString("hex")}.tmp`)
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600)
  try {
    fs.writeFileSync(fd, content)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmp, file)
}

export function removeFileIfExists(file) {
  try {
    fs.unlinkSync(file)
    return true
  } catch (e) {
    if (e.code === "ENOENT") return false
    throw e
  }
}
