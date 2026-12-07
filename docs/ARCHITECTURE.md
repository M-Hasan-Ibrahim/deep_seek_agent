# Architecture

## Goals and the main decision

DeepSeek Agent does **not** implement its own agent loop, tool system, protocol or database. It uses
**OpenCode** (open source, MIT) as the single agent engine for both the terminal and the desktop,
pinned to one tested version (1.19.6). OpenCode already provides everything listed below, and its
built-in `deepseek` provider already handles DeepSeek's thinking-mode `reasoning_content` round-trip.

- Tool calling for files, search, shell, web fetch/search, todo and subagents
- Planning (`plan`) and building (`build`) agents
- Sessions in SQLite, context compaction, streaming and cancellation
- MCP, LSP, a permission system and a server API
- An Electron desktop app

The custom code is small and sits only at documented extension points:

| Component | Size | Purpose |
|---|---|---|
| `agent/plugin/*.js` | ~200 lines | OpenCode plugin: per-request key injection, env scrubbing, redaction, exit codes |
| `launcher/DeepSeekAgent.psm1` | shared module | Credential Manager, key validation, settings, engine launch |
| `launcher/deepseek.ps1` | CLI | API-key menu and options |
| `launcher/credential-helper.ps1` | JSON over stdin/stdout | credential/settings backend for the desktop app |
| `launcher/shim` (Rust) | ~60 lines | `deepseek.exe` command shim |
| `desktop/patches/deepseek-agent-desktop.patch` | ~750 lines, 17 files | the desktop modifications |
| `scripts/*.ps1` | | install, repair, update, uninstall, doctor |

## Component diagram

```
 PowerShell                                   Start menu / desktop shortcut / deepseek --desktop
     │                                                        │
 bin\deepseek.exe  (shim)                                     │
     │                                                        ▼
 launcher\deepseek.ps1 ── DeepSeekAgent.psm1 ──┐     DeepSeek Agent.exe (Electron main, patched)
  · API-key menu, validation                   │       · deepseek-agent.ts: env, IPC, key registry
  · one engine process per terminal session    │       · reads keys via credential-helper.ps1 ─┐
     │  key → child env only                   │                    │ postMessage (memory)     │
     ▼                                         │                    ▼                          │
 opencode.exe (pinned 1.19.6)                  │     sidecar utility process = same OpenCode   │
     │                                         │     engine (1.19.6) bound to 127.0.0.1 with   │
     │                                         │     a random per-launch password              │
     └──────────────┬──────────────────────────┘                    │                          │
                    ▼                                               ▼                          │
           deepseek-agent plugin (same file for both)  ◄────────────┘                          │
            · chat.headers → Authorization: Bearer <key for this session>                      │
            · shell.env → blank credential variables for agent commands                        │
            · tool.execute.after → redact keys, report exit codes                              │
                    │                                                                          │
                    ▼                                                                          │
           https://api.deepseek.com  (only; other base URLs are refused)                       │
                                                                                               │
 Windows Credential Manager  "DeepSeekAgent:default"  ◄────────────────────────────────────────┘
 %APPDATA%\DeepSeekAgent\opencode.json  (shared engine config, no secrets)
 %LOCALAPPDATA%\DeepSeekAgent\data\opencode\opencode.db  (shared conversation history)
```

## How credentials flow

The provider is configured with a placeholder `apiKey` that does not work. The real key is only
ever added per request by the plugin's `chat.headers` hook, which overrides the `Authorization`
header. This has three consequences:

- If the plugin can't resolve a key, the request fails with a clear error. It **never** falls
  back to an environment variable, another provider, or another key.
- The key is attached only when the effective base URL is `https://api.deepseek.com`. A hostile
  repository config can't redirect it elsewhere.
- Credentials are scoped per **session**, not per process. Subagent sessions resolve their parent
  chain, so they inherit the parent's key.

### Terminal

1. `deepseek.ps1` gets the key: the default from Credential Manager, a typed session-only key, or a
   newly validated default.
2. `Start-DsaEngine` starts `opencode.exe` with the key in **that child's environment block only**,
   using `ProcessStartInfo.EnvironmentVariables`. The launcher never puts it in its own environment,
   on a command line, or in a file.
3. At load, the plugin copies the key into memory and **deletes** the hand-off variable from
   `process.env`.
