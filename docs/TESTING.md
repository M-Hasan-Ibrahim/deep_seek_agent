# Testing

## Suites

| Command | What it does | API |
|---|---|---|
| `node --test tests\plugin.test.mjs` | Unit tests of the credential plugin (12 tests) | none |
| `tests\run-tests.ps1` | Full automated suite: real engine, real `deepseek.exe`, real packaged desktop app (driven over the Chrome DevTools Protocol), against a **local mock** of the DeepSeek API, with **fake keys** | **mocked** |
| `tests\install-tests.ps1` | TEST I: runs the **real** installer for the current user, then checks idempotency, PATH, shortcuts, a new PowerShell session, repair and desktop start/stop | none |
| `tests\tui-smoke.ps1` | Starts the interactive terminal UI in a new console with an initial prompt (mock API) | **mocked** |

The mock (`tests\mock\deepseek-mock.mjs`):

- implements `/chat/completions` (streaming, tool calls, `reasoning_content`), `/models` and
  `/user/balance`.
- simulates 401, 402, 429, 500 and zero balance.
- scripts agent behaviour from markers in the prompt.
- logs which key fingerprint each request used.

The suite runs in a sandbox, with a separate Credential Manager target
(`DeepSeekAgentTest:<random>`), settings folder and history folder. Your real default key is never
read or changed.

## Results (2026-12-07, this machine)

**No real DeepSeek API request was made.** No real key was supplied, so a live end-to-end test was
not executed. The real endpoint was only probed without a key (`deepseek --doctor` received the
expected HTTP 401).

| Suite | Result |
|---|---|
| Mocked suite (`run-tests.ps1`) | **53 passed, 0 failed** |
| Installation (`install-tests.ps1`) | **8 passed, 0 failed** |
| TUI smoke (`tui-smoke.ps1`) | **passed** |
| `update.ps1 -NoPull` | ran successfully: pinned state re-applied, "Engine is current (1.19.6)" |
| `uninstall.ps1 -KeepData`, then `install.ps1` | removed only app components (PATH entry, bin, app, engine, shortcuts). Settings, history and sources were kept. Other PATH entries were unchanged. Reinstall succeeded. |

Coverage by requirement:

- **A (default credential):** first-run guidance; `--set-default` stores the key and uses it; menu
  option 1 shows only the masked key; option 4 exits; the desktop loads the same default and its
  requests use the same key as the terminal.
- **B (temporary terminal key):** menu option 2 and `--temporary --label` use the session key. The
  default is unchanged and the next session uses the default.
- **C (temporary desktop key):** a desktop session-only key is used only by that conversation. The
  Credential Manager default is unchanged, and a new terminal session uses the default.
- **D (simultaneous sessions):** two concurrent terminal sessions with different keys; two
  concurrent desktop conversations with different keys, including a **subagent**, which inherits
  its parent conversation's key.
- **E (change default):**
  - Changing the default while sessions run: running terminal sessions keep their key, temporary
    sessions are unaffected, and new terminal sessions use the new default.
  - The running desktop app picks up the change; its session-only key is preserved.
  - Declining confirmation, or entering an invalid key, never replaces the default.
- **F (agent functionality), in a workspace whose path contains spaces, `ü` and `测试`:** the agent
  created `calc.js`, `calc.test.js` and `README.md`, ran the failing test, staged the files, fixed
  the intentional bug with the edit tool, re-ran the test ("ALL TESTS PASSED"), and showed a
  `git diff` of the fix. The files on disk pass `node calc.test.js`.
- **G (error handling):**
  - Key validation: invalid key, 402, zero balance, 429 (3 bounded attempts), 500, network failure,
    unsupported model.
  - Inside a session: a 401 is not retried; a 429 gets at most 6 attempts (engine limit).
  - Failed commands report their exit code to the model.
  - Unicode and space-containing directory arguments work; bad options and directories fail clearly.
  - When the engine is killed, the launcher exits without leaving an engine process.
  - Desktop: cancelling a running command stops it; removing the default key gives a clear error
    with no request sent, while session-key conversations keep working; restart works.
- **H (security):**
  - Agent commands (terminal and desktop) see no credential variables.
  - Tool output and the stored tool result are redacted.
  - No key appears on any process command line.
  - Approval mode blocks writes outside the workspace; read-only mode blocks edits.
  - The terminal engine has no non-loopback listener; the desktop server is loopback-only and
    returns 401 without its password.
  - A byte-level scan of the settings, history DB, logs and desktop app data finds no key.
  - No key is in the repository.
- **J (history):** sessions persist. A desktop conversation is resumable in the terminal with a
  different key, which is used. After a desktop restart, the history is intact, the session-only key
  is gone (the conversation shows "default"), and the terminal conversation can be continued in the
  desktop.

## Not executed / not automated

- **A live test against the real DeepSeek API.** It needs your key. After configuring it, run
  `deepseek --doctor` (free balance check), then `deepseek --default` and ask something small.
- **Hidden key input in a real console** (`Read-Host -AsSecureString`). The automated tests type
  keys via redirected stdin, which uses the same code path except the masking.
- **The project-trust prompt** (a repository that contains its own `opencode.json`/`.opencode`).
- **Desktop UI clicks.** The desktop tests call the same preload bridge and engine API the buttons
  use, but they don't click the buttons. The confirmation dialogs of "Change Default API" and
  "Remove Default API" are native dialogs and were not automated; the backend they call was tested.
- **Unicode workspace paths on the GitHub Windows runner.** On the hosted runner (no interactive
  console, non-UTF-8 code page), two tests that use a workspace path containing `ü 测试` failed:
  the path was displayed and passed on garbled. The same tests pass on the development machine
  (Windows 11, interactive console). The root cause is not yet determined, so CI runs the Windows
  suite with an ASCII workspace path (`-AsciiWorkspace`). Unicode paths are still covered by the
  local runs and by every Linux job.
- **Known limitation (reported by the suite):** live streaming output of a command that prints a key
  is kept in OpenCode's local event log. See [SECURITY.md](SECURITY.md).
