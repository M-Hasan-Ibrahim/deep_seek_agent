// End-to-end tests of the REAL packaged DeepSeek Agent desktop app against the mock API.
// Driven by tests/run-tests.ps1 (which prepares the sandbox and environment variables).
//
// The app is started with --remote-debugging-port so the test can call the same preload
// bridge the UI uses (window.api.deepseekAgent / awaitInitialization) and then talk to the
// app's own authenticated loopback engine server, exactly like the UI does.
// Prints one line "RESULTS <json>" at the end.
import { spawn, spawnSync } from "node:child_process"
import http from "node:http"
import { readFileSync, existsSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const EXE = process.env.DSA_TEST_DESKTOP_EXE
const LOG = process.env.DSA_TEST_MOCK_LOG
const WS = process.env.DSA_TEST_WS
const SHIM = process.env.DSA_TEST_SHIM
const K = JSON.parse(process.env.DSA_TEST_KEYS)
const RESUMED = process.env.DSA_TEST_RESUMED || ""
const DEBUG_PORT = 9339
const MODEL = { providerID: "deepseek", modelID: "deepseek-flash" }

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const mockFp = (k) => `${k.slice(0, 3)}...${k.slice(-6)}`
const masked = (k) => `${k.slice(0, 3)}********${k.slice(-4)}`
const entries = () => (existsSync(LOG) ? readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [])
const authFor = (tag) => [...new Set(entries().filter((e) => e.kind === "chat" && e.tag === tag).map((e) => e.auth))]

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}
async function test(group, name, fn) {
  const t = Date.now()
  try {
    await fn()
    results.push({ group, name, result: "PASS", detail: "", ms: Date.now() - t })
    console.log(`PASS [${group}] ${name}`)
  } catch (e) {
    const detail = String(e?.message ?? e) + (e?.cause ? ` (cause: ${e.cause?.code ?? ""} ${e.cause?.message ?? e.cause})` : "")
    results.push({ group, name, result: "FAIL", detail, ms: Date.now() - t })
    console.log(`FAIL [${group}] ${name}: ${detail}`)
  }
}

// ---------------------------------------------------------------- app control (CDP)
let app
let cdp
let msgId = 0
const pending = new Map()

async function launch() {
  app = spawn(EXE, [`--remote-debugging-port=${DEBUG_PORT}`], { env: process.env, stdio: "ignore", detached: false })
  let target
  for (let i = 0; i < 120 && !target; i++) {
    await sleep(500)
    try {
      const list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json()
      target = list.find((t) => t.type === "page")
    } catch {}
  }
  assert(target, "desktop window did not appear")
  cdp = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((res, rej) => {
    cdp.onopen = res
    cdp.onerror = rej
  })
  cdp.onmessage = (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m)
      pending.delete(m.id)
    }
  }
  for (let i = 0; i < 120; i++) {
    const ok = await evaluate("typeof window.api?.deepseekAgent?.status === 'function'").catch(() => false)
    if (ok) return
    await sleep(500)
  }
  throw new Error("preload bridge not available")
}

function evaluate(expression) {
  const id = ++msgId
  cdp.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`CDP timeout: ${expression}`)), 120000)
    pending.set(id, (m) => {
      clearTimeout(timer)
      if (m.result?.exceptionDetails) reject(new Error(m.result.exceptionDetails.exception?.description ?? "evaluate failed"))
      else resolve(m.result?.result?.value)
    })
  })
}

async function quit() {
  try {
    cdp?.close()
  } catch {}
  // Graceful close (WM_CLOSE), then make sure nothing is left behind.
  spawnSync("taskkill", ["/IM", "DeepSeek Agent.exe"], { stdio: "ignore" })
  for (let i = 0; i < 40; i++) {
    const r = spawnSync("tasklist", ["/FI", "IMAGENAME eq DeepSeek Agent.exe", "/NH"], { encoding: "utf8" })
    if (!r.stdout.includes("DeepSeek Agent.exe")) return true
    await sleep(500)
  }
  spawnSync("taskkill", ["/F", "/T", "/IM", "DeepSeek Agent.exe"], { stdio: "ignore" })
  return false
}

