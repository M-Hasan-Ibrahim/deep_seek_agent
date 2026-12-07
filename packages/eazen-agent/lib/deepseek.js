// DeepSeek API helpers: key validation with the cheapest official operations (both free):
//   GET /user/balance  -> authentication + balance
//   GET /models        -> availability of the configured model
// Bounded retries with exponential backoff for network errors, 429 and 5xx only.
export const PRODUCTION_BASE_URL = "https://api.deepseek.com"

export function baseURL() {
  // Automated tests point the agent at a local mock; only honoured for loopback http URLs and
  // only together with the explicit test switch.
  const override = process.env.DEEPSEEK_AGENT_BASE_URL
  if (process.env.DEEPSEEK_AGENT_ALLOW_LOOPBACK_BASEURL === "1" && override) {
    const u = new URL(override)
    if (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost")) return override.replace(/\/+$/, "")
    throw new Error("DEEPSEEK_AGENT_BASE_URL must be a loopback http URL.")
  }
  return PRODUCTION_BASE_URL
}

export function fingerprint(key) {
  if (typeof key !== "string" || key.length < 8) return "sk-********"
  return `${key.slice(0, 3)}********${key.slice(-4)}`
}

export function keyFormatError(key) {
  if (!key) return "The API key is empty."
  if (/\s/.test(key)) return "The API key must not contain spaces or line breaks."
  if (!key.startsWith("sk-")) return "DeepSeek API keys start with 'sk-'."
  if (key.length < 20 || key.length > 200) return "The API key length looks wrong."
  return undefined
}

/** Removes anything that looks like an API key from text before it is displayed or logged. */
export function redactText(text) {
  return String(text ?? "").replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-[REDACTED]")
}

async function get(key, path, timeoutMs) {
  try {
    const res = await fetch(baseURL() + path, {
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    })
    return { status: res.status, body: await res.text() }
  } catch (e) {
    const cause = e?.cause?.code || e?.cause?.message || e?.name || e?.message
    return { status: 0, error: redactText(cause) }
  }
}

export function errorKind(status) {
  if (status === 0) return "network"
  if (status === 401) return "invalid_key"
  if (status === 402) return "insufficient_balance"
  if (status === 429) return "rate_limited"
  if (status === 400 || status === 422) return "bad_request"
  if (status >= 500) return "server_error"
  return "unknown"
}

const RETRYABLE = new Set(["network", "rate_limited", "server_error"])
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function validateKey(key, { model = "deepseek-flash", maxAttempts = 3, timeoutMs = 20000, skipFormat = false } = {}) {
  const formatError = skipFormat || process.env.DEEPSEEK_AGENT_ALLOW_LOOPBACK_BASEURL === "1" ? undefined : keyFormatError(key)
  if (formatError) return { ok: false, kind: "invalid_format", message: formatError }
  let res
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    res = await get(key, "/user/balance", timeoutMs)
    if (res.status === 200 || !RETRYABLE.has(errorKind(res.status))) break
    if (attempt < maxAttempts) await sleep(500 * 2 ** attempt)
  }
  if (res.status !== 200) {
    const kind = errorKind(res.status)
    const message = {
      network: `Network error: could not reach ${baseURL()} (${res.error}).`,
      invalid_key: "Authentication failed: the API key is invalid or was revoked (HTTP 401).",
      insufficient_balance: "The DeepSeek account has insufficient balance (HTTP 402). Top up at https://platform.deepseek.com.",
      rate_limited: "Rate limit reached (HTTP 429). Wait a moment and try again.",
      server_error: `DeepSeek server error (HTTP ${res.status}). The service may be overloaded; try again later.`,
      bad_request: `DeepSeek rejected the request (HTTP ${res.status}).`,
      unknown: `Unexpected response from DeepSeek (HTTP ${res.status}).`,
    }[kind]
    return { ok: false, kind, message }
  }
  let balance
  try {
    balance = JSON.parse(res.body)
  } catch {}
  const balanceText = Array.isArray(balance?.balance_infos)
    ? balance.balance_infos.map((b) => `${b.total_balance} ${b.currency}`).join(", ")
    : "unknown"
  if (balance && balance.is_available === false) {
    return { ok: false, kind: "insufficient_balance", message: `The key is valid but the balance is not sufficient for API calls (balance: ${balanceText}).` }
  }
  const models = await get(key, "/models", timeoutMs)
  if (models.status === 200) {
    let ids = []
    try {
      ids = (JSON.parse(models.body).data ?? []).map((m) => m.id)
    } catch {}
    const bare = model.replace(/^deepseek\//, "")
    if (ids.length > 0 && !ids.includes(bare)) {
      return { ok: false, kind: "invalid_model", message: `The key is valid, but the model '${bare}' is not offered by the API (available: ${ids.join(", ")}).` }
    }
  }
  return { ok: true, kind: "ok", message: `Connection OK. Balance: ${balanceText}` }
}

/** Unauthenticated reachability probe (expects HTTP 401). */
export async function probe(timeoutMs = 15000) {
  return get("sk-eazen-agent-connectivity-probe", "/models", timeoutMs)
}
