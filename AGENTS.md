# AGENTS.md

Guidance for agents (and humans) working in this repo.

## What this is

`lean-context` is a local MCP server (stdio, or Streamable HTTP with `--http`) that makes coding agents spend fewer tokens: ranked code search, outlines, single symbols, ranged reads, and distilled command output with the full output kept under a handle. Seven `ctx_*` tools. Every call is accounted against a naive baseline. TypeScript, MCP SDK 2.x, Node 22.5+ (`node:sqlite`).

## Commands

```bash
npm install          # first time only; afterwards use `npm ci` (see below)
npm test             # builds dist/, then all tests (unit, engine, security, hook, HTTP, stdio and HTTP end to end); loopback only
npm run typecheck
npm run build
npm run bench        # benchmark on bench/fixtures; exits 1 if the acceptance bar is missed
npm run perf -- --root <dir>
```

After changing dependencies run `npm ci`, not another `npm install`: with npm 11.6 a plain `npm install` prunes vitest's optional `rolldown` binding and rewrites `package-lock.json` without it, and `npm test` then dies at startup with "Cannot find native binding". Keep the committed lockfile complete (16 `@rolldown/binding-*` entries); if it is damaged, regenerate it from `package.json` in a folder with no `node_modules` (`npm install --package-lock-only`), then `npm ci`.

## Layout

- `src/engine.ts`: the tools, their zod schemas, budgets and the baseline accounting. All tool behaviour lives here, independent of MCP.
- `src/ledger.ts`: a **byte-identical copy** of `ctx-ledger/canonical/ledger.ts` (opt-in accounting via `CTX_LEDGER_FILE`; this project already has its own counter, so it has no `ledger-tokens.ts`). Never edit it here: change the canonical file, copy it out, and run ctx-ledger's tests, which fail on drift. `Engine.call` is the only writer; it records the same baseline `ctx_stats` does, including `0` for `ctx_expand`.
- `src/server.ts`, `src/index.ts`: MCP wiring (low-level `Server`) and the CLI.
- `src/http.ts`: the Streamable HTTP endpoint (both protocol eras, per-client engines, token, Host and Origin checks).
- `src/index-db.ts`, `src/db.ts`: the SQLite index (files, chunks, FTS5, symbols, vectors, stats) and freshness.
- `src/search.ts`, `src/tokenize.ts`, `src/embed.ts`: ranking, tokenization, optional dense retrieval and fusion.
- `src/symbols.ts`, `src/mask.ts`, `src/chunker.ts`: declaration detection (shared by outline, symbol and chunking).
- `src/distill/`: command-output reduction. `src/runner.ts`: allowlist and process execution. `src/paths.ts`: path confinement.
- `bench/`: benchmark (`run.ts`), ground truth (`tasks.json`), fixtures, log generator, perf.

## Rules that protect the design

- **Never exceed `budget_tokens`.** Every tool result passes through `enforceBudget` last. A new output path must too.
- **Never overstate savings.** Baselines follow `docs/accounting.md`; when in doubt, choose the cheaper alternative. A change to a baseline changes that document in the same commit. Benchmark numbers in docs come from a real run, never edited by hand to look better.
- **A saving that loses the answer is a failure.** Distillation never folds distinct error lines together; error lines and their frames outrank everything else.
- **`ctx_run` is deny by default.** No shell, ever. Every new way to run something goes through `checkCommand`, `scrubEnv` and `execute`.
- **Nothing leaves the project root.** File access goes through `PathGuard`, including after symlink resolution.
- **One engine per HTTP client.** An engine remembers what it returned (to answer an identical repeat read briefly) and holds `ctx_run` output under handles. Sharing one across clients tells a client "unchanged" about text only another received, and lets it read another's handles. The index is the only thing clients share, and a client that cannot be identified gets the shared scope, whose engine never dedupes.
- **No HTTP bind beyond loopback without a token.** The endpoint can read the project and run allowed commands. Host and Origin validation stay on.
- **stdout is the protocol channel.** Log to stderr only (`src/log.ts`). Never log file contents, command output or environment values.
- **The index is a cache.** It can be deleted at any time; bump `SCHEMA_VERSION` in `src/index-db.ts` when chunking or tokenization changes.

## Conventions

- Tests stay offline: no network, no real credentials. Throwaway repos come from `tempRepo()` in `tests/helpers.ts`.
- A behaviour that protects security or the design needs a test that fails when the behaviour is removed. Check it by breaking the code once.
- No comments that explain what code does, only why, for a non-obvious constraint.
- No new abstractions, flags or error handling for cases that cannot happen.
- Error messages tell the agent what to do next.
- Commits, docs and markdown are written in English.
- Never commit secrets: `lean-context.config.json` and `.env*` are ignored; only `*.example.*` files are tracked.
