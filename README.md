# DeepSeek Agent

A personal AI coding agent for Windows 11, powered by the **official DeepSeek API** and built on the
open-source **[OpenCode](https://github.com/anomalyco/opencode)** agent engine.

You can use the same agent from:

- **PowerShell**: run `deepseek` in any folder.
- **A desktop app**: "DeepSeek Agent" in the Start menu or on the desktop.

Both use the same engine version, the same DeepSeek integration, the same default API key (Windows
Credential Manager), the same tools, the same permission rules, the same model settings and the
same conversation history.

> **Local agent, remote model.** Tools (files, commands, git) run on your computer as your Windows
> user. Inference does **not** run on your GPU: your prompts and the code context the agent reads
> are sent to `https://api.deepseek.com`.

---

## Install

Requirements: Windows 10/11, Windows PowerShell 5.1, Node.js 20+ (with npm), git.
Rust (`cargo`) is optional. It builds the small `deepseek.exe` shim; without it a `.cmd` shim is used.
No administrator rights are needed.

```powershell
cd D:\DeepSeekAgent
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```

The installer is idempotent. It:

1. Installs the pinned OpenCode engine (`agent\node_modules`, from the official npm registry).
2. Builds `bin\deepseek.exe` and adds `D:\DeepSeekAgent\bin` to your **user** PATH (once).
   If another `deepseek` command already exists, it stops and tells you (use `-Force` to continue).
3. Writes non-secret configuration to `%APPDATA%\DeepSeekAgent`.
4. Builds the desktop app from the pinned OpenCode source plus a small patch, into `desktop\app`.
   The first build takes 10-20 minutes.
5. Creates "DeepSeek Agent" shortcuts in the Start menu and on the desktop.
6. Runs the diagnostics.

Open a **new** PowerShell window afterwards.

## First run: configure your API key

1. Create a key at <https://platform.deepseek.com/api_keys>.
2. Run `deepseek`. Because no default key exists yet, it offers:
   `[1] Configure a default API key now`.
3. Paste the key (input is hidden) and give it a name, for example "Personal API".
4. The key is validated with DeepSeek's free `GET /user/balance` and `GET /models` endpoints.
   Only after that succeeds, and you confirm, is it stored in Windows Credential Manager as
   `DeepSeekAgent:default`.

The desktop app uses the same stored key automatically.

## PowerShell usage

```text
deepseek                      API-key menu, then the interactive agent in the current folder
deepseek <folder>             same, in <folder> (spaces and Unicode are fine)
deepseek --default            start immediately with the default key
deepseek --temporary          use a session-only key (masked input, never saved)
deepseek --set-default        validate + replace the default key, then start
deepseek --desktop            open the desktop app
deepseek --doctor             diagnostics (never prints secrets)
deepseek --version            DeepSeek Agent / engine / desktop versions
deepseek --help               all options

deepseek -m deepseek-v4-pro   choose the model for this session (see --list-models)
deepseek --plan               read-only / planning mode
deepseek --trusted            autonomous mode for trusted projects
deepseek -c                   continue the last conversation in this folder
deepseek -s <session-id>      resume a conversation (also ones started in the desktop app)
deepseek --run "<task>"       one task, non-interactive (approval prompts are declined)
```

The menu:

```text
--------------------------------------------
              DEEPSEEK AGENT
--------------------------------------------

Working directory: D:\Projects\my-app
Default API: Personal API (sk-********1234)

[1] Use default API key
[2] Use another API key for this session only
[3] Change default API key
[4] Exit
```

Inside the agent (OpenCode terminal UI): press **Tab** to switch between the *build* and *plan*
agents, **Esc** to stop the current task, and `/` for commands such as `/sessions`, `/models`,
`/compact` and `/undo`.

## Desktop app

Start it from **Start menu > DeepSeek Agent**, the desktop shortcut, or `deepseek --desktop`. It
needs no terminal, dev server or browser.

It is the official OpenCode desktop app (sidebar with projects and conversation history, streaming
chat, Markdown and code highlighting, tool and terminal output, diffs, approval prompts, stop
button, model picker, light/dark themes), with these additions:

- **Settings > DeepSeek API**:
  - **Use Default API**
  - **Use API for Current Session**: validated, kept in memory only, applies to the selected
    conversation and its subagents.
  - **Change Default API**: validated first, then confirmed.
  - **Test Connection**
  - **Remove Default API**: asks for confirmation.
  - Default model, permission mode, the project-configuration trust switch, and diagnostics.
- **Conversation history panel** (left side):
  - lists all previous conversations, from the desktop and from the terminal, grouped into Today,
    Yesterday and Older, with project/folder and time;
  - has search, a "+" button for a new conversation, and highlights the open conversation;
  - click a conversation to open it, or Ctrl/middle-click to open it in a background tab;
  - open or close it with the sidebar button at the left of the title bar, **Ctrl+Shift+B**,
    View > Toggle Sidebar, or its × button. The app remembers whether it was open.
- **Title bar badge**: which key the current conversation uses, for example
  `Personal API (sk-********1234) · default` or `… · session-only`. Click it to manage keys.

## Models

| Id | Name | Notes |
|---|---|---|
| `deepseek-flash` (default) | DeepSeek V4.1 Flash | Fast, cheapest, tool calling, 1M context, image input |
| `deepseek-v4-pro` | DeepSeek V4 Pro | Stronger reasoning, ~3-4x the price, lower concurrency, text only |

Both models support tool calling, including in thinking mode. These models and prices were verified
on 2026-12-07; see `agent\config\models.json` and `versions.json`.

OpenCode shows token usage and an estimated cost. That estimate uses DeepSeek's **off-peak** list
price. During DeepSeek peak hours (01:00-04:00 and 06:00-10:00 UTC, Monday-Friday) the actual
price is 2x.

## Permission modes

| Mode | Behaviour |
|---|---|
| `readonly` (`--plan`) | Read/search only, plus a few read-only commands. Edits are denied. |
| `approval` (**default**) | Every edit and every command except a few read-only ones asks first. |
| `trusted` (`--trusted`) | Edits and commands run without asking. Commits, pushes, deletes, history rewrites, access outside the workspace and web search still ask. Shutdown/restart are denied. |

Rules are in `agent\config\permission-modes.json`. In the desktop app, choose the mode in
Settings > DeepSeek API; it applies after a restart. You can also approve "always" per command in
the approval prompt.

## Web access

- **webfetch** (read a given URL) is built into the engine. It needs no third-party service and asks
  for approval in `approval` mode.
- **websearch** (search the web) uses OpenCode's built-in integration with **Exa's free public
  endpoint** (`mcp.exa.ai`, no key, no subscription). Your search queries are sent to Exa. It always
  asks for approval.

Web content is untrusted. Prompt-injected instructions from pages, files or tool output can't bypass
the permission prompts.

## Update, repair, uninstall

```powershell
scripts\update.ps1                         # pull this repo (asks), re-apply pinned versions, report newer engines
scripts\update.ps1 -EngineVersion 1.19.7   # move the engine: rebuild + run the tests, roll back on failure
scripts\repair.ps1                         # reinstall anything missing or wrong
scripts\uninstall.ps1                      # remove app components; asks before deleting key/settings/history
scripts\doctor.ps1                         # diagnostics
tests\run-tests.ps1                        # automated (mocked) test suite
```

Updates never touch your default key, settings, conversation history or workspace preferences.
Major engine updates are refused unless you pass `-AllowMajor`.

## Where things are

| What | Where |
|---|---|
| Project / sources | `D:\DeepSeekAgent` |
| `deepseek` command | `D:\DeepSeekAgent\bin\deepseek.exe` (on your user PATH) |
| Desktop app | `D:\DeepSeekAgent\desktop\app\DeepSeek Agent.exe` |
| Default API key | Windows Credential Manager > Generic: `DeepSeekAgent:default` |
| Settings + engine config (no secrets) | `%APPDATA%\DeepSeekAgent` |
| Conversation history (shared by terminal and desktop) | `%LOCALAPPDATA%\DeepSeekAgent\data\opencode` |
| Desktop app data | `%APPDATA%\local.deepseekagent.desktop` |

More: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/SECURITY.md](docs/SECURITY.md) ·
[docs/TESTING.md](docs/TESTING.md) · [docs/VERSIONS.md](docs/VERSIONS.md)
