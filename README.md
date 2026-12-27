<p align="center">
  <img src="docs/assets/shipyard-banner.jpg" alt="Shipyard" width="760" />
</p>

# Shipyard

Local-first multi-agent harness for [Claude Code](https://docs.anthropic.com/en/docs/claude-code), [OpenAI Codex](https://github.com/openai/codex), and Antigravity (`agy`).

Give it a task in plain English. Shipyard splits the work into stories, builds each one in an isolated git worktree, runs deterministic checks (your test suite, static lint, API fuzzing, headless Chrome/Edge CDP), runs an independent QA pass on a separate model or session, and hands back a verified patch. Nothing touches your working tree until you apply it.

No API keys are stored or required. Shipyard invokes the coding CLIs you are already signed into on your machine.

---

## How it works

```mermaid
flowchart LR
    A["Plan<br/>Stories + Model Routing"] --> B["Build<br/>Isolated Git Worktree"]
    B --> C1["Deterministic Gates<br/>Tests, Lint, API Fuzz, Chrome CDP"]
    C1 -->|Fail| B
    C1 -->|Pass| C2["Independent QA<br/>Adversarial Tests + Repro Check"]
    C2 -->|Verified Bug| B
    C2 -->|Pass| D["Sign-Off<br/>Clean Replay (Fail-Closed)"]
    D -->|Approved| E["Patch / Branch"]
```

1. **Plan:** Inspects the repo, decomposes multi-part tasks into stories (`STR-1..N`) with dependency order, and picks models from what your local CLIs actually expose (`Dev/QA <= Main Agent` ceiling).
2. **Build:** Runs up to two independent stories in parallel inside disposable git worktrees pinned to your base commit. Shares a compact immutable context prefix across roles to keep prompt-cache hit rates high.
3. **Deterministic gates (0 LLM tokens):** Runs your project tests, static code/UI lint, an HTTP API fuzzer, and a headless Chrome/Edge CDP browser check (desktop `1280x800` and mobile `390x844`, console/CSP errors, 4xx/5xx responses, horizontal overflow, broken interactions) in parallel. Failures go straight back to Dev.
4. **Independent QA:** A separate QA session (on another model family when `--mix-models` is enabled, or a fresh session in `--same-family`) writes regression tests and tries to break the patch. A defect only counts if its reproduction command actually fails on a clean copy.
5. **Sign-off and delivery:** Integrates all stories and replays the full suite plus every previously fixed defect repro on a clean checkout. Unresolved findings block sign-off. Approved patches apply to your repo with `--apply` or from the web UI.

---

## Benchmarks

Unattended first runs (no retries) on fresh starter repos, scored by an independent 12-point harness (clean tree, `npm test`, server boot, restart persistence, invalid input rejection, malformed JSON, path traversal, prototype pollution, XSS escaping, feature checks, desktop/mobile headless Chrome smoke, and read-only static directory).

### TeamTask (CLI + HTTP API + Dashboard, Claude `sonnet` medium)

| Runner | Stories | Eval Score | Repo Tests | Bugs Caught & Fixed | Cache Hit | Time | Claude Cost |
|---|---:|---:|---:|---:|---:|---:|---:|
| Native Claude Code | — | 10/12 | 28/28 | — | 86.7% | 248 s | \$0.75 |
| Shipyard (`--same-family`) | 2/2 | 11/12 | 67/67 | 3 / 3 | 89.8% | 1003 s | \$2.25 |
| Shipyard (`--mix-models`, Claude + Gemini) | 2/2 | 10/12 | 36/36 | 1 / 1 | 83.9% | 687 s | \$1.37 (+2 unpriced) |

### PulseSpend (Full-Stack Web App + Persistence)

| Platform / Model | Runner | Eval Score | Repo Tests | Browser Gate | Cache Hit | Time | Priced Cost |
|---|---|---:|---:|---|---:|---:|---:|
| Ubuntu / Claude `sonnet` | Native Claude Code | 11/12 | 19/19 | — | 84.9% | 206 s | \$0.63 |
| Ubuntu / Claude `sonnet` | Shipyard (`--same-family`) | 11/12 | 22/22 | PASS (cdp) | 72.3% | 203 s | \$0.65 |
| Ubuntu / Claude `sonnet` | Shipyard (`--mix-models`) | 11/12 | 18/18 | PASS (cdp) | 83.9% | 245 s | \$0.66 |
| Windows / Codex `gpt-6.2-sol` | Native Codex CLI | 12/12 | 9/9 | — | 94.8% | 430 s | \$0.26 |
| Windows / Codex `gpt-6.2-sol` | Shipyard (`--same-family`) | 12/12 | 11/11 | PASS (cdp) | 95.3% | 847 s | \$0.47 |
| Windows / Codex `gpt-6.2-sol` | Shipyard (`--mix-models`) | 12/12 | 17/17 | PASS (cdp) | 85.6% | 650 s | \$0.27 (+1 unpriced) |

Examples of defects Shipyard caught that single-shot runs missed: concurrent CLI lost updates, infinite write-lock wait and stale PID lock recovery (where Native returned HTTP 503 after a crash), large-amount rounding precision loss, Cancel restoring stale UI state after refresh, missing runnable server entrypoints, and mobile layout / CSP errors.

Tradeoff: single-shot CLIs are faster and cheaper on small greenfield prompts. Shipyard trades ~1.5x-4x wall time for isolated worktrees, heavier test coverage, automated browser/API gates, and independent QA. Run your own comparison with `npm run shipyard -- bench`.

---

## Requirements

- **Node.js 22.18+** (uses built-in `node:sqlite` and native TypeScript type-stripping; no native addons or `node-gyp`)
- **Git** on `PATH`
- **At least one signed-in CLI** for live runs (`claude`, `codex`, or `agy`). Offline tests and UI simulation mode work without any CLI installed.
- **Chrome or Edge** *(optional)* for the built-in zero-dependency CDP browser gate (Playwright is also supported if installed).

---

## Setup

### Windows (PowerShell)

```powershell
winget install OpenJS.NodeJS.LTS Git.Git

git clone https://github.com/kathirmn/shipyard.git
cd shipyard
npm install          # if Windows symlink EPERM occurs, run: npm run install:clean
npm run doctor       # offline CLI check (0 billable calls)
npm run build
```

### macOS

```bash
brew install node@22 git

git clone https://github.com/kathirmn/shipyard.git
cd shipyard
npm install
npm run doctor
npm run build
```

### Linux (Ubuntu / Debian)

```bash
# Node.js 22.18+ (via nvm or NodeSource)
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
nvm install 22 && nvm use 22

# Optional: OS-level sandboxing for agent shells and project tests
sudo apt-get update && sudo apt-get install -y bubblewrap socat

git clone https://github.com/kathirmn/shipyard.git
cd shipyard
npm install
npm run doctor
npm run build
```

---

## Usage

### Web workspace

```bash
npm start            # API + built UI on http://127.0.0.1:4317/
npm run dev          # API on :4317 + Vite dev server on http://127.0.0.1:5173/
```

Open `http://127.0.0.1:4317/`, connect a local git repo, and start a task from **New task** (`Ctrl+K` / `Cmd+K`) or **Ask Shipyard**. Append `?sim=1` to try the UI in simulation mode without calling any CLI.

### Terminal CLI

**macOS / Linux:**

```bash
# Default: multi-story Company Engine with cross-family model mixing
npm run shipyard -- run "Fix case-insensitive search and add unit tests" \
  --dir ~/my-app \
  --cap 5 \
  --apply

# Pin Main Agent and keep Dev/QA inside the same CLI family
npm run shipyard -- run "Build a REST API and dashboard" \
  --dir ~/my-app \
  --main-agent claude:sonnet:medium \
  --same-family \
  --cap 5 \
  --yes --apply

# Reply to a waiting run
npm run shipyard -- run --continue <ticket-id> "Use UTC dates only"

# Stop all active runs
npm run stop
```

**Windows (PowerShell):**

```powershell
npm run shipyard -- run "Fix case-insensitive search and add unit tests" `
  --dir "C:\path\to\my-app" `
  --cap 5 `
  --apply

npm run shipyard -- run "Build a REST API and dashboard" `
  --dir "C:\path\to\my-app" `
  --main-agent codex:gpt-6.2-sol:medium `
  --same-family `
  --cap 5 `
  --yes --apply

npm run stop
```

---

## CLI reference

| Command | Purpose |
|---|---|
| `npm run shipyard -- run "<goal>" [opts]` | Run a task end-to-end from the terminal |
| `npm run shipyard -- bench [opts]` | Head-to-head benchmark: Native CLI vs Shipyard |
| `npm run doctor` | Offline host & CLI capability check (0 billable calls) |
| `npm run stop` | Emergency stop active server & terminal runs |
| `npm run dry-run` | Offline scripted end-to-end smoke run |

Common `run` flags:

- `--dir <path>` — target repository (default `.`)
- `--cap <usd>` — spend cap in dollars (default `5`)
- `--main-agent <cli:model[:effort]>` — e.g. `claude:sonnet:medium`, `codex:gpt-6.2-sol:medium`, `agy:gemini-4-neon:medium`
- `--mix-models` — allow cross-family Dev/QA from live-discovered models `<=` Main Agent *(default)*
- `--same-family` — restrict Dev and QA to the Main Agent's CLI/family
- `--mode <fast|standard|thorough>` — single-engineer Autopilot instead of the Company Engine
- `--out <file>` — write the verified unified patch to disk
- `--apply` — apply the verified patch to `--dir` after clean sign-off
- `--yes` — auto-approve a clean review gate (still fails closed on unresolved findings)
- `--json` — print a single JSON result object at the end
- `--continue <ticket> ["<reply>"]` — resume a waiting run

Exit codes: `0` delivered, `1` failed/cancelled, `2` usage error, `3` needs user input.

### Model discovery

Before dispatching Dev or QA, Shipyard reads available models from each installed CLI:

| CLI | Source | Family |
|---|---|---|
| `claude` | Aliases (`opus`, `sonnet`, `haiku`) + explicit IDs | Anthropic |
| `codex` | `~/.codex/models_cache.json` (skips hidden entries) | OpenAI |
| `agy` | `agy models` (split by `agy:google` / `agy:anthropic`) | Google / Anthropic |

---

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `SHIPYARD_PROVIDER` | `auto` (server) / `cli` (CLI) | `auto`, `simulation`, `cli`, or `cli:<agy\|claude\|codex>` |
| `SHIPYARD_ENGINE` | `company` | `company`, `autopilot`, or `staged` |
| `SHIPYARD_MODEL_MIX` | `mix` | `mix` (cross-family) or `same` (single-family) |
| `SHIPYARD_DATA` | `.pocketco-data` | SQLite WAL state and worktree storage directory |
| `SHIPYARD_MODE` | `standard` | Autopilot mode: `fast`, `standard`, or `thorough` |
| `SHIPYARD_STRICT_OS_SANDBOX` | `0` | Set `1` to refuse running without Linux `bubblewrap` + `socat` |
| `SHIPYARD_ALLOW_UNSANDBOXED` | `0` | Set `1` to allow Autopilot without `bubblewrap` |
| `PORT` | `4317` | Loopback HTTP/SSE server port |

Legacy `POCKETCO_*` environment variable names remain supported as fallbacks.

---

## Security & sandboxing

- Binds strictly to `127.0.0.1` with `Host`/`Origin` validation, port-scoped `HttpOnly; SameSite=Strict` cookies, CSRF tokens on writes, body limits, and rate limits.
- Spawns subprocesses via explicit `argv` (`shell: false`) with a minimal per-OS environment allowlist and process-tree cleanup.
- Disables git hooks, `fsmonitor`, `sshCommand`, and smudge/clean filters on every worktree operation.
- On Linux with `bubblewrap` and `socat`, agent shells and project checks run inside an OS sandbox. On macOS and Windows without `bubblewrap`, code runs in isolated worktrees with normal user permissions; set `SHIPYARD_STRICT_OS_SANDBOX=1` to fail closed if OS sandboxing is unavailable.

See [SECURITY.md](SECURITY.md) for reporting details.

---

## Repository layout

- `packages/shared` — Zod v4 schemas, state machine, SHA-256, canonical JSON
- `packages/core` — Company Engine, Autopilot, Staged Pipeline, CLI drivers, live model discovery, deterministic gates (`browser-verify`, `api-fuzz`, `code-lint`, `ui-lint`), SQLite ledger, git worktrees
- `apps/server` — Hono `/v1` HTTP + SSE server, session security, `shipyard` CLI
- `apps/web` — React 19 + Vite + Tailwind 4 + Zustand + TanStack Query UI (100% local, zero external CDN/font requests)
- `.harness/` — Editable role prompts, guardrails, memory, and skills
- `migrations/` — SQLite schema migrations (`PRAGMA user_version`)

## Running tests

```bash
npm run typecheck
npm run build
npm test
```

All 500+ tests (Node engine/server + Vitest web UI) run offline with scripted drivers and zero paid calls.

## Contributing & license

See [CONTRIBUTING.md](CONTRIBUTING.md). Licensed under the [MIT License](LICENSE).