// ---------------------------------------------------------------- engine server (as the UI uses it)
let server
async function api(method, path, body) {
  const url = new URL(path, server.url)
  url.searchParams.set("directory", WS)
  // node:http without keep-alive: undici's fetch can reuse a socket the server is closing,
  // which surfaces as a spurious ECONNRESET under concurrency.
  const payload = body ? JSON.stringify(body) : undefined
  const res = await new Promise((resolve, reject) => {
    const req = http.request(
      url,
      {
        method,
        agent: false,
        headers: {
          authorization: "Basic " + Buffer.from(`${server.username}:${server.password}`).toString("base64"),
          "content-type": "application/json",
          ...(payload ? { "content-length": Buffer.byteLength(payload) } : {}),
        },
      },
      (r) => {
        let data = ""
        r.setEncoding("utf8")
        r.on("data", (c) => (data += c))
        r.on("end", () => resolve({ status: r.statusCode, text: data }))
      },
    )
    req.on("error", reject)
    req.end(payload)
  })
  const text = res.text
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = text
  }
  return { status: res.status, json }
}

async function newSession(title) {
  const r = await api("POST", "/session", { title })
  assert(r.status === 200 && r.json?.id, `create session failed: ${r.status}`)
  return r.json.id
}

const replied = new Set()
/** Sends a prompt and approves permission requests of this session while it runs. */
async function prompt(sessionID, text, { approve = true } = {}) {
  let done = false
  const approver = (async () => {
    while (!done) {
      await sleep(300)
      if (!approve) continue
      const p = await api("GET", "/permission").catch(() => undefined)
      for (const req of Array.isArray(p?.json) ? p.json : []) {
        if (req.sessionID !== sessionID || replied.has(req.id)) continue
        replied.add(req.id)
        await api("POST", `/permission/${req.id}/reply`, { reply: "once" }).catch(() => replied.delete(req.id))
      }
    }
  })()
  try {
    return await api("POST", `/session/${sessionID}/message`, { parts: [{ type: "text", text }], model: MODEL })
  } finally {
    done = true
    await approver
  }
}

function runShim(args, stdin = "") {
  const r = spawnSync(SHIM, args, { cwd: WS, input: stdin, encoding: "utf8", env: process.env, timeout: 180000 })
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") }
}

function helper(op, payload) {
  const ps = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  const r = spawnSync(ps, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(ROOT, "launcher", "credential-helper.ps1"), op], {
    input: JSON.stringify(payload ?? {}),
    encoding: "utf8",
    env: process.env,
  })
  return JSON.parse(r.stdout)
}

async function waitFor(fn, ms = 15000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return true
    await sleep(300)
  }
  return false
}