4. Every agent-executed shell also gets the credential variables blanked through `shell.env`.

One terminal session is one engine process with one key, pinned at start. Changing the default
later affects only new sessions.

### Desktop

1. The patched main process reads the default key through `credential-helper.ps1`, with JSON on
   stdin/stdout.
2. It keeps that key and any session-only keys in memory, and pushes them to the sidecar with
   `postMessage` before the engine starts.
3. In the sidecar, the keys sit in a global registry that the plugin reads.
4. "Use API for Current Session" adds a `sessionID → key` entry. "Use Default API" removes it.
5. When the terminal changes the default, it writes a non-secret marker file. The desktop watches
   that file and reloads the default, so default-key conversations follow the current default.
   Session-only keys are not affected.
6. Session-only keys are never persisted. After a restart, those conversations show (and use) the
   default key, as the title-bar badge indicates.

## Shared configuration and history

- **Engine config.** `%APPDATA%\DeepSeekAgent\opencode.json` is generated from `settings.json` and
  passed to both interfaces through `OPENCODE_CONFIG`. It sets:
  - `enabled_providers: ["deepseek"]`
  - the model and small model
  - `share: disabled` and `autoupdate: false`
  - `shell: powershell`
  - the plugin path and the default permission rules

  OpenCode merges it over the user's own global OpenCode config. Any other providers defined there
  are disabled for DeepSeek Agent.
- **Permission modes** are JSON rule sets passed per session through `OPENCODE_PERMISSION`.
- **History.** Both interfaces set `XDG_DATA_HOME=%LOCALAPPDATA%\DeepSeekAgent\data`, so they share
  one OpenCode database, separate from any other OpenCode installation. Terminal conversations
  appear in the desktop and vice versa. `deepseek -s <id>` resumes a desktop conversation in the
  terminal.
- **Concurrent writers.** OpenCode's SQLite database runs in WAL mode with event-sourced writes,
  and several engine processes can use it at the same time. The tests run terminal and desktop
  sessions simultaneously against one database.
  Don't actively prompt the **same** conversation from two windows at once. That isn't corrupting,
  but replies interleave. Each prompt is owned by the process that received it.

## The desktop patch

`desktop/build-desktop.ps1` clones `anomalyco/opencode` at tag `v1.19.6`, applies
`desktop/patches/deepseek-agent-desktop.patch`, builds with the pinned Bun 1.4.4 and packages it
unsigned with electron-builder (`--dir`). The patch:

- `packages/desktop/src/main/deepseek-agent.ts` (new): environment, credential IPC, the in-memory
  key registry, and the default-change watcher.
- `main/index.ts`:
  - product name and app ID become "DeepSeek Agent" / `local.deepseekagent.desktop`, so the app
    runs alongside an official OpenCode install.
  - it no longer registers the `opencode://` protocol.
  - it loads the default key before the sidecar starts.
- `main/server.ts` and `main/sidecar.ts`: a channel that pushes credentials to the sidecar.
- `main/constants.ts`: the self-updater is disabled. Updates go through `scripts/update.ps1`, so
  the app never silently replaces itself with upstream OpenCode.
- `main/logging.ts`: crash dumps are disabled, because they would contain process memory and
  therefore keys.
- `preload/*` and `renderer/index.tsx`: the `deepseekAgent` bridge.
- `packages/app`: the "DeepSeek API" settings tab (in both settings layouts) and the title-bar
  credential badge.
- `electron-builder.config.ts`: branding, no protocol registration, no publish feed.

## Processes and network

- **Terminal:** `deepseek.exe` → `powershell.exe` (launcher) → `opencode.exe`. Any listener the
  engine opens is bound to 127.0.0.1 (OpenCode's default hostname; mDNS stays off). The test suite
  verifies there are no non-loopback listeners.
- **Desktop:** the Electron main process, the renderer, and one sidecar utility process with the
  engine server on `127.0.0.1:<random port>`. It uses HTTP Basic auth with a random per-launch
  password and CORS limited to the app's own `oc://renderer` origin. Closing the app stops the
  sidecar.
- **Outbound connections:**
  - `api.deepseek.com` (model)
  - `models.dev` (OpenCode's model catalog)
  - `mcp.exa.ai` (only when web search is used and approved)
  - URLs the agent fetches (only when approved)
