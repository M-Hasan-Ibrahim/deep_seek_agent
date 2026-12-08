# Eazen Agent

**An AI coding agent for the Linux terminal, powered by the DeepSeek API.**

Eazen Agent reads and edits your code, runs commands and tests, uses Git, searches the web and
keeps conversation history. It runs in your terminal on Kali Linux, Debian, Ubuntu, Fedora,
Arch and WSL2. You bring your own DeepSeek API key; nothing else is required.

> Eazen Agent is an independent distribution built on the open-source
> [OpenCode](https://github.com/anomalyco/opencode) agent engine and uses the official
> [DeepSeek API](https://api-docs.deepseek.com). It is **not affiliated with or endorsed by
> DeepSeek or OpenCode**.

> **Local tools, remote model.** Commands and file changes run on your machine as your user.
> Inference happens remotely: your prompts, the code context the agent reads and relevant tool
> output are sent to DeepSeek. The package is free; DeepSeek API usage is billed to your
> DeepSeek account.

```text
--------------------------------------------
                EAZEN AGENT
          Powered by DeepSeek
--------------------------------------------

Working directory: /home/user/project
Default API: Personal API (sk-********1234)

[1] Use default API key
[2] Use another API key for this session only
[3] Change default API key
[4] Exit
```

## Features

- The interactive OpenCode terminal UI, with streaming responses, file diffs, command output,
  sessions and the ability to resume them.
- Tools for files (read, write, edit, search), shell commands (in your `$SHELL`: bash, zsh, sh),
  Git, web search and web page fetching.
- MCP integrations, subagents and planning mode, all provided by the OpenCode engine.
- An API-key menu with masked input. Keys are validated with DeepSeek's free balance and model
  endpoints before they are saved.
- The default key is stored in your system keyring, or in an encrypted vault on headless
  machines. Keys can also be used for a single session only.
- Three permission modes. Approval-based is the default.
- Isolated from any other OpenCode installation on the same machine.
- No telemetry.

## Requirements

| | |
|---|---|
| OS | Linux (glibc or musl), including WSL2 |
| CPU | x86_64 or ARM64 (aarch64) |
| Node.js | 22.13 or newer (22, 24 and 26 LTS lines) |
| Disk | about 450 MB (the OpenCode engine binaries) |
| Network | HTTPS to `api.deepseek.com` (and to the npm registry when installing) |
| A DeepSeek API key | create one at https://platform.deepseek.com/api_keys |

There is no need for a desktop environment, Docker, systemd, GNOME, KDE, D-Bus or a keyring;
SSH and headless servers work.

### Tested distributions

| Distribution | How it was tested (December 2026) | Result |
|---|---|---|
| Kali Linux Rolling | official `kalilinux/kali-rolling` container, x86_64, Node.js 24 | 27/27 end-to-end tests passed; install from the public registry verified |
| Ubuntu 24.04 LTS | official `ubuntu:24.04` container, x86_64 | 27/27 passed |
| Debian 12 (bookworm) | official `debian:12` container, x86_64 | 27/27 passed |
| Fedora 45 | official `fedora` container, x86_64 | 27/27 passed |
| Arch Linux | official `archlinux` container, x86_64 | 27/27 passed |
| WSL2 (Ubuntu 24.04) | Windows 11, x86_64; install from the public registry and first run | passed |
| Kali Linux Rolling, ARM64 (aarch64) | official container on a native GitHub ARM64 runner (CI) | full end-to-end suite passed |

The tests used a mocked DeepSeek API and fake keys. Other glibc-based distributions with a
supported Node.js should work, but are not tested. Not supported: 32-bit systems, Node.js older
than 22.13, Windows outside WSL (use the separate Windows edition), macOS.

## Install

```bash
npm install -g eazen-agent
eazen-agent
```

Or run it without installing:

```bash
npx eazen-agent
```

**Don't use `sudo npm install -g`.** If `npm install -g` fails with `EACCES`, your global npm
directory belongs to root. Use a directory you own instead:

```bash
mkdir -p ~/.npm-global
npm config set prefix ~/.npm-global
echo 'export PATH="$HOME/.npm-global/bin:$PATH"' >> ~/.bashrc   # or ~/.zshrc
source ~/.bashrc
npm install -g eazen-agent
```

### Kali Linux

Kali's own `nodejs` package may be older than 22.13. Check with `node --version`. If it is too
old, install a current LTS release as a normal user. Two safe ways:

1. **The official Node.js binary, with its checksum verified:**

   ```bash
   VER=v24.23.0; ARCH=$(uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/')
   cd /tmp
   curl -fsSLO https://nodejs.org/dist/$VER/node-$VER-linux-$ARCH.tar.xz
   curl -fsSLO https://nodejs.org/dist/$VER/SHASUMS256.txt
   grep " node-$VER-linux-$ARCH.tar.xz\$" SHASUMS256.txt | sha256sum -c -   # must print OK
   mkdir -p ~/.local/node && tar -xJf node-$VER-linux-$ARCH.tar.xz -C ~/.local/node --strip-components=1
   echo 'export PATH="$HOME/.local/node/bin:$PATH"' >> ~/.zshrc   # Kali's default shell is zsh
   source ~/.zshrc
   ```

   For stronger verification, also check the GPG signature of `SHASUMS256.txt` as described at
   https://github.com/nodejs/node#verifying-binaries.

2. **A version manager** such as [nvm](https://github.com/nvm-sh/nvm). Read its install script
   before running it.

Then install with `npm install -g eazen-agent`. Global packages go to a directory you own (here
`~/.local/node`), so `sudo` isn't needed.

## First run

1. Create an API key at https://platform.deepseek.com/api_keys.
2. Run `eazen-agent` in your project folder.
3. Choose **[1] Configure a default API key**, or **[2] Use a temporary API key**.
4. Paste the key; it shows as `*`. Give it a name.
5. The key is checked with DeepSeek's free endpoints. If you chose to save it, it is then stored:
   - **in your system keyring**, if one is available (GNOME Keyring, KWallet, KeePassXC with the
     Secret Service enabled; requires `secret-tool`, package `libsecret-tools` on Debian, Kali
     and Ubuntu). Or
   - **in an encrypted vault** otherwise, for example on Kali without a keyring, SSH sessions or
     servers. You choose a passphrase. **It is never stored, so you'll be asked for it each time
     the default key is used.**
6. The interactive agent opens in that folder. Press `Ctrl+C` twice or type `/exit` to quit.

## Commands

```text
eazen-agent                     key menu, then the agent in the current directory
eazen-agent /path/to/project    the agent in another directory (relative, spaces, Unicode, symlinks)
eazen-agent --default           use the default key, no menu
eazen-agent --temporary         session-only key (masked input, never saved)
eazen-agent --set-default       validate and save a new default key   [--store secret-service|vault]
eazen-agent --remove-default    delete the saved default key
eazen-agent --list-models       available models
eazen-agent -m deepseek-v4-pro  choose the model for this session
eazen-agent --plan              read-only / planning mode
eazen-agent --trusted           trusted workspace mode
eazen-agent -c                  continue the last conversation in this directory
eazen-agent -s <session-id>     resume a conversation
eazen-agent --run "fix the failing test"    one task, non-interactive
eazen-agent --doctor            diagnostics (never prints secrets)
eazen-agent --completions bash|zsh          shell completion script
eazen-agent --purge-data        delete settings, history and the saved key (asks first)
eazen-agent --version | --help
```

**Shell completion:**

```bash
eazen-agent --completions bash > ~/.local/share/bash-completion/completions/eazen-agent
mkdir -p ~/.zfunc && eazen-agent --completions zsh > ~/.zfunc/_eazen-agent   # then add ~/.zfunc to fpath
```

**CI and scripts.** The key is never accepted as a command-line argument. Instead use, for a
single run, one of:

```bash
EAZEN_AGENT_API_KEY="$DEEPSEEK_KEY_FROM_CI_SECRET" eazen-agent --run "…"
eazen-agent --api-key-file /run/secrets/deepseek --run "…"       # file should be chmod 600
secret-manager-cli get deepseek | eazen-agent --api-key-stdin --run "…"
```

`--api-key-file` and `--api-key-stdin` are preferred: a value passed through an environment
variable stays readable in that process's `/proc/<pid>/environ` (by your user and root) for as
long as the launcher runs. The engine and the agent's commands never receive it either way.

Without a terminal, Eazen Agent never waits for input: if it needs input, it exits with an
error. `--run` declines all approval prompts automatically.

## Models

| Id | Model | Notes |
|---|---|---|
| `deepseek-flash` (default) | DeepSeek V4.1 Flash | fast and cheapest, tool calling, 1M context, image input |
| `deepseek-v4-pro` | DeepSeek V4 Pro | stronger reasoning, about 3-4x the price, text only |

The cost estimates shown by the engine use DeepSeek's off-peak prices. Peak-hour usage costs more:
see https://api-docs.deepseek.com/quick_start/pricing.

## Permission modes

| Mode | Behaviour |
|---|---|
| `--plan` (readonly) | Reads and searches only, plus a few read-only commands. Edits are denied. |
| approval (**default**) | Every edit and every command except a few read-only ones asks first. |
| `--trusted` | Edits and most commands run without asking. These still ask: `sudo`/`su`/`doas`/`pkexec`, deleting (`rm`, `find -delete`, `shred`, `dd`, `mkfs` …), package managers, network tools (`curl`, `wget`, `ssh`, `nc` …), nested shells and interpreters (`bash -c`, `eval`, `python -c`, `xargs` …), `git commit`/`push`/history rewrites, `systemctl`, firewall and user changes, Docker, access outside the workspace, web search. Shutdown and reboot are denied. |

Reading `.env`, key and credential files asks first in every mode. If the project contains its
own OpenCode configuration (`opencode.json`, `.opencode/`), Eazen Agent asks before loading it,
because it can run code.

## Security model

- **These rules aren't a sandbox.** Permission rules are checked by the agent engine on the
  commands the model asks to run. They are not an operating-system security boundary. The engine
  parses shell commands, including pipelines and substitutions, but a determined model can still
  hide behaviour inside scripts it writes, build tools, `make`, test runners and similar. In
  trusted mode that code runs without asking. Use trusted mode only for code you trust, read
  approval prompts, and consider a separate user account, container or VM for untrusted
  repositories.
- **Root.** Eazen Agent warns and asks for an explicit confirmation when started as root, and
  refuses to run as root without a terminal unless you pass `--allow-root`.
- **Prompt injection.** Web pages, repository files and command output can contain instructions
  aimed at the model. Treat them as untrusted; the approval prompts are the safeguard.
- **How the key is protected:**
  - The key is passed to the engine through an inherited pipe. It never appears in environment
    variables, `/proc/<pid>/environ`, command lines, files or logs.
  - Agent commands don't inherit any credential variables.
  - The key is only ever sent to `https://api.deepseek.com`, even if a project configuration
    tries to change the endpoint.
  - Known keys are redacted from tool output before it reaches the model, and scrubbed from the
    local history database after each session.
- **Processes.** `Ctrl+C`, `SIGINT`, `SIGTERM` and `SIGHUP` stop the engine and the commands it
  started. If the engine itself crashes, the launcher terminates the commands it had started.
  `SIGKILL` of the launcher can't be intercepted; in that case background commands can survive.

## Credential storage and files

Eazen Agent follows the XDG Base Directory specification. Directories are created `0700` and
files `0600`. Symlinked or foreign-owned locations are refused.

| What | Where |
|---|---|
| Settings and engine config (no secrets) | `$XDG_CONFIG_HOME/eazen-agent` (`~/.config/eazen-agent`) |
| Encrypted vault, conversation history | `$XDG_DATA_HOME/eazen-agent` (`~/.local/share/eazen-agent`) |
| Cache | `$XDG_CACHE_HOME/eazen-agent` (`~/.cache/eazen-agent`) |
| Engine state | `$XDG_STATE_HOME/eazen-agent` (`~/.local/state/eazen-agent`) |
| Default key (with a keyring) | Secret Service item `service=eazen-agent account=default` |

- **The vault** uses AES-256-GCM, an authenticated cipher, with a key derived from your
  passphrase by scrypt (N=2^17, r=8, p=1), all from Node's built-in OpenSSL. There is no
  plaintext fallback.
- **Session-only keys** stay in memory and are never written anywhere.

## Privacy

- Eazen Agent sends no telemetry or analytics, and OpenCode session sharing is disabled.
- Data leaves your machine only in these cases:
  - **DeepSeek:** prompts, the code context the agent reads and relevant tool output.
  - **Exa (`mcp.exa.ai`):** your search query, when the agent uses web search and you approve.
  - **Web pages:** the agent fetches a page only when you approve (or automatically in trusted
    mode).
  - **The npm registry:** when you install or update.
- The engine downloads a public model catalog from `models.dev` at start-up.

## Updating and uninstalling

```bash
npm update -g eazen-agent          # or: npm install -g eazen-agent@latest
npm uninstall -g eazen-agent       # removes the program; keeps your settings, history and key
eazen-agent --purge-data           # run BEFORE uninstalling to also delete your data and saved key
```

**Manual data removal:**

```bash
rm -rf ~/.config/eazen-agent ~/.local/share/eazen-agent ~/.cache/eazen-agent ~/.local/state/eazen-agent
secret-tool clear service eazen-agent account default    # only if a keyring was used
```

## Troubleshooting

- **First check:** run `eazen-agent --doctor`. It checks Node.js, the engine binary, directories,
  the keyring, the saved key (masked) and DeepSeek connectivity.
- **`EACCES` during `npm install -g`:** use a user-owned prefix; see *Install*.
- **`Node.js 22.13 or newer is required`:** update Node.js; see *Kali Linux*.
- **`No working OpenCode … engine binary`:** reinstall with `npm install -g eazen-agent`. A
  filesystem mounted `noexec` can't run the engine.
- **The keyring isn't used over SSH:** this is expected, because there is no Secret Service
  there. Use the vault (`eazen-agent --set-default --store vault`) or a temporary key.
- **`HTTP 401` or `HTTP 402`:** the key is invalid, or the DeepSeek account has no balance.
- **Forgotten vault passphrase:** run `eazen-agent --remove-default`, then `--set-default`.

## Known limitations

- The install is large (about 450 MB), because the engine is shipped as native binaries by
  OpenCode. On x86_64, npm installs both the regular and the "baseline" (non-AVX2) build.
- Permission rules aren't a sandbox; see the *Security model* section.
- Redaction and history scrubbing cover the API keys Eazen Agent knows about, not other secrets
  in your files. Those can be read by the agent and sent to DeepSeek as context.
- The keyring is only used when the Secret Service is reachable. A locked keyring may need to be
  unlocked first.
- Kali, Debian, Ubuntu, Fedora and Arch were tested in containers, not on bare-metal
  installations.

## License and attribution

- **Eazen Agent:** MIT License; see [LICENSE](LICENSE).
- **OpenCode engine:** MIT License © opencode.
- **Third-party notices:** see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- **Bugs and security reports:** https://github.com/M-Hasan-Ibrahim/deep_seek_agent/issues. Never post
  API keys in issues.
