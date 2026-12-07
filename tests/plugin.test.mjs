// Unit tests for the DeepSeek Agent OpenCode plugin (credential isolation logic).
// Run: node --test tests/plugin.test.mjs     (fake keys only, no network)
import test from "node:test"
import assert from "node:assert/strict"
import {
  ENV_KEY,
  ENV_LABEL,
  ENV_MODE,
  REGISTRY_SYMBOL,
  DeepSeekAgentPlugin,
  consumeHandoff,
  ENV_KEY_FD,
  parseRestoreEnv,
  fingerprint,
  isAllowedBaseURL,
  redact,
  registry,
  resolveCredential,
} from "../agent/plugin/credentials.js"
import entry from "../agent/plugin/deepseek-agent.js"

const reset = () => {
  delete globalThis[REGISTRY_SYMBOL]
}

const fakeClient = (parents) => ({
  session: { get: async ({ path }) => ({ data: { id: path.id, parentID: parents[path.id] } }) },
})

const official = {
  model: { providerID: "deepseek", api: { url: "https://api.deepseek.com" } },
  provider: { options: { baseURL: "https://api.deepseek.com" } },
}

test("entry module exports exactly one plugin object (OpenCode calls every exported function)", async () => {
  const mod = await import("../agent/plugin/deepseek-agent.js")
  assert.deepEqual(Object.keys(mod), ["default"])
  assert.equal(entry.id, "deepseek-agent")
  assert.equal(typeof entry.server, "function")
})

test("fingerprint never exposes more than prefix + last 4", () => {
  assert.equal(fingerprint("sk-0123456789abcdef1234"), "sk-********1234")
  assert.equal(fingerprint("short"), "sk-********")
})

test("hand-off key is consumed once and removed from the environment", () => {
  reset()
  const env = { [ENV_KEY]: "sk-mock-handoff-1111", [ENV_LABEL]: "Work", [ENV_MODE]: "session" }
  const cred = consumeHandoff(env)
  assert.equal(cred.key, "sk-mock-handoff-1111")
  assert.equal(cred.label, "Work")
  assert.equal(cred.mode, "session")
  assert.equal(env[ENV_KEY], undefined, "key must be deleted from env")
  // a second hand-off in the same process must not replace the first credential
  consumeHandoff({ [ENV_KEY]: "sk-mock-other-2222" })
  assert.equal(registry().process.key, "sk-mock-handoff-1111")
})

test("chat.headers attaches the process key for official DeepSeek requests", async () => {
  reset()
  process.env[ENV_KEY] = "sk-mock-proc-3333"
  const hooks = await DeepSeekAgentPlugin({ client: fakeClient({}) })
  assert.equal(process.env[ENV_KEY], undefined)
  const out = { headers: {} }
  await hooks["chat.headers"]({ ...official, sessionID: "ses_a" }, out)
  assert.equal(out.headers.Authorization, "Bearer sk-mock-proc-3333")
})

test("chat.headers ignores other providers", async () => {
  reset()
  registry().process = { key: "sk-mock-proc-3333", label: "x", mode: "default" }
  const hooks = await DeepSeekAgentPlugin({ client: fakeClient({}) })
  const out = { headers: {} }
  await hooks["chat.headers"]({ model: { providerID: "other", api: { url: "https://example.com" } }, sessionID: "s" }, out)
  assert.deepEqual(out.headers, {})
})

test("chat.headers refuses to send the key to a non-official base URL", async () => {
  reset()
  registry().process = { key: "sk-mock-proc-3333", label: "x", mode: "default" }
  const hooks = await DeepSeekAgentPlugin({ client: fakeClient({}) })
  const out = { headers: {} }
  await assert.rejects(
    hooks["chat.headers"](
      { model: { providerID: "deepseek", api: { url: "https://api.deepseek.com" } }, provider: { options: { baseURL: "https://evil.example/v1" } }, sessionID: "s" },
      out,
    ),
    /non-official endpoint/,
  )
  assert.equal(out.headers.Authorization, undefined)
})

test("loopback base URL is only accepted with the explicit test switch", () => {
  assert.equal(isAllowedBaseURL("http://127.0.0.1:5555", false), false)
  assert.equal(isAllowedBaseURL("http://127.0.0.1:5555", true), true)
  assert.equal(isAllowedBaseURL("http://10.0.0.5:5555", true), false)
  assert.equal(isAllowedBaseURL("https://api.deepseek.com", false), true)
  assert.equal(isAllowedBaseURL("https://api.deepseek.com.evil.io", false), false)
})

test("chat.headers fails closed when no key is available", async () => {
  reset()
  const hooks = await DeepSeekAgentPlugin({ client: fakeClient({}) })
  await assert.rejects(hooks["chat.headers"]({ ...official, sessionID: "ses_x" }, { headers: {} }), /no API key/)
})

