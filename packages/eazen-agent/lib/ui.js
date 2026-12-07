// Terminal interaction for the launcher. All launcher UI is written to stderr so that stdout stays
// clean for `--run` output. Prompts are only shown when stdin is a terminal; in non-interactive
// environments the launcher never waits for input.
import readline from "node:readline"

export class Cancelled extends Error {
  constructor() {
    super("Cancelled.")
  }
}

const color = process.stderr.isTTY && !process.env.NO_COLOR && !process.argv.includes("--no-color")
const paint = (code) => (text) => (color ? `\u001b[${code}m${text}\u001b[0m` : String(text))
export const c = {
  cyan: paint("36"),
  dim: paint("2"),
  green: paint("32"),
  red: paint("31"),
  yellow: paint("33"),
  bold: paint("1"),
}

export const isInteractive = () => Boolean(process.stdin.isTTY)
export const say = (text = "") => process.stderr.write(`${text}\n`)

/** Plain (echoed) line input. */
export function ask(question) {
  if (!isInteractive()) return Promise.reject(new Cancelled())
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true })
    let done = false
    rl.on("SIGINT", () => {
      done = true
      rl.close()
      process.stderr.write("\n")
      reject(new Cancelled())
    })
    rl.on("close", () => {
      if (!done) reject(new Cancelled())
    })
    rl.question(question, (answer) => {
      done = true
      rl.close()
      resolve(answer)
    })
  })
}

/** Masked input: characters are shown as '*'; Ctrl+C cancels; Ctrl+U clears; nothing is echoed. */
export function askSecret(question) {
  if (!isInteractive()) return Promise.reject(new Cancelled())
  return new Promise((resolve, reject) => {
    const stdin = process.stdin
    let value = ""
    process.stderr.write(question)
    stdin.setRawMode(true)
    stdin.setEncoding("utf8")
    stdin.resume()
    const finish = (err) => {
      stdin.removeListener("data", onData)
      stdin.setRawMode(false)
      stdin.pause()
      process.stderr.write("\n")
      if (err) reject(err)
      else resolve(value)
    }
    const onData = (chunk) => {
      for (let i = 0; i < chunk.length; i++) {
        const ch = chunk[i]
        if (ch === "\r" || ch === "\n") return finish()
        if (ch === "\u0003" || ch === "\u0004") return finish(new Cancelled())
        if (ch === "\u0015") {
          process.stderr.write("\b \b".repeat(value.length))
          value = ""
          continue
        }
        if (ch === "\u007f" || ch === "\b") {
          if (value.length > 0) {
            value = value.slice(0, -1)
            process.stderr.write("\b \b")
          }
          continue
        }
        if (ch === "\u001b") {
          // skip escape sequences (arrow keys, bracketed paste markers)
          const m = chunk.slice(i).match(/^\u001b(\[[0-9;?]*[ -/]*[@-~]|O.|.)/)
          i += (m ? m[0].length : 1) - 1
          continue
        }
        if (ch < " ") continue
        value += ch
        process.stderr.write("*")
      }
    }
    stdin.on("data", onData)
  })
}

export async function confirm(question, defaultYes = false) {
  const answer = (await ask(`${question} ${defaultYes ? "[Y/n]" : "[y/N]"} `)).trim().toLowerCase()
  if (!answer) return defaultYes
  return answer.startsWith("y")
}

export async function askLabel(question, fallback) {
  const answer = (await ask(`${question} [${fallback}]: `)).replace(/[\r\n\t]/g, " ").trim()
  return (answer || fallback).slice(0, 60)
}
