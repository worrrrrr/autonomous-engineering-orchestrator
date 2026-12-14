# AEO — Autonomous Engineering Orchestrator

**Autonomous Engineering · Production Grade · Enterprise Ready**

AEO is a durable, single-node orchestrator for autonomous engineering workflows. Define a
pipeline as a DAG of shell tasks, run it through a crash-safe SQLite scheduler with retries,
timeouts, budgets and human approval gates, and observe everything through a REST + SSE API,
a CLI and a modern web dashboard — with **zero runtime dependencies** on Node.js 26.

- Repository: <https://github.com/worrrrrr/autonomous-engineering-orchestrator>
- Live demo (static dashboard, in-browser demo data): <https://worrrrrr.github.io/autonomous-engineering-orchestrator/>
- License: MIT

## Features

- **Durable DAG scheduler** — tasks with `dependsOn`, per-run and global concurrency caps,
  atomic claims, leases + heartbeats, crash recovery, exponential retry backoff, timeouts,
  cancellation and cascading failure cleanup. State lives in SQLite (WAL mode).
- **Human approval gates** — mark a task `approvalRequired`; it waits in `waiting_approval`
  until an operator approves or rejects it.
- **Budgets** — cap wall-clock duration, total task attempts and cumulative adapter cost.
- **Hash-chained audit trail** — run lifecycle events (`run.created`, `run.completed`,
  `run.cancelled`) and approval decisions (`approval.approved`, `approval.rejected`) append
  audit records linked to the previous one by SHA-256; verify the chain via CLI or API. Task
  progress is tracked separately as run events.
- **RBAC API keys** — `admin`, `operator` and `viewer` roles. Only SHA-256 key hashes are
  stored on disk; a local admin key is generated on first start in `data/admin.key`.
- **REST + SSE API** — idempotent run creation (`Idempotency-Key`), run/task/attempt/approval
  endpoints, live event stream, Prometheus `/metrics`, health/readiness probes.
- **CLI (`aeo`)** — serve, run, watch, approve/reject, inspect attempts, cancel, audit verify,
  and local API key management.
- **Web dashboard** — Svelte 5 + Vite 8 ops console with a live mode (same-origin API + SSE)
  and a zero-backend demo mode for GitHub Pages.
- **Safe shell execution** — `ShellAdapter` spawns processes without a shell, enforces a
  platform-specific binary allowlist (`node,git,python,python3` on Windows; adds `npm` and
  `npx` on Linux/macOS), confines `cwd` to the workspace root, caps output at 64 KiB per stream
  and strips secret-looking `AEO_*` environment variables. On Windows, explicit `.cmd`/`.bat`
  commands are rejected — use a real `.exe` or `node script.js`.
- **Zero runtime npm dependencies** — runs `.ts` files natively on Node.js 26 and uses
  built-in `node:sqlite` and `node:test`. Dev dependencies are only TypeScript, Vite, Svelte
  and type definitions.

## Architecture

```text
                      +------------------------------+
  Browser (SPA)  ---> |  Web dashboard (web/dist)    |   live mode: /api/* + SSE
  CLI `aeo`      ---> |  Svelte 5 static assets      |   demo mode: in-browser mock
                      +---------------+--------------+
                                      | HTTP (JSON, Bearer key)
                      +---------------v--------------+
                      |  src/server (node:http)      |
                      |  auth/RBAC · rate limit      |
                      |  body limit · security hdrs  |
                      |  /metrics · /healthz /readyz |
                      +---------------+--------------+
                                      |
                      +---------------v--------------+
                      |  src/core/scheduler.ts       |
                      |  DAG · retries · budgets     |
                      |  approvals · leases          |
                      +----+--------------------+----+
                           |                    |
             +-------------v------+   +---------v-----------------+
             | src/core/store.ts  |   | src/core/executor.ts      |
             | SQLite (WAL)       |   | ShellAdapter: spawn       |
             | runs · tasks ·     |   | (no shell, allowlist,     |
             | attempts · events  |   | cwd confined, env safe,   |
             | approvals · audit  |   | 64 KiB output cap)        |
             +--------------------+   +---------+-----------------+
                                                |
                                        child processes (node, git, ...)
                                        in AEO_WORKSPACE_ROOT
```

