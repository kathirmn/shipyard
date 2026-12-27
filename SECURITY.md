# Security Policy

## Architecture

Shipyard is local-first and binds only to `127.0.0.1`:

- Enforces `Host` and `Origin` checks against DNS rebinding.
- Uses port-scoped `HttpOnly; SameSite=Strict` cookies (`psc_session_<port>`) and CSRF tokens on all state-changing requests.
- Stores no provider API keys; delegates to user-authenticated local CLIs (`claude`, `codex`, `agy`).
- Runs agent edits inside disposable git worktrees with git hooks, `fsmonitor`, `sshCommand`, and smudge/clean filters disabled.
- Spawns child processes with explicit `argv` (`shell: false`) and a minimal per-OS environment allowlist.
- Uses `bubblewrap` + `socat` on Linux when installed. On macOS/Windows without `bubblewrap`, agents and project tests run with user permissions inside isolated worktrees (set `SHIPYARD_STRICT_OS_SANDBOX=1` to refuse starting without OS sandboxing).

## Reporting a vulnerability

Please do not open a public issue for security bugs. Report them privately using GitHub Security Advisories on this repository with reproduction steps and impact.