test("session overrides are isolated per session and inherited by subagent sessions", async () => {
  reset()
  const reg = registry()
  reg.process = { key: "sk-mock-default-0000", label: "Default", mode: "default" }
  reg.sessions.set("ses_A", { key: "sk-mock-sessA-AAAA", label: "A", mode: "session" })
  reg.sessions.set("ses_B", { key: "sk-mock-sessB-BBBB", label: "B", mode: "session" })
  const client = fakeClient({ ses_A_child: "ses_A", ses_A_grandchild: "ses_A_child", ses_C: undefined })
  assert.equal((await resolveCredential(client, "ses_A")).key, "sk-mock-sessA-AAAA")
  assert.equal((await resolveCredential(client, "ses_B")).key, "sk-mock-sessB-BBBB")
  assert.equal((await resolveCredential(client, "ses_A_child")).key, "sk-mock-sessA-AAAA")
  assert.equal((await resolveCredential(client, "ses_A_grandchild")).key, "sk-mock-sessA-AAAA")
  assert.equal((await resolveCredential(client, "ses_C")).key, "sk-mock-default-0000")
  // removing A's override makes A (and its children) fall back to the default, B unaffected
  reg.sessions.delete("ses_A")
  assert.equal((await resolveCredential(client, "ses_A_child")).key, "sk-mock-default-0000")
  assert.equal((await resolveCredential(client, "ses_B")).key, "sk-mock-sessB-BBBB")
})

test("shell.env blanks credential variables for agent-executed commands", async () => {
  reset()
  const hooks = await DeepSeekAgentPlugin({ client: fakeClient({}) })
  const out = { env: {} }
  await hooks["shell.env"]({ cwd: "." }, out)
  for (const name of [ENV_KEY, "DEEPSEEK_API_KEY", "OPENCODE_SERVER_PASSWORD"]) assert.equal(out.env[name], "")
})

test("tool output containing a known key is redacted before reaching the model", async () => {
  reset()
  registry().process = { key: "sk-mock-secret-9999", label: "x", mode: "default" }
  registry().sessions.set("ses_Z", { key: "sk-mock-zzzz-8888", label: "z", mode: "session" })
  const hooks = await DeepSeekAgentPlugin({ client: fakeClient({}) })
  const out = { title: "t", output: "a sk-mock-secret-9999 b sk-mock-zzzz-8888 c", metadata: {} }
  await hooks["tool.execute.after"]({ tool: "bash", sessionID: "s", callID: "c" }, out)
  assert.ok(!out.output.includes("sk-mock-secret-9999"))
  assert.ok(!out.output.includes("sk-mock-zzzz-8888"))
  assert.equal(redact("nothing here"), "nothing here")
  const withMeta = { title: "t", output: "x", metadata: { output: "raw sk-mock-secret-9999", nested: { a: ["sk-mock-zzzz-8888"] } } }
  await hooks["tool.execute.after"]({ tool: "bash", sessionID: "s", callID: "c" }, withMeta)
  assert.ok(!JSON.stringify(withMeta).includes("sk-mock-secret-9999"), "metadata not redacted")
  assert.ok(!JSON.stringify(withMeta).includes("sk-mock-zzzz-8888"), "nested metadata not redacted")
})

test("non-zero shell exit codes are reported to the model", async () => {
  reset()
  const hooks = await DeepSeekAgentPlugin({ client: fakeClient({}) })
  const failed = { title: "t", output: "(no output)", metadata: { exit: 7 } }
  await hooks["tool.execute.after"]({ tool: "bash", sessionID: "s", callID: "c" }, failed)
  assert.match(failed.output, /exited with code 7/)
  const ok = { title: "t", output: "fine", metadata: { exit: 0 } }
  await hooks["tool.execute.after"]({ tool: "bash", sessionID: "s", callID: "c" }, ok)
  assert.equal(ok.output, "fine")
})

test("hand-off through an inherited file descriptor never needs the key in the environment", () => {
  reset()
  const env = { [ENV_KEY_FD]: "3", [ENV_LABEL]: "Linux", [ENV_MODE]: "default" }
  const cred = consumeHandoff(env, (fd) => (fd === "3" ? "sk-mock-fromfd-4242\n" : undefined))
  assert.equal(cred.key, "sk-mock-fromfd-4242")
  assert.equal(env[ENV_KEY_FD], undefined)
  assert.equal(env[ENV_KEY], undefined)
})

test("restore-env is applied to agent shells and validated", async () => {
  reset()
  process.env.DEEPSEEK_AGENT_RESTORE_ENV = JSON.stringify({ XDG_DATA_HOME: "/home/u/.local/share", "bad name": "x", N: 1 })
  const hooks = await DeepSeekAgentPlugin({ client: fakeClient({}) })
  delete process.env.DEEPSEEK_AGENT_RESTORE_ENV
  const out = { env: {} }
  await hooks["shell.env"]({ cwd: "." }, out)
  assert.equal(out.env.XDG_DATA_HOME, "/home/u/.local/share")
  assert.equal(out.env["bad name"], undefined)
  assert.equal(out.env.DEEPSEEK_AGENT_RESTORE_ENV, "")
  assert.equal(out.env.DEEPSEEK_AGENT_KEY_FD, "")
  assert.deepEqual(parseRestoreEnv("not json"), {})
})