More detail: [docs/architecture.md](docs/architecture.md) · [docs/threat-model.md](docs/threat-model.md) · [docs/runbook.md](docs/runbook.md) · [docs/adr/](docs/adr/).

## Quickstart

**Requirements:** Node.js **26 or newer** (native TypeScript execution + `node:sqlite`), npm,
and a POSIX shell or PowerShell. No runtime npm packages are installed.

```bash
git clone https://github.com/worrrrrr/autonomous-engineering-orchestrator.git
cd autonomous-engineering-orchestrator
npm install
npm start
```

`npm start` runs `node src/cli.ts serve`. On first start it creates the data directory
(`./data`), generates an admin API key, and writes the plaintext key to `data/admin.key`
(only its hash is stored in `data/api-keys.json`). The server prints the API URL, dashboard
URL, admin key path and workspace root, then listens on <http://127.0.0.1:8787>.

1. Open <http://127.0.0.1:8787> in a browser.
2. Paste the admin key from `data/admin.key` (PowerShell: `Get-Content data\admin.key`;
   bash: `cat data/admin.key`) into the login screen.

### Run the demo pipeline from the CLI

With the server running, use a second terminal at the repo root:

```bash
node src/cli.ts run examples/engineering-pipeline.json
node src/cli.ts approvals
node src/cli.ts approve <approval-id>
node src/cli.ts status <run-id>
```

`examples/engineering-pipeline.json` runs `plan → implement → (test ∥ docs) → review`. The
`review` task has `approvalRequired: true`, so after `test` and `docs` succeed the run waits in
`waiting_approval`. `aeo run` prints the pending approval id and exits `0`; approve it (CLI or
dashboard) and the scheduler executes `review` and completes the run. The demo agent
(`examples/demo-agent.mjs`) is deterministic, needs no network, and writes its artifacts under
`workspace/aeo-demo/`.

To try the example step directly: `node examples/demo-agent.mjs plan` (valid steps: `plan`,
`implement`, `test`, `docs`, `review`; `--help` prints usage; invalid steps exit `1`).

### Install from a release (no npm install)

PowerShell (Windows):

```powershell
irm https://raw.githubusercontent.com/worrrrrr/autonomous-engineering-orchestrator/main/scripts/install.ps1 | iex
```

Bash (Linux/macOS):

```bash
curl -fsSL https://raw.githubusercontent.com/worrrrrr/autonomous-engineering-orchestrator/main/scripts/install.sh | sh
```

The installers verify Node.js >= 26, download the latest GitHub release asset
`aeo-orchestrator-v<version>.zip`, extract it to `~/.aeo/app`, and create an `aeo` launcher in
`~/.aeo/bin` (the PowerShell installer adds that directory to your user `PATH`; the shell
installer prints the `PATH` line). Pin a version with
`.\scripts\install.ps1 -Version v0.1.0` or `./scripts/install.sh v0.1.0`. Then run
`aeo version` and `aeo serve`.

## CLI

Invoke as `node src/cli.ts <command>` from a checkout, or `aeo <command>` from a release.
Global options: `--server URL` (`AEO_SERVER`, default `http://127.0.0.1:8787`), `--token KEY`
(`AEO_TOKEN`, otherwise the contents of `<data-dir>/admin.key`), `--data-dir DIR`
(`AEO_DATA_DIR`, default `./data`) and `-h`/`--help`. Existing tokens are never printed or
logged; `aeo keys create` intentionally prints the newly created key once so you can store it.
Unknown flags exit with code `2`.

