# Changelog

All notable changes to this package are documented here. The project follows
[Semantic Versioning](https://semver.org/).

## 1.0.1

- Local history scrub: if a key printed by an agent command still survives in free database
  pages after the post-session replacement, the history database is now rebuilt (VACUUM), so the
  key no longer remains anywhere in the file (found on Debian 12).
- README: list of tested distributions.

## 1.0.0

First public release.

- `eazen-agent` command: API-key menu, masked key input, validation against the official DeepSeek
  API (free balance and models endpoints), temporary (session-only) keys, default key management.
- Default key storage: system keyring through the Secret Service (`secret-tool`) when available,
  otherwise an encrypted vault (AES-256-GCM, scrypt-derived key, passphrase never stored).
- Non-interactive use for CI: `EAZEN_AGENT_API_KEY`, `--api-key-file`, `--api-key-stdin`.
- Pinned OpenCode 1.19.6 engine with its built-in DeepSeek provider; models `deepseek-flash`
  (default) and `deepseek-v4-pro`.
- Permission modes: read-only, approval-based (default) and trusted workspace, with Linux-specific
  rules (privilege escalation, deletions, package managers, network tools, nested shells).
- The key is handed to the engine on a pipe, never through the environment or arguments; agent
  commands do not inherit credentials; known keys are redacted from tool output and scrubbed from
  the local history after each session.
- Isolated from any other OpenCode installation (own XDG directories).
- Process cleanup on SIGINT/SIGTERM/SIGHUP and after an abnormal engine exit.
- `--doctor`, `--list-models`, `--completions bash|zsh`, `--purge-data`.
