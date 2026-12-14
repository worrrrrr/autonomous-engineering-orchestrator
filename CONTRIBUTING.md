# Contributing to AEO

Thanks for your interest in improving AEO (Autonomous Engineering Orchestrator). This guide
covers local setup, the scripts you will use, architectural boundaries, and what a pull
request should look like.

## Development setup

- **Node.js 26 or newer** (AEO runs TypeScript natively and uses `node:sqlite` and
  `node:test`). Check with `node --version`.
- npm (ships with Node) and git.
- No database, Docker or other services are required.

```bash
git clone https://github.com/worrrrrr/autonomous-engineering-orchestrator.git
cd autonomous-engineering-orchestrator
npm install
npm run check
npm start
```

`npm start` serves the API and dashboard on <http://127.0.0.1:8787>. The admin key is written
to `data/admin.key` on first start. `npm run web:dev` runs the Vite dev server for the
dashboard with proxying to port 8787.

## Scripts

| Script | What it does |
|---|---|
| `npm start` / `npm run serve` | `node src/cli.ts serve` — start API, scheduler, dashboard |
| `npm run cli -- <args>` | `node src/cli.ts <args>` |
| `npm run typecheck` | `tsc -p tsconfig.json --noEmit` + `svelte-check` for `web/` |
| `npm test` | `node --test tests` (all `*.test.ts` suites) |
| `npm run web:check` | `svelte-check --tsconfig ./web/tsconfig.json --threshold error` |
| `npm run web:build` | Vite production build into `web/dist` |
| `npm run web:dev` | Vite dev server for the dashboard |
| `npm run check` | `typecheck` → `test` → `web:build` (the CI gate) |
| `npm run package` | Build the standalone release tree and zip in `dist-release/` (requires `web/dist`) |

Targeted checks: `node --test tests/core/scheduler.test.ts`, `node src/cli.ts version`,
`node examples/demo-agent.mjs plan`, `node --check scripts/package-release.mjs`,
`node --check examples/demo-agent.mjs`. See `.agents/skills/verify/SKILL.md` for claims,
expected results and the `package-lock.json` SHA-256.

## Architecture pointers

Read these before changing behavior:

- [`docs/contracts.md`](docs/contracts.md) — frozen internal interface contract.
- [`src/shared/types.ts`](src/shared/types.ts) — single source of truth for domain and API shapes.
- [`docs/architecture.md`](docs/architecture.md) — invariants, layers, state machines,
  scheduler semantics, failure modes and trade-offs.
- [`docs/threat-model.md`](docs/threat-model.md) — assets, trust boundaries, mitigations and
  residual risks.
- [`docs/adr/`](docs/adr/) — accepted architecture decisions (native TS/zero deps, SQLite +
  leases, API key RBAC + audit chain, SPA demo mode, ShellAdapter allowlist).

File ownership is listed in `docs/contracts.md`. In short:

- `src/shared/**` — domain types; edit only with coordinator agreement and keep everything
  erasable TypeScript.
- `src/core/**` — errors, redaction, audit hashing, pipeline validation, SQLite store,
  `ShellAdapter` executor, scheduler. Keep the public surface in the contract stable.
- `src/server/**` and `src/cli.ts` — HTTP API/auth/static/SSE, metrics and the CLI.
- `web/**` — Svelte 5 + Vite 8 dashboard (live + demo modes).
- `tests/**` — `node:test` suites for core, server and CLI.
- `examples/**`, `scripts/**`, `.github/**`, `docs/**`, `README.md`, `SECURITY.md`,
  `CONTRIBUTING.md` — demo assets, installers/release packaging, CI/Pages, documentation.

## Coding rules

- **Zero runtime dependencies.** Runtime code may import only Node built-ins and repo modules.
  Adding a runtime dependency needs a new ADR and coordinator approval.
- **Erasable TypeScript only**: no `enum`, `namespace` or constructor parameter properties.
  Use `.ts` extensions on relative imports and `import type` for type-only imports.
- **Security-sensitive changes** (auth/RBAC, `ShellAdapter`, cwd/env handling, redaction,
  audit hashing, idempotency, HTTP limits/static serving, installers) must update
  `docs/threat-model.md` when the model changes and add or update tests. Keep the
  platform-specific `ShellAdapter` defaults intact (Windows default allowlist is
  `node,git,python,python3` and explicit `.cmd`/`.bat` commands are rejected; Linux/macOS also
  allow `npm`/`npx`). Audit rows are written for run lifecycle and approval decisions; task
  progress uses run events.
- **Scheduler changes** must preserve: terminal states are final, idempotent run creation,
  atomic claims, lease recovery, budget enforcement, approval deduplication and concurrency
  caps. Add tests that call `tick()` directly for determinism.
- UI changes: keep tokens/themes in CSS custom properties (no hardcoded hex in components),
  no external network assets, accessible labels/focus states, responsive down to ~390 px, and
  never fabricate data in live mode.
- Docs must match the actual implementation (commands, defaults, endpoints, env vars).
- Never commit `data/`, `workspace/`, `web/dist/`, `dist-release/`, `node_modules/` or
  secrets/API keys (`.gitignore` covers these).

## Commits and pull requests

- Branch from `main`; keep pull requests focused on one change and avoid unrelated reformatting.
- Write imperative, descriptive commit subjects (e.g. `feat(scheduler): recover expired leases`,
  `fix(server): reject oversized JSON bodies`); explain the *why* in the body when non-obvious.
- Before opening a PR:
  1. Run `npm run check` and make sure typecheck, all tests and the web build pass.
  2. If you touched the CLI, packaging or examples, run the relevant smoke checks listed in
     `.agents/skills/verify/SKILL.md` (and `npm run package` when `web/dist` is available).
  3. Update docs and ADRs if behavior, configuration, endpoints or security properties changed.
- PR description: what changed, why, how it was verified (commands + results), and any
  remaining risks or follow-ups.
- New features or bug fixes should come with tests; UI changes should include before/after
  notes or screenshots (demo mode data only — no real keys).
- Security issues must **not** be reported in public PRs/issues; follow
  [`SECURITY.md`](SECURITY.md).

## Releases (maintainers)

1. Ensure `npm run check` is green on `main` and the version in `package.json` is bumped.
2. Run `npm run package` (requires `web/dist` from `npm run check` / `npm run web:build`) to
   produce `dist-release/aeo-orchestrator-v<version>.zip` and note its SHA-256.
3. Tag the release (`v<version>`), publish a GitHub Release with the zip asset and checksum,
   and let `.github/workflows/pages.yml` deploy the dashboard demo.

By contributing you agree that your contributions are licensed under the MIT License
(see [`LICENSE`](LICENSE)).