| Command | What it does |
|---|---|
| `aeo serve [--port N] [--host H] [--data-dir D] [--workspace-root W]` | Start the API, scheduler and dashboard. Ensures an admin key exists; prints URL, dashboard URL, admin key path and workspace root. Graceful `SIGINT`/`SIGTERM` shutdown. |
| `aeo run <pipeline.json> [--server URL] [--token K] [--watch\|--no-watch] [--idempotency-key K]` | Submit a pipeline. Watches by default, printing task status changes; exits `0` on success or while waiting for approval (prints approval ids and next steps), `1` on failed/cancelled/error. |
| `aeo status <run-id> [--json]` | Show run, task and approval status. |
| `aeo list [--status S] [--json]` | List runs, optionally filtered by status. |
| `aeo approvals [--status pending]` | List approvals (newest first). |
| `aeo approve <approval-id> [--note N]` | Approve a pending approval; the task becomes runnable. |
| `aeo reject <approval-id> [--note N]` | Reject a pending approval; the task and run fail. |
| `aeo attempts <run-id> <task-id-or-key>` | Print attempt logs (stdout/stderr, exit code, timing) for a task. Alias: `aeo logs`. |
| `aeo cancel <run-id>` | Cancel a non-terminal run and its unfinished tasks. |
| `aeo audit [--verify] [--json]` | List audit events, or verify the hash chain. |
| `aeo keys create --role R --name N` | Create a local API key (`admin`, `operator` or `viewer`). Prints the new key once; store it immediately. |
| `aeo keys list` | List local API keys (metadata only, never secrets). |
| `aeo keys revoke <id-or-prefix>` | Revoke a local API key by id (prefix accepted). |
| `aeo version` · `aeo help` | Print the version or usage. |

## HTTP API

All `/api/*` routes require `Authorization: Bearer <key>` (except SSE, which also accepts
`?token=<key>` for `EventSource`). Errors use `{ "error": { "code", "message", "details"? } }`.
Viewer = read-only GET/HEAD (audit is admin-only); operator = viewer + create/cancel/approve/reject;
admin = everything. `HEAD` is accepted on API `GET` routes with the same authentication and
role rules (status and headers only, no response body).

| Method & path | Role | Description |
|---|---|---|
| `GET /healthz` | public | Liveness: `200 { "status": "ok" }`. |
| `GET /readyz` | public | Readiness: `200 { "status": "ready" }`, or `503 { "status": "not_ready" }` if the DB check fails. |
| `GET /metrics` | any key | Prometheus text metrics (`aeo_runs_by_status`, `aeo_tasks_by_status`, `aeo_attempts_total`, `aeo_http_requests_total`, `aeo_tasks_in_flight`). |
| `GET /api/me` | any key | Current key identity: `{ id, name, role }`. |
| `POST /api/runs` | operator+ | Body `{ "pipeline": PipelineDefinition }`; optional `Idempotency-Key` header. `201 { run, replayed: false }`; replay returns `200 { run, replayed: true }`. |
| `GET /api/runs?status=&limit=&offset=` | viewer+ | `{ runs }` newest first. |
| `GET /api/runs/:id` | viewer+ | `{ run, tasks, approvals, attempts }` (all approvals for the run). |
| `POST /api/runs/:id/cancel` | operator+ | `{ run }`. |
| `GET /api/runs/:id/events?after=0&limit=500` | viewer+ | `{ events }` with `seq > after`. |
| `GET /api/runs/:id/stream?after=0` | Bearer or `?token=` | SSE (`event: <type>`, `data: <json>`), replay then live, 15 s `: ping` heartbeats; closes on terminal run. |
| `GET /api/runs/:id/tasks/:taskId/attempts` | viewer+ | `{ attempts }` for a task (`taskId` is the task id). |
| `GET /api/approvals?status=&runId=&limit=` | viewer+ | `{ approvals }` newest first; `limit` 1–1000 (default 100; values above 1000 are clamped). |
| `POST /api/approvals/:id/approve` | operator+ | Body `{ note? }` → `{ approval, run }`. |
| `POST /api/approvals/:id/reject` | operator+ | Body `{ note? }` → `{ approval, run }`. |
| `GET /api/audit?limit=&offset=&beforeId=` | admin | `{ events, total }` newest first; `total` is the exact audit count; `limit` 1–1000 (default 100; larger values clamp to 1000); `beforeId` returns events with `id < beforeId` for stable pagination. |
| `GET /api/audit/verify` | admin | `{ valid, count, brokenAt?, reason? }`. |

