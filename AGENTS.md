# Repository Guidelines

## Project Structure & Module Organization

- `breaker.hooks.mjs` and `breaker.middleware.js` are the magpie gateway hook and middleware.
- `lib/` contains compaction detection, state/checkpoint storage, Codex warning injection, and usage-ledger analysis.
- `bin/` holds Codex hook entry points and the `status`/`reset` CLI; `*.cmd` files are POSIX/`cmd.exe` polyglots.
- `.codex-plugin/` and `codex-hooks.json` wire Codex hooks.
- `test/` holds Bun tests. `test/helpers.mjs` spawns hooks and mocks the usage API.
- `docs/` covers installation, configuration, architecture, and RFCs.
- Runtime state is stored outside the repo under `$XDG_CONFIG_HOME/magpie/compaction-breaker/`.

## Build, Test, and Development Commands

No build step or dependency install; Bun loads the ESM sources directly.

- `bun test` runs the full suite.
- `bun test test/detect.test.mjs` runs one test file.
- `bun test -t "fifth fast compaction"` runs tests matching a name.
- `bun bin/breaker.mjs status` shows sessions, checkpoints, and warning state.
- `bun bin/breaker.mjs checkpoints` lists checkpoint files; `reset <session|--all>` clears state.
- `bun run release:local` refreshes the local gateway and Codex hook copies, then runs `doctor`.

## Coding Style & Naming Conventions

- Use two-space indentation, double quotes, semicolons, and ES module syntax.
- Use `camelCase` for functions and variables, `UPPER_SNAKE_CASE` for constants, and filename patterns such as `codex-precompact.mjs`.
- Keep code and comments in English; user-facing warnings may follow the user's language.
- No linter or formatter is configured; match surrounding code and keep diffs focused.

## Testing Guidelines

Tests use `bun:test` with `describe` and `test`; `*.test.mjs` files use behavior names such as `"the fifth fast compaction blocks..."`. No coverage threshold is configured. Add tests for detection, every mode, edge cases, and failure-open behavior. Isolate state with temp directories or `XDG_CONFIG_HOME`.

## Release & Local Install

- Bump `package.json` and `.codex-plugin/plugin.json` together before committing runtime changes.
- Run `bun test` and `bun run check:version`.
- Run `bun run release:local` before `git push`; the pre-push hook also runs the version guard and `doctor`.
- Follow the full checklist in `docs/release.md`, including how existing Codex sessions reload.

## Configuration & Safety

Gateway options live in `package.json` under `magpie.options`; Codex hooks use `COMPACTION_BREAKER_*` environment variables. Preserve these invariants: only automatic compactions count; manual `/compact` is never blocked; errors allow the request; checkpoints omit prompt text unless `captureQuery` is enabled. Update `docs/configuration.md` when defaults or state behavior change.

## Commit & Pull Request Guidelines

Use Conventional Commits such as `feat(codex): detect low-yield compactions`: lowercase imperative summary, optional scope, no trailing period. Pull requests should identify the affected layer, explain behavior and failure handling, link issues, list verification commands, and update docs; add screenshots for UI changes.

## Agent-Specific Instructions

When behavior depends on magpie or Codex internals, verify installed upstream source at a pinned commit and cite `owner/repo@commit:path:line`. Do not rely on another version's docs or binary strings as proof of control flow.