// ---------------------------------------------------------------- tests
let S1, S2
try {
  await test("A", "desktop launches standalone (no terminal/dev server) and loads the shared default key", async () => {
    await launch()
    server = await evaluate("window.api.awaitInitialization()")
    assert(server?.url?.startsWith("http://127.0.0.1:"), `unexpected server url ${server?.url}`)
    const st = await evaluate("window.api.deepseekAgent.status()")
    assert(st.default?.fingerprint === masked(K.K2), `desktop default is ${st.default?.fingerprint}, expected ${masked(K.K2)}`)
    assert(!JSON.stringify(st).includes(K.K2), "status response contains the full key")
  })

  await test("A", "desktop conversation uses the same default credential as the terminal", async () => {
    S1 = await newSession("desktop default")
    const r = await prompt(S1, "[[scenario:hello]][[tag:DA1]] hi")
    assert(r.status === 200, `prompt failed: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`)
    const a = authFor("DA1")
    assert(a.length === 1 && a[0] === mockFp(K.K2), `used ${a}`)
  })

  await test("H", "desktop engine server: loopback only and authentication required", async () => {
    const port = new URL(server.url).port
    const r = spawnSync("powershell", ["-NoProfile", "-Command", `@(Get-NetTCPConnection -State Listen -LocalPort ${port} | ForEach-Object { $_.LocalAddress }) -join ','`], { encoding: "utf8" })
    const addrs = r.stdout.trim().split(",").filter(Boolean)
    assert(addrs.length > 0 && addrs.every((a) => a === "127.0.0.1" || a === "::1"), `listening on ${addrs}`)
    const anon = await fetch(new URL("/session", server.url))
    assert(anon.status === 401, `unauthenticated request returned ${anon.status}`)
  })

  await test("C", "session-only key in the desktop: used only by that conversation, default unchanged", async () => {
    S2 = await newSession("desktop temporary")
    const set = await evaluate(`window.api.deepseekAgent.setSessionKey(${JSON.stringify(S2)}, ${JSON.stringify(K.KT)}, "Desktop temp")`)
    assert(set.ok, `setSessionKey failed: ${set.message}`)
    const r = await prompt(S2, "[[scenario:hello]][[tag:DC1]] hi")
    assert(r.status === 200, `prompt failed ${r.status}`)
    assert(authFor("DC1").join() === mockFp(K.KT), `temp session used ${authFor("DC1")}`)
    const st = await evaluate(`window.api.deepseekAgent.status(${JSON.stringify(S2)})`)
    assert(st.active === "session" && st.session?.fingerprint === masked(K.KT), "status does not show the session key")
    assert(st.default?.fingerprint === masked(K.K2), "default changed")
    const stored = helper("status")
    assert(stored.default?.fingerprint === masked(K.K2), "Credential Manager default changed")
  })

  await test("C", "a new terminal session still uses the default while the desktop uses a temporary key", async () => {
    const r = runShim(["--default", "--run", "[[scenario:hello]][[tag:DC2]] hi"])
    assert(r.code === 0, `terminal exit ${r.code}`)
    assert(authFor("DC2").join() === mockFp(K.K2), `terminal used ${authFor("DC2")}`)
  })

  await test("D", "simultaneous desktop conversations with different keys (incl. subagent) stay isolated", async () => {
    const [a, b] = await Promise.all([
      prompt(S1, "[[scenario:wait]][[tag:DD1]] go"),
      prompt(S2, "[[scenario:subagent:DD-sub]][[tag:DD2]] go"),
    ])
    assert(a.status === 200 && b.status === 200, `prompts failed ${a.status}/${b.status}`)
    assert(authFor("DD1").join() === mockFp(K.K2), `default conversation used ${authFor("DD1")}`)
    assert(authFor("DD2").join() === mockFp(K.KT), `temporary conversation used ${authFor("DD2")}`)
    const sub = authFor("DD-sub")
    assert(sub.length >= 1, "subagent made no request")
    assert(sub.join() === mockFp(K.KT), `subagent of the temporary conversation used ${sub}`)
  })

  await test("H", "commands run by the desktop agent do not inherit credentials", async () => {
    const r = await prompt(S2, "[[scenario:envleak]][[tag:DH1]] go")
    assert(r.status === 200, `prompt failed ${r.status}`)
    const e = entries().filter((x) => x.tag === "DH1" && x.step === 1)
    assert(e.length >= 1, "tool result not received")
    const dump = e[0].toolOutputs.join("\n")
    assert(dump.includes("ENVDUMP-END"), `command did not run: ${dump.slice(0, 200)}`)
    for (const k of Object.values(K)) assert(!dump.includes(k), "key visible to agent command")
    assert(!/OPENCODE_SERVER_PASSWORD=\[[^\]]/.test(dump), "server password visible to agent command")
  })

  await test("E", "changing the default in the terminal reaches the desktop; session-only key preserved", async () => {
    const r = runShim(["--set-default", "--run", "[[scenario:hello]][[tag:DE0]] x"], `${K.K1}\nPersonal API\ny\n`)
    assert(r.code === 0, `set-default exit ${r.code}`)
    const ok = await waitFor(async () => (await evaluate("window.api.deepseekAgent.status()")).default?.fingerprint === masked(K.K1))
    assert(ok, "desktop did not pick up the new default")
    await prompt(S1, "[[scenario:hello]][[tag:DE1]] hi")
    await prompt(S2, "[[scenario:hello]][[tag:DE2]] hi")
    const S3 = await newSession("after change")
    await prompt(S3, "[[scenario:hello]][[tag:DE3]] hi")
    assert(authFor("DE1").join() === mockFp(K.K1), `default conversation used ${authFor("DE1")}`)
    assert(authFor("DE3").join() === mockFp(K.K1), `new conversation used ${authFor("DE3")}`)
    assert(authFor("DE2").join() === mockFp(K.KT), `temporary conversation used ${authFor("DE2")}`)
  })

  await test("G", "removed default: default-key conversations fail clearly, session-only conversation keeps working", async () => {
    const rm = helper("remove")
    assert(rm.ok && rm.removed, "remove failed")
    const ok = await waitFor(async () => (await evaluate("window.api.deepseekAgent.status()")).default === null)
    assert(ok, "desktop still shows a default")
    const before = entries().length
    const r = await prompt(S1, "[[scenario:hello]][[tag:DG1]] hi")
    const text = JSON.stringify(r.json)
    assert(/no API key/i.test(text), `no clear error: ${text.slice(0, 300)}`)
    assert(entries().slice(before).filter((e) => e.tag === "DG1").length === 0, "a request was sent without a key")
    await prompt(S2, "[[scenario:hello]][[tag:DG2]] hi")
    assert(authFor("DG2").join() === mockFp(K.KT), `temporary conversation used ${authFor("DG2")}`)
    const set = helper("set", { key: K.K1, label: "Personal API" })
    assert(set.ok, `restoring default failed: ${set.message}`)
  })

  await test("G", "cancelling a running task stops the agent command", async () => {
    await waitFor(async () => (await evaluate("window.api.deepseekAgent.status()")).default?.fingerprint === masked(K.K1))
    const running = prompt(S2, "[[scenario:slow]][[tag:DG3]] go")
    const started = await waitFor(() => {
      const r = spawnSync("powershell", ["-NoProfile", "-Command", "@(Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -match 'Start-Sleep -Seconds 60' }).Count"], { encoding: "utf8" })
      return Number(r.stdout.trim()) > 0
    }, 30000)
    assert(started, "slow command did not start")
    const ab = await api("POST", `/session/${S2}/abort`)
    assert(ab.status === 200, `abort returned ${ab.status}`)
    await running
    const stopped = await waitFor(() => {
      const r = spawnSync("powershell", ["-NoProfile", "-Command", "@(Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -match 'Start-Sleep -Seconds 60' }).Count"], { encoding: "utf8" })
      return Number(r.stdout.trim()) === 0
    }, 15000)
    assert(stopped, "the cancelled command is still running")
  })

  await test("J", "restart: history survives, session-only key is NOT persisted, terminal conversations visible", async () => {
    const graceful = await quit()
    assert(graceful, "app did not exit gracefully")
    await launch()
    server = await evaluate("window.api.awaitInitialization()")
    const list = await api("GET", "/session")
    const ids = (Array.isArray(list.json) ? list.json : []).map((s) => s.id)
    assert(ids.includes(S1) && ids.includes(S2), "desktop conversations missing after restart")
    if (RESUMED) assert(ids.includes(RESUMED), "conversation created in the terminal is not visible in the desktop")
    const st = await evaluate(`window.api.deepseekAgent.status(${JSON.stringify(S2)})`)
    assert(st.session === null && st.active === "default", "temporary key survived a restart")
    const msgs = await api("GET", `/session/${S1}/message`)
    assert(Array.isArray(msgs.json) && msgs.json.length >= 6, `S1 history incomplete (${msgs.json?.length})`)
  })

  await test("J", "a terminal conversation can be continued in the desktop (uses the desktop's current key)", async () => {
    assert(RESUMED, "no terminal session id provided")
    const r = await prompt(RESUMED, "[[scenario:hello]][[tag:DJ1]] continue")
    assert(r.status === 200, `prompt failed ${r.status}`)
    assert(authFor("DJ1").join() === mockFp(K.K1), `used ${authFor("DJ1")}`)
  })

  const savedPanel = await evaluate("localStorage.getItem('deepseek-agent.history-panel.open')")
  await test("J", "history panel: open by default, lists desktop + terminal conversations, toggles, opens a conversation", async () => {
    // Start from a fresh state (the user's own setting is restored afterwards).
    await evaluate("localStorage.removeItem('deepseek-agent.history-panel.open'); location.reload()")
    await sleep(3000)
    const panel = () => evaluate("!!document.querySelector('[data-component=deepseek-history-panel]')")
    const ids = () => evaluate("[...document.querySelectorAll('[data-component=deepseek-history-item]')].map(e => e.dataset.sessionId)")
    assert(await waitFor(panel, 15000), "history panel not visible by default")
    assert(await waitFor(async () => (await ids()).includes(S1), 20000), "desktop conversation missing from the history panel")
    if (RESUMED) assert((await ids()).includes(RESUMED), "terminal conversation missing from the history panel")
    // title-bar toggle closes and reopens it
    await evaluate("document.querySelector('[aria-label=\"Toggle conversation history\"]').click()")
    assert(await waitFor(async () => !(await panel()), 5000), "toggle did not close the panel")
    await evaluate("document.querySelector('[aria-label=\"Toggle conversation history\"]').click()")
    assert(await waitFor(panel, 5000), "toggle did not reopen the panel")
    // Ctrl+Shift+B (sidebar.toggle command)
    await evaluate("document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'B', code: 'KeyB', ctrlKey: true, shiftKey: true, bubbles: true }))")
    const viaKey = await waitFor(async () => !(await panel()), 5000)
    if (!viaKey) throw new Error("Ctrl+Shift+B did not toggle the panel")
    await evaluate("document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'B', code: 'KeyB', ctrlKey: true, shiftKey: true, bubbles: true }))")
    assert(await waitFor(panel, 5000), "Ctrl+Shift+B did not reopen the panel")
    // clicking an entry opens that conversation
    await evaluate(`document.querySelector('[data-component=deepseek-history-item][data-session-id="${S1}"]').click()`)
    // The renderer routes in memory, so check the app's own route state: the opened conversation
    // becomes the active one (highlighted in the panel) and shows its title in a tab.
    assert(
      await waitFor(async () => !!(await evaluate(`document.querySelector('[data-session-id="${S1}"].bg-v2-background-bg-layer-04')`)), 10000),
      "clicking the entry did not open (activate) the conversation",
    )
    // the close (x) button hides it and the state survives a restart
    await evaluate("document.querySelector('[data-component=deepseek-history-panel] [aria-label=\"Close history panel\"]').click()")
    assert(await waitFor(async () => !(await panel()), 5000), "close button did not hide the panel")
    await quit()
    await launch()
    await sleep(4000)
    assert(!(await panel()), "closed state was not remembered after restart")
    await evaluate("document.querySelector('[aria-label=\"Toggle conversation history\"]').click()")
    assert(await waitFor(panel, 5000), "panel did not reopen after restart")
  })
  if (savedPanel !== null) await evaluate(`localStorage.setItem('deepseek-agent.history-panel.open', ${JSON.stringify(savedPanel)})`).catch(() => {})
} finally {
  const clean = await quit()
  results.push({ group: "G", name: "desktop exits cleanly without orphaned processes", result: clean ? "PASS" : "FAIL", detail: clean ? "" : "had to force-kill", ms: 0 })
  console.log("RESULTS " + JSON.stringify(results))
}