Other behavior: JSON body limit 1 MiB (`413`), per-key/per-IP fixed-window rate limit 60 s
on `/api/*` and `/metrics` before auth rejection (`429` + `Retry-After`; health, readiness and
static assets are exempt), `X-Request-Id` echoed, security headers on responses and a strict CSP
on HTML, static dashboard served from `web/dist` with SPA fallback, CORS disabled unless
`AEO_CORS_ORIGIN` names one allowed origin. An OpenAPI description of the main routes is in
[docs/openapi.yaml](docs/openapi.yaml).

Example:

```bash
curl -s http://127.0.0.1:8787/api/runs \
  -H "Authorization: Bearer $(cat data/admin.key)" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: demo-001" \
  -d '{"pipeline": '"$(cat examples/engineering-pipeline.json)"'}'
```

## Configuration

Environment variables (CLI flags override where available):

| Variable | Default | Purpose |
|---|---|---|
| `AEO_HOST` | `127.0.0.1` | Listen address. Keep loopback unless behind a TLS proxy. |
| `AEO_PORT` | `8787` | Listen port. |
| `AEO_DATA_DIR` | `./data` | Directory for the SQLite database, `api-keys.json` and `admin.key`. |
| `AEO_WORKSPACE_ROOT` | `process.cwd()` | Root directory for task working directories; `cwd` cannot escape it. |
| `AEO_WEB_DIR` | `web/dist` (relative to package root) | Built dashboard assets. |
| `AEO_LEASE_MS` | `30000` | Task lease duration before another scheduler instance may recover it. |
| `AEO_HEARTBEAT_MS` | `leaseMs / 3` | Lease extension heartbeat interval for running tasks. |
| `AEO_POLL_MS` | `100` | Scheduler polling interval. |
| `AEO_MAX_CONCURRENCY` | `8` | Global cap on concurrently running tasks across all runs. |
| `AEO_ALLOWED_BINARIES` | Windows: `node,git,python,python3`; Linux/macOS: `node,npm,npx,git,python,python3` | Comma-separated `ShellAdapter` binary allowlist. |
| `AEO_RATE_LIMIT_PER_MIN` | `240` | Fixed-window request limit per API key / IP; `0` disables. |
| `AEO_CORS_ORIGIN` | _(unset)_ | If set, allow this single origin for `/api/*` with preflight. |
| `AEO_API_KEYS` | _(unset)_ | JSON array `[{ "id", "name", "role", "key" }]` overriding the key file (plaintext keys stay in env only). |
| `AEO_SERVER` | `http://127.0.0.1:8787` | CLI default server URL. |
| `AEO_TOKEN` | _(unset)_ | CLI default API token (otherwise read from `<data-dir>/admin.key`). |

Child processes started by `ShellAdapter` receive a safe base environment (`PATH`, `PATHEXT`,
`SystemRoot`, `windir`, `ComSpec`, `TEMP`, `TMP`, `HOME`, `USERPROFILE`, `APPDATA`,
`LOCALAPPDATA`) plus the task's explicit `env`, with keys matching `AEO_.*(KEY|TOKEN|SECRET)`
stripped.

On Windows, `npm` and `npx` are `.cmd` shims that cannot be spawned with `shell: false`, so they
are excluded from the default allowlist and any explicit `.cmd`/`.bat` command is rejected. Use
a real `.exe` or invoke scripts through `node` (for example `node script.js`).

## Security overview

- API keys are random (`aeo_admin_<48 hex>` for the generated admin key) and stored only as
  SHA-256 hashes in `api-keys.json`; the plaintext admin key is written once to `data/admin.key`.
  Role checks are enforced server-side on every route.
- `ShellAdapter` never uses a shell (`shell: true` is never set): commands are executed from
  an argument vector, the executable basename must be in the allowlist (platform-specific
  default; Windows omits `npm`/`npx` and rejects explicit `.cmd`/`.bat` commands), `cwd` is
  resolved and verified inside `AEO_WORKSPACE_ROOT`, output is capped at 64 KiB per stream, and
  timeouts or cancellation kill the process tree.
