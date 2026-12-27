# Contributing

## Requirements

- Node.js 22.18+ (`node:sqlite` + native TypeScript type-stripping, no `node-gyp`)
- Git on `PATH`

## Local setup

```bash
npm install
npm run typecheck
npm run build
npm test
```

The test suite runs offline using scripted drivers and makes zero paid CLI calls.

## Guidelines

- **Cross-platform (Linux, macOS, Windows):** Avoid `shell: true`, hardcoded `/tmp` or `/dev/null`, raw POSIX process-group kills, or un-sanitized `URL.pathname` paths. `packages/core/test/p7-portability.test.ts` checks these automatically.
- **Fail closed:** Do not silently skip failing verification gates, weaken existing assertions, or fabricate token/cost numbers.
- **No direct API keys:** Live runs must go through locally signed-in coding CLIs (`claude`, `codex`, `agy`).
- **Local-only frontend:** Keep `apps/web` free of external CDN scripts, external fonts, and telemetry calls.

## Pull requests

1. Branch from `main`.
2. Add tests covering your change (`packages/core/test/`, `apps/server/test/`, or `apps/web/test/`).
3. Verify `npm run typecheck`, `npm run build`, and `npm test` pass cleanly.
4. Open a PR describing the change and how you tested it.
