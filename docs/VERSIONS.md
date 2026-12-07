# Dependency and version manifest

The machine-readable manifest is [`versions.json`](../versions.json). All versions below are pinned
and were verified together on 2026-12-07.

| Component | Version | Source | Used for |
|---|---|---|---|
| DeepSeek Agent | 1.0.0 | this repository | launcher, plugin, scripts, desktop patch |
| OpenCode CLI engine | **1.19.6** (`opencode-ai`, pinned in `agent/package.json` + `package-lock.json`) | npm registry (official package of github.com/anomalyco/opencode) | terminal agent |
| OpenCode desktop source | tag **v1.19.6** | github.com/anomalyco/opencode | desktop app (patched) |
| OpenCode plugin API | 1.19.6 | same | hooks `chat.headers`, `shell.env`, `tool.execute.after`, `event` |
| Electron | 42.3.3 | pinned by OpenCode v1.19.6 | desktop runtime |
| Bun | 1.4.4 | npm `bun` package, installed locally in `.tools/` (build only) | building the desktop app |
| electron-builder | as locked by OpenCode v1.19.6 | npm | packaging (`--dir`, unsigned) |
| Rust toolchain | stable (rustc 1.99.1 on this machine) | rustup | building `deepseek.exe` (optional) |
| Node.js | 20+ (24.13.1 on this machine) | nodejs.org | npm install, tests |
| Windows PowerShell | 5.1 | Windows | launcher, scripts |
| git | any (2.49.0 on this machine) | git-scm.com | desktop build, agent git tools |

## DeepSeek API (verified against api-docs.deepseek.com on 2026-12-07)

- Base URL: `https://api.deepseek.com` (OpenAI-compatible `/chat/completions`). Auth: `Bearer` key.
- Models:
  - `deepseek-flash`: DeepSeek-V4.1-Flash-1017, 1M context, up to 384K output.
  - `deepseek-v4-pro`: DeepSeek-V4-Pro-0813, 1M context, up to 384K output.
  - Both support thinking and non-thinking modes; thinking is the default. Both support tool calls,
    including in thinking mode.
  - The legacy name `deepseek-v4-flash` is retired; requests are served by V4.1 Flash.
- Thinking mode with tools: `reasoning_content` must be passed back on every later request. The
  pinned OpenCode engine does this (`interleaved.field = reasoning_content` for both models); the
  mock test asserts it.
- Free endpoints used for validation: `GET /user/balance` and `GET /models`.
- Errors handled:

  | Code | Meaning |
  |---|---|
  | 400/422 | invalid request |
  | 401 | invalid key |
  | 402 | insufficient balance |
  | 429 | rate or concurrency limit |
  | 500/503 | server error |

- Retries:
  - The engine retries 429 and 5xx at most 5 times with exponential backoff. In the tests it did not
    retry an invalid key (401).
  - The launcher's key validation makes at most 3 attempts.
- Price list (USD per 1M tokens, off-peak / peak):

  | Model | Input, cache hit | Input, cache miss | Output |
  |---|---|---|---|
  | `deepseek-flash` | 0.003 / 0.006 | 0.15 / 0.30 | 0.60 / 1.20 |
  | `deepseek-v4-pro` | 0.022 / 0.044 | 0.66 / 1.32 | 1.98 / 3.96 |

  Peak hours are 01:00-04:00 and 06:00-10:00 UTC, Monday-Friday. OpenCode's cost estimate uses the
  off-peak price.

## Changing versions

Use `scripts/update.ps1 -EngineVersion X.Y.Z`. It updates `versions.json` and `agent/package.json`,
rebuilds the desktop app from tag `vX.Y.Z` with the patch, runs `tests/run-tests.ps1`, and rolls
back automatically on any failure. Major versions require `-AllowMajor`.
