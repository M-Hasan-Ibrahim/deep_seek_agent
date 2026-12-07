# Security model

## What is protected and how

| Requirement | Implementation | Verified by |
|---|---|---|
| Default key stored securely | Windows Credential Manager, a generic credential protected by DPAPI for your user, local persistence only (not roaming). Accessed through advapi32 `CredRead`/`CredWrite`/`CredDelete`, which are built into Windows (no third-party code). | test S, doctor |
| No key in files, config, profiles, permanent env vars, history or logs | The config holds a non-working placeholder. Settings contain labels only. The secret scan covers the settings, history DB, engine logs and desktop app data. | test H "no key appears…" |
| No key on command lines | The key goes to the engine only through the child process's own environment block, and to the desktop helper over stdin. | test H "process command lines" |
| Session-only keys not persisted | Terminal: launcher memory plus the engine's memory. Desktop: main and sidecar memory only. Cleared at exit. | tests B, C, J (restart) |
| Agent commands don't inherit credentials | The plugin deletes the hand-off variable from `process.env` at load. `shell.env` blanks `DEEPSEEK_AGENT_KEY_HANDOFF`, `DEEPSEEK_API_KEY` and `OPENCODE_SERVER_PASSWORD` for every agent shell and terminal. An inherited `DEEPSEEK_API_KEY` is removed before the engine starts. | test H (terminal + desktop) |
| No cross-session credential leakage | One engine process per terminal session. Per-session registry in the desktop, including subagents. Requests are tagged and checked in the mock. | tests D, E, C |
| Key only sent to DeepSeek | The plugin refuses to attach the key unless the base URL is `https://api.deepseek.com` (or `/v1`, `/beta`). | unit tests |
| Key not sent to the model | Tool output, titles and stored tool metadata are redacted for every known key before they reach the model or history. | test H "redacted" |
| Masked display | Only `sk-********1234` is ever displayed. Errors pass through a redaction filter. | tests A |
| Local server not exposed | The desktop engine binds to 127.0.0.1 only, needs per-launch random Basic auth (`401` without it), and CORS is limited to the app origin. | test H (desktop) |
| No crash dumps | Electron crash reporting is disabled in the desktop patch, because dumps contain memory. | patch + secret scan |
| Approval-based by default | `approval` permission mode. Commits and pushes always ask, even in `trusted` mode. | test H "permission rules" |
| Hostile repositories | Project-level OpenCode config (`opencode.json`, `.opencode/` plugins/commands/MCP) can run code. The terminal asks once per project before loading it. The desktop ignores it unless you enable "Load project-level configuration" in settings. | not covered by automated tests |
| No elevation | Everything runs as the current user. The installer only writes to HKCU, your profile and this folder. | doctor |

## Honest limitations

- **Process environment is not a vault.** For a moment at engine start the key is in the engine's
  environment block, until the plugin deletes it. Any process running as **your** Windows user
  could read it, and could equally read Credential Manager or the engine's memory. The protection
  is against leakage to agent-executed commands, logs, files and the model, not against malware
  that already runs as you.
- **Live command output.** If an agent command *prints* a key, for example `type .env`, the model
  receives a redacted version and the stored tool result is redacted. However, OpenCode's
  event-sourced history also stores the live streaming output of the running command, and that copy
  is not redacted: no plugin hook covers it. The test suite reports this explicitly.
  Mitigation: keep the default `approval` mode for commands that print secrets, or don't keep
  secrets in workspace files.
- **Redaction covers known keys only**: the default and the active session keys. Other secrets in
  your files (database passwords, other providers' keys) can be read by the agent and are sent to
  DeepSeek as context.
- **Prompt injection.** Content from web pages, repositories, documents and tool output is
  untrusted. The model can be manipulated by it. Permission prompts, not the model's judgement, are
  the security boundary. Read approval prompts carefully. Use `trusted` mode only for projects
  you trust.
- **Killed processes.** If the engine is killed abruptly (Task Manager, `Stop-Process`), a command
  the agent was running at that moment can keep running. Normal cancellation (Esc in the terminal,
  Stop in the desktop) terminates it; this is tested.
- **Desktop session-key isolation is per conversation inside one engine process** (a registry keyed
  by session ID), not per process. It is covered by tests D/E/C, including concurrent requests and
  subagents.
- **The desktop app is an unsigned local build.** Windows SmartScreen does not check it. It was
  built on this machine from the official OpenCode tag plus the patch in this repository.

## Data sent to third parties

| Destination | What | When |
|---|---|---|
| `api.deepseek.com` | Prompts, file contents and command output the agent reads, tool definitions | every model request |
| `models.dev` | Nothing personal (OpenCode downloads the public model catalog) | engine start |
| `mcp.exa.ai` | Your web search query | only when the agent searches and you approve |
| Any URL | An HTTP GET | only when the agent fetches it and you approve (or in `trusted` mode) |

OpenCode session sharing is disabled (`share: disabled`).
