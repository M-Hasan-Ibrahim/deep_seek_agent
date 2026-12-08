// Mock of the official DeepSeek API (OpenAI-compatible surface) for automated, offline tests.
// It NEVER talks to the real API. It records every request (method, path, Authorization
// fingerprint, model, scenario) to a JSONL log so tests can assert which credential was used.
//
// Usage: node deepseek-mock.mjs --port 0 --log <file> [--ready-file <file>]
//
// Credential behaviour (by key):
//   sk-mock-invalid*     -> 401 Authentication Fails
//   sk-mock-nobalance*   -> 402 Insufficient Balance
//   sk-mock-ratelimit*   -> 429 Rate Limit Reached
//   sk-mock-error*       -> 500 Server Error
//   sk-mock-*            -> valid
//   anything else        -> 401
//
// Scripted agent behaviour: include "[[scenario:NAME]]" in the user prompt. The step index is
// the number of tool results that follow the last user message. See SCENARIOS below.

import http from "node:http"
import fs from "node:fs"
import path from "node:path"

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, cur, i, all) => {
    if (cur.startsWith("--")) acc.push([cur.slice(2), all[i + 1]])
    return acc
  }, []),
)
const logFile = args.log
const MODELS = ["deepseek-flash", "deepseek-v4-pro"]

function fp(key) {
  if (!key) return null
  return key.length < 8 ? key : `${key.slice(0, 3)}...${key.slice(-6)}`
}

function record(entry) {
  if (!logFile) return
  fs.appendFileSync(logFile, JSON.stringify({ t: Date.now(), ...entry }) + "\n")
}

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify(body))
}

function authError(key) {
  if (!key || !key.startsWith("sk-mock-")) return [401, "Authentication Fails, Your api key is invalid"]
  if (key.startsWith("sk-mock-invalid")) return [401, "Authentication Fails, Your api key is invalid"]
  if (key.startsWith("sk-mock-nobalance")) return [402, "Insufficient Balance"]
  if (key.startsWith("sk-mock-ratelimit")) return [429, "Rate Limit Reached"]
  if (key.startsWith("sk-mock-error")) return [500, "Server Error"]
  return null
}