- Logs and errors pass through redaction (`bearer` tokens, `sk-…`, `ghp_…`, `github_pat_…`,
  `AKIA…`, URL secrets, JSON password fields, etc.). Attempt output is stored as captured by
  the adapter.
- Run lifecycle events (`run.created`, `run.completed`, `run.cancelled`) and approval decisions
  (`approval.approved`, `approval.rejected`) are recorded in a SHA-256 hash-chained audit log;
  task progress is stored as run events, not audit rows. `aeo audit --verify` reports the first
  broken event id.
- HTTP hardening: 1 MiB JSON body cap, rate limiting, `nosniff` / `X-Frame-Options: DENY` /
  `Referrer-Policy: no-referrer`, strict CSP on HTML, path-safe static serving, CORS off by default.
- **No OS sandbox:** approved binaries run on the host with the server user's privileges. Run
  untrusted pipelines in a container, VM or dedicated low-privilege account. See
  [docs/threat-model.md](docs/threat-model.md) and [SECURITY.md](SECURITY.md).

## Testing & verification

```bash
npm run check        # typecheck (tsc + svelte-check) + node --test tests + vite web build
npm run typecheck    # tsc -p tsconfig.json --noEmit && npm run web:check
npm test             # node --test tests
npm run web:build    # vite build -> web/dist
npm run package      # build standalone release zip in dist-release/
```

Smoke checks: `node src/cli.ts version`, `node src/cli.ts --help`,
`node examples/demo-agent.mjs plan`. The repo's verification skill with commands, expected
results, timings and the `package-lock.json` SHA-256 lives at
[.agents/skills/verify/SKILL.md](.agents/skills/verify/SKILL.md).

## Project structure

```text
src/
  shared/types.ts      Domain + API types (single source of truth)
  core/                errors, redact, audit, pipeline validation, store (SQLite),
                       executor (ShellAdapter), scheduler (Orchestrator)
  server/              auth, config, logger, metrics, app (HTTP API + static + SSE)
  cli.ts               `aeo` CLI
tests/                 node:test suites for core, server and CLI
web/                   Svelte 5 + Vite 8 dashboard (live + demo modes)
examples/              demo-agent.mjs and engineering-pipeline.json
scripts/               install.ps1, install.sh, package-release.mjs
docs/                  contracts, architecture, threat model, runbook, ADRs, OpenAPI
.github/workflows/     ci.yml and pages.yml
.agents/skills/verify/ verification command reference + lockfile hash
```

## Demo mode vs live mode

- **Live mode** — the dashboard served by `aeo serve` on the same origin calls `/api/*` with a
  Bearer key entered on the login screen (stored in browser `localStorage` under `aeo.key`) and
  receives live updates over SSE. It never fabricates data.
- **Demo mode** — on `*.github.io` hosts or with `?demo=1`, the dashboard runs entirely in the
  browser with seeded mock runs, tasks, attempts, approvals and audit events plus simulated
  progression for create/approve/reject/cancel. No network calls, no backend, clearly labelled
  as demo data. This is what GitHub Pages hosts.

## Limitations & roadmap

- **v0.1** does not integrate a real LLM provider: execution is `WorkerAdapter` +
  `ShellAdapter` plus the demo agent script. Custom adapters can implement `WorkerAdapter`.
- **Single node** — SQLite (WAL) gives durable local state and safe multi-instance
  crash recovery on one host/shared DB file, not a distributed queue. No Kubernetes/Terraform
  or Docker image in v0.1.
- **No OS-level sandbox** — see the threat model; isolate untrusted pipelines yourself.
- **Static public backend** — GitHub Pages hosts only the static demo dashboard; the real
  orchestrator runs on your machine or server.
- Not published to npm; distribute via the release zip and installers.
- Roadmap: pluggable worker adapters (LLM/agent runners), richer pipeline templating,
  optional OS sandbox/container runner, external audit anchoring and horizontal workers.

## License

MIT — see [LICENSE](LICENSE). Security policy: [SECURITY.md](SECURITY.md). Contributions:
[CONTRIBUTING.md](CONTRIBUTING.md).