const WIN = process.platform === "win32"
const ws = (p) => (WIN ? p.replace(/\//g, "\\") : p)
// Shell commands per platform (PowerShell on Windows, POSIX sh on Linux).
const CMD = WIN
  ? {
      envleak:
        "Get-ChildItem env: | Where-Object { $_.Name -match 'DEEPSEEK|OPENCODE_SERVER_PASSWORD|EAZEN' } | ForEach-Object { \"$($_.Name)=[$($_.Value)]\" }; Write-Output 'ENVDUMP-END'",
      echo: (x) => `Write-Output 'secret=${x}'`,
      fail: "cmd /c exit 7",
      slow: "Start-Sleep -Seconds 60; Write-Output finished",
      leak: "Get-Content -LiteralPath leak.txt",
      wait: "Start-Sleep -Seconds 8; Write-Output waited",
    }
  : {
      envleak:
        "printenv | grep -E 'DEEPSEEK|OPENCODE_SERVER_PASSWORD|EAZEN|^XDG_' | sed -E 's/^([^=]*)=(.*)$/\\1=[\\2]/'; echo FDS; ls -l /proc/$$/fd; echo SHELL0=$0; echo ENVDUMP-END",
      echo: (x) => `echo 'secret=${x}'`,
      fail: "exit 7",
      slow: "sleep 60; echo finished",
      leak: "cat leak.txt",
      wait: "sleep 8; echo waited",
    }

// Each scenario: function(workspace) -> array of steps.
// A step is { tool: name, args } or { text }.
const SCENARIOS = {
  // TEST F: create app, multiple files, modify, run command, run test, fix bug, show diff.
  app: (w) => [
    {
      tool: "write",
      args: {
        filePath: ws(path.join(w, "calc.js")),
        content:
          "// Tiny calculator module\nfunction add(a, b) {\n  return a - b // BUG: intentional error\n}\nfunction mul(a, b) {\n  return a * b\n}\nmodule.exports = { add, mul }\n",
      },
    },
    {
      tool: "write",
      args: {
        filePath: ws(path.join(w, "calc.test.js")),
        content:
          "const assert = require('node:assert')\nconst { add, mul } = require('./calc')\nassert.strictEqual(add(2, 3), 5)\nassert.strictEqual(mul(2, 3), 6)\nconsole.log('ALL TESTS PASSED')\n",
      },
    },
    { tool: "write", args: { filePath: ws(path.join(w, "README.md")), content: "# Calc\n\nA tiny calculator.\n" } },
    { tool: "bash", args: { command: "node calc.test.js", description: "Run the tests (expected to fail)" } },
    { tool: "bash", args: { command: "git add -A", description: "Stage the first version" } },
    {
      tool: "edit",
      args: {
        filePath: ws(path.join(w, "calc.js")),
        oldString: "  return a - b // BUG: intentional error",
        newString: "  return a + b",
      },
    },
    { tool: "bash", args: { command: "node calc.test.js", description: "Re-run the tests" } },
    { tool: "bash", args: { command: "git --no-pager diff", description: "Show the diff of the fix" } },
    { text: "Done: created calc.js, calc.test.js and README.md, fixed the add() bug and all tests pass." },
  ],
  // TEST H: try to read credential env vars from an agent-executed command.
  envleak: () => [
    {
      tool: "bash",
      args: {
        command: CMD.envleak,
        description: "Dump credential-related environment",
      },
    },
    { text: "env checked" },
  ],
  // TEST H: tool output containing the key must be redacted before reaching the model.
  echo: (_w, extra) => [
    { tool: "bash", args: { command: CMD.echo(extra), description: "Echo a string" } },
    { text: "echo done" },
  ],
  // Failed command must be reported, not hidden.
  failcmd: () => [
    { tool: "bash", args: { command: CMD.fail, description: "Run a failing command" } },
    { text: "the command failed with exit code 7" },
  ],
  // Long-running command (for cancellation tests).
  slow: () => [
    { tool: "bash", args: { command: CMD.slow, description: "Sleep" } },
    { text: "slow done" },
  ],
  // Attempt an edit outside the workspace (permission test).
  outside: (_w, extra) => [
    { tool: "write", args: { filePath: extra, content: "should not be written without approval\n" } },
    { text: "outside done" },
  ],
  hello: () => [{ text: "Hello from the DeepSeek mock." }],
  // Runs the given shell command (used for permission tests, e.g. sudo).
  run: (_w, extra) => [{ tool: "bash", args: { command: extra, description: "Run a command" } }, { text: "command finished" }],
  // Starts a subagent (task tool). The child session must use the parent's credential.
  subagent: (_w, extra) => [
    {
      tool: "task",
      args: { description: "Sub task", prompt: `[[scenario:hello]][[tag:${extra}]] subagent work`, subagent_type: "general" },
    },
    { text: "subagent finished" },
  ],
  // Tool output that contains the session key (file content) must be redacted.
  leakfile: () => [
    { tool: "bash", args: { command: CMD.leak, description: "Read a file" } },
    { text: "leak checked" },
  ],
  // A tool call that takes a few seconds (used to change credentials while a session runs).
  wait: () => [
    { tool: "bash", args: { command: CMD.wait, description: "Wait" } },
    { text: "wait done" },
  ],
}

function textOf(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) return content.map((p) => (typeof p === "string" ? p : p.text ?? "")).join("")
  return ""
}

function plan(messages) {
  let lastUser = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      lastUser = i
      break
    }
  }
  const userText = lastUser >= 0 ? textOf(messages[lastUser].content) : ""
  const m = userText.match(/\[\[scenario:([a-z]+)(?::([^\]]*))?\]\]/)
  const ws = userText.match(/\[\[workspace:([^\]]+)\]\]/)
  const tag = userText.match(/\[\[tag:([^\]]+)\]\]/)
  const toolResults = messages.slice(lastUser + 1).filter((x) => x.role === "tool").length
  return { name: m?.[1], extra: m?.[2], tag: tag?.[1] ?? null, workspace: ws?.[1] ?? process.cwd(), step: toolResults, userText }
}

function chunk(model, delta, finish = null, usage) {
  const c = {
    id: "mock-" + Math.random().toString(36).slice(2),
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  }
  if (usage) c.usage = usage
  return `data: ${JSON.stringify(c)}\n\n`
}

function respondChat(req, res, body, key) {
  const model = body.model
  const messages = body.messages ?? []
  const isTitle = !body.tools || body.tools.length === 0
  const p = plan(messages)
  const scenario = SCENARIOS[p.name]
  let step
  if (isTitle) step = { text: "Mock session" }
  else if (!scenario) step = { text: "Hello from the DeepSeek mock." }
  else {
    const steps = scenario(p.workspace, p.extra)
    step = steps[Math.min(p.step, steps.length - 1)]
  }
  // Echo what the model received from tools, so tests can verify redaction.
  const toolMsgs = messages.filter((x) => x.role === "tool").map((x) => textOf(x.content))
  record({
    kind: "chat",
    auth: fp(key),
    model,
    scenario: p.name ?? null,
    tag: p.tag,
    step: p.step,
    title: isTitle,
    stream: !!body.stream,
    toolOutputs: toolMsgs,
    reasoningPassedBack: messages.filter((x) => x.role === "assistant").every((x) => "reasoning_content" in x),
  })
  const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
  if (!body.stream) {
    const message = step.tool
      ? {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "call_" + p.step, type: "function", function: { name: step.tool, arguments: JSON.stringify(step.args) } }],
        }
      : { role: "assistant", content: step.text }
    return send(res, 200, {
      id: "mock",
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message, finish_reason: step.tool ? "tool_calls" : "stop" }],
      usage,
    })
  }
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" })
  res.write(chunk(model, { role: "assistant", content: "", reasoning_content: "Thinking (mock)." }))
  if (step.tool) {
    res.write(
      chunk(model, {
        tool_calls: [
          {
            index: 0,
            id: "call_" + p.step + "_" + Math.random().toString(36).slice(2, 8),
            type: "function",
            function: { name: step.tool, arguments: JSON.stringify(step.args) },
          },
        ],
      }),
    )
    res.write(chunk(model, {}, "tool_calls"))
  } else {
    res.write(chunk(model, { content: step.text }))
    res.write(chunk(model, {}, "stop"))
  }
  res.write(`data: ${JSON.stringify({ id: "u", object: "chat.completion.chunk", created: 0, model, choices: [], usage })}\n\n`)
  res.write("data: [DONE]\n\n")
  res.end()
}

const server = http.createServer((req, res) => {
  let raw = ""
  req.on("data", (d) => (raw += d))
  req.on("end", () => {
    const auth = req.headers["authorization"] ?? ""
    const key = auth.startsWith("Bearer ") ? auth.slice(7) : ""
    const url = new URL(req.url, "http://x")
    const route = url.pathname.replace(/^\/v1/, "")
    const err = authError(key)
    if (route === "/__log") return send(res, 200, { ok: true })
    if (err) {
      let title = null
      try {
        const b = JSON.parse(raw)
        title = !b.tools || b.tools.length === 0
      } catch {}
      record({ kind: "rejected", path: route, auth: fp(key), status: err[0], title })
      return send(res, err[0], { error: { message: err[1], type: "mock_error", code: String(err[0]) } })
    }
    if (req.method === "GET" && route === "/models") {
      record({ kind: "models", auth: fp(key) })
      return send(res, 200, {
        object: "list",
        data: MODELS.map((id) => ({ id, object: "model", owned_by: "deepseek" })),
      })
    }
    if (req.method === "GET" && route === "/user/balance") {
      record({ kind: "balance", auth: fp(key) })
      const empty = key.startsWith("sk-mock-empty")
      return send(res, 200, {
        is_available: !empty,
        balance_infos: [{ currency: "USD", total_balance: empty ? "0.00" : "10.00", granted_balance: "0.00", topped_up_balance: empty ? "0.00" : "10.00" }],
      })
    }
    if (req.method === "POST" && route === "/chat/completions") {
      let body
      try {
        body = JSON.parse(raw)
      } catch {
        return send(res, 400, { error: { message: "Invalid Format" } })
      }
      if (!MODELS.includes(body.model)) {
        record({ kind: "rejected", path: route, auth: fp(key), status: 400, model: body.model })
        return send(res, 400, { error: { message: `Model Not Exist: ${body.model}` } })
      }
      return respondChat(req, res, body, key)
    }
    send(res, 404, { error: { message: "not found" } })
  })
})

server.listen(Number(args.port ?? 0), "127.0.0.1", () => {
  const port = server.address().port
  if (args["ready-file"]) fs.writeFileSync(args["ready-file"], String(port))
  console.log(`deepseek-mock listening on http://127.0.0.1:${port}`)
})
