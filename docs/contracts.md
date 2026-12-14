# AEO internal build contract (frozen for parallel workers)

This document is the interface contract between parallel workstreams. The public
types in `src/shared/types.ts` are frozen — do not edit them unless the coordinator
asks. Use only erasable TypeScript syntax because Node 26 executes `.ts` files
natively (no enums, no constructor parameter properties, no namespaces; imports
must use explicit `.ts` extensions; use `import type` for types).

Runtime: Node 26 + built-in `node:sqlite` + `node:test`. Zero runtime npm deps.
Root uses npm workspaces; `web/` is the `aeo-web` workspace (Svelte 5 + Vite 8).

## File ownership

| Workstream | Owns |
|---|---|
| core (W1) | `src/core/**`, `tests/core/**` |
| web (W2) | `web/**` (not `web/package.json` lock changes unless needed; run `npm install` only if adding deps) |
| api (W3) | `src/server/**`, `src/cli.ts`, `tests/server/**`, `tests/cli/**` |
| docs/packaging (W4) | `README.md`, `docs/**` (except this contract), `examples/**`, `scripts/**`, `.github/**`, `SECURITY.md`, `CONTRIBUTING.md`, `.agents/**` |
| coordinator | `package.json`, `tsconfig.json`, `package-lock.json`, `src/shared/**`, `docs/contracts.md`, git/CI/publishing |

Never edit another workstream's files. Never run `git push`, create GitHub repos,
or delete files outside your ownership.

## Core public surface (`src/core/`)

`src/core/errors.ts`
- `class AppError extends Error { code: string; status: number; details?: unknown }`
- `class ValidationError extends AppError` (status 400, code `VALIDATION_ERROR`)
- `class NotFoundError extends AppError` (status 404, code `NOT_FOUND`)
- `class ConflictError extends AppError` (status 409, code `CONFLICT`) — e.g. run already terminal, approval already decided.

`src/core/pipeline.ts`
- `validatePipeline(input: unknown): PipelineDefinition` — validates and normalizes
  defaults (concurrency 2, task name = key, maxAttempts 1, backoffMs 250,
  timeoutMs 60000, approvalRequired false, args [], env {}, dependsOn [], cwd ".",
  metadata {}), rejects unknown dependency, self-dependency, cycles, duplicate keys,
  empty tasks, bad numbers/types, absolute or escaping cwd, shell-unsafe command
  (empty string). Key regex: `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`.
  Throws `ValidationError` with useful details.
- `topologicalOrder(tasks: TaskDefinition[]): string[]` — returns keys in stable
  topological order (input order as tie-breaker).

`src/core/redact.ts`
- `redactString(input: string): string` — mask bearer tokens, `sk-…`, `ghp_…`,
  `gho_…`, `github_pat_…`, `AIza…`, `xox?-…`, `AKIA…`, URL query params
  `token|key|secret|password|api_key=…`, JSON `"password":"…"` etc with `[REDACTED]`.
- `redactObject<T>(value: T): T` — deep redaction of strings.

`src/core/audit.ts`
- `GENESIS_HASH = '0'.repeat(64)`
- `computeAuditHash(prevHash: string, entry: {ts,actor,action,entityType,entityId,detail}): string`
  SHA-256 hex of `prevHash + '\n' + stableStringify(entry)` (sorted keys).
- `verifyAuditChain(events: AuditEvent[]): AuditVerification` — checks prevHash
  linkage, recomputed hash, and detects gaps/tamper. `brokenAt` is the 0-based index
  or the event id? Use the failing event's `id` field (document in code/tests).
  Wait: define `brokenAt` as the failing event's `id`. If invalid linkage, returns
  the current event id with reason.

`src/core/store.ts`
`new Store(dbPath: string, options?: { onEvent?: (event: RunEvent) => void })`
- Creates parent dir, opens `DatabaseSync`, WAL, foreign_keys, busy_timeout,
  creates schema idempotently. `dbPath` may be `':memory:'` (do not mkdir for it).
- `close(): void`
- `createRunWithTasks(run: Run, tasks: Task[]): { run: Run; tasks: Task[]; created: boolean }`
  Atomic. If `run.idempotencyKey` matches an existing run, returns existing run
  (with taskCounts) + its tasks and `created: false`; otherwise inserts run + tasks
  and returns `created: true`. Never throws raw SQLite unique errors on replay.
- `getRun(id: string): Run | undefined` (includes `taskCounts` computed from tasks)
- `listRuns(filter?: { status?: RunStatus; limit?: number; offset?: number }): Run[]`
  newest first (`created_at DESC`), includes `taskCounts`, defaults limit 50, max 500.
- `getTasks(runId: string): Task[]` (stable order: created_at/id order, or DAG order — document; use insertion order rowid)
- `getTask(taskId: string): Task | undefined`
- `listAttempts(runId: string, taskId?: string): Attempt[]` chronological (oldest first)
- `getApproval(id: string): Approval | undefined`
- `listApprovals(filter?: { status?: ApprovalStatus; runId?: string; limit?: number }): Approval[]` newest first, default limit 100, max 1000
- `listApprovalsForRun(runId: string): Approval[]` all approvals for a run, newest first, unbounded
- `cancelPendingApprovalsForRun(runId: string, opts?: { at?: string; by?: string; note?: string }): number` cancels ALL pending approvals for the run
- `listEvents(runId: string, afterSeq?: number, limit?: number): RunEvent[]` ascending seq (`seq > afterSeq`), default limit 500 max 2000
- `appendEvent(runId: string, type: string, payload: Record<string, unknown>): RunEvent`
  inserts and invokes `options.onEvent` after insert (never let listener exceptions break state transitions).
- `appendAudit(input: AuditInput): AuditEvent` — serialized transaction, computes
  `prevHash` from last audit row (GENESIS_HASH first), stable hash, inserts.
- `listAudit(opts?: { limit?: number; offset?: number; beforeId?: number }): AuditEvent[]` newest first (descending id), optional `id < beforeId` cursor, default limit 100, max 1000
- `countAudit(): number` exact row count for `/api/audit` `total`
- `verifyAudit(): AuditVerification` — loads ascending and runs `verifyAuditChain`.
- `getStats(): { runsByStatus: Record<string, number>; tasksByStatus: Record<string, number>; attemptsTotal: number }`
- `subscribe(listener: (event: RunEvent) => void): () => void` — also receives every
  appended event (in addition to `options.onEvent`). Listener errors swallowed.
- Internal scheduler helper methods are free-form, but server/CLI only use the
  methods above.
- SQLite tables are an implementation detail, but must persist all domain fields
  listed in `src/shared/types.ts` (including attempt stdout/stderr, task command
  JSON, run budget/metadata, definition_json).

`src/core/executor.ts`
- `class ShellAdapter implements WorkerAdapter` (`name = 'shell'`)
  - `constructor(options?: { allowedBinaries?: string[]; baseEnv?: Record<string,string>; maxOutputBytes?: number })`
  - default allowed binaries are platform-aware: Windows `['node','git','python','python3']`
    (no `npm`/`npx`, which are `.cmd` shims); Linux/macOS `['node','npm','npx','git','python','python3']`.
  - Validates the binary basename against the allowlist (allow `.exe` suffix on Windows
    by comparing stripped basename); explicitly rejects `.cmd`/`.bat` commands on Windows
    with a clear error (batch shims cannot be spawned with `shell:false`).
  - Resolves `cwd` from `context.cwd`; spawn without shell, `windowsHide: true`,
    safe env base (PATH, PATHEXT, SystemRoot, windir, ComSpec, TEMP, TMP, HOME,
    USERPROFILE, APPDATA, LOCALAPPDATA) + task env; strip keys matching
    `/^AEO_.*(KEY|TOKEN|SECRET)/i` from task env.
  - Kills the process (and tree on Windows via `taskkill /pid <pid> /T /F` best
    effort) on abort/timeout. Capture stdout/stderr capped at 64 KiB each (append
    `…[truncated]` marker). Resolve with `{ exitCode, stdout, stderr }`; on timeout
    reject with an Error whose message contains `timed out` (scheduler maps
    abort/timeout to `timed_out` / `cancelled`). Never spawn with shell:true.
- `resolveWorkspaceDir(workspaceRoot: string, cwd?: string): string` — absolute
  resolve + verify inside workspaceRoot, throw ValidationError/AppError otherwise.
- Core also exports a `StreamingShellAdapter`? No — keep only ShellAdapter; tests
  can inject custom adapters implementing WorkerAdapter.

`src/core/scheduler.ts`
- `interface OrchestratorConfig { workspaceRoot: string; allowedBinaries: string[]; leaseMs: number; heartbeatMs: number; pollMs: number; maxConcurrency: number; instanceId: string }`
- `new Orchestrator(options: { store: Store; adapter?: WorkerAdapter; config?: Partial<OrchestratorConfig>; logger?: { info(...); warn(...); error(...); debug?(...) } })`
  Defaults: workspaceRoot=process.cwd(), allowedBinaries default list, leaseMs=30000,
  heartbeatMs=max(50, floor(leaseMs/3)), pollMs=100, maxConcurrency=8,
  instanceId=`${hostname()}-${process.pid}-${random}`. `adapter` defaults to
  `new ShellAdapter({allowedBinaries})`; `logger` defaults to silent/minimal JSON.
- `start(): void` — starts background polling loop (non-overlapping ticks).
- `stop(): Promise<void>` — stops loop, aborts running child tasks, waits for them
  to settle, does not wipe persisted state.
- `tick(): Promise<void>` — one full pass: (1) recover expired leases, (2) enforce
  budgets/deadlines, (3) dispatch ready tasks up to per-run + global concurrency.
  Must be safe to call concurrently (internal lock) and from tests directly.
- `createRun(input: CreateRunInput): Promise<{ run: Run; created: boolean }>`
  - validate pipeline, create IDs (`crypto.randomUUID()`), status `running`,
    startedAt=now; tasks status `pending`, attempt 0; audit `run.created` with actor
    input.actor ?? 'system'; event `run.created`. Idempotent on idempotencyKey
    (returns existing, created false, no duplicate audit/event).
- `cancelRun(runId: string, actor: string): Promise<Run>`
  - not found → NotFoundError; terminal → ConflictError; else run `cancelled`,
    pending/waiting_approval tasks → `cancelled`, pending approvals → `cancelled`,
    abort running attempts, running tasks → `cancelled` when they settle; audit
    `run.cancelled`; event `run.cancelled`; finish time set. Idempotency/cancellation
    must not let late adapter results flip a cancelled task/run back.
- `approve(approvalId: string, actor: string, note?: string): Promise<{approval: Approval; run: Run}>`
  - pending approval only else ConflictError; approval `approved`; task
    `waiting_approval` → `pending`; task approvedAt=now; run recomputed; audit
    `approval.approved`; events `approval.decided` + `task.queued` (type name free,
    document). Scheduler must pick up the task on next tick (or kick immediately).
- `reject(approvalId: string, actor: string, note?: string): Promise<{approval: Approval; run: Run}>`
  - pending only; approval `rejected`; task `failed` error `Approval rejected`;
    run `failed`; cascade cancel remaining pending/waiting tasks; audit
    `approval.rejected`; events. Abort nothing else needed.
- Approval request flow: before first attempt of an `approvalRequired` task, it
  moves to `waiting_approval`, creates ONE pending approval row (reason e.g.
  `Task "<key>" requires approval before execution`), emits `approval.requested`
  and `task.waiting_approval`, run status recomputed (`waiting_approval` if nothing
  running, else `running`). Never create duplicate approvals on later ticks.
- Execution: atomic claim (`pending` → `running`), attempt row `running` with
  attemptNo = MAX(previous attempt_no for this task) + 1 (monotonic attempt-row sequence;
  equals task.attempt unless an earlier attempt was cancelled by graceful stop), task.attempt
  incremented (logical consumed-attempt count), lease expiry set, start heartbeat extending
  lease while adapter runs. Graceful stop restores task.attempt so it does not consume retry
  budget while keeping cancelled attempt history rows and unique attempt numbers. On success: attempt `succeeded`,
  task `succeeded` (exitCode, finishedAt), emit `task.succeeded`, continue.
  On non-zero exit or adapter error: attempt `failed`/`timed_out`,
  if task.attempt < maxAttempts and run still active: task back to `pending`,
  `nextRunAt = now + backoffMs * 2^(attempt-1)` capped at 5 minutes, emit
  `task.retrying`; else task `failed`, run `failed` with error, cascade cancel
  pending/waiting tasks (pending approvals cancelled), abort? (other running tasks
  may continue? Simpler: abort running tasks of that run and mark them cancelled
  too — document). Emit events + audit for run terminal state (`run.completed` with
  status).
- Dependencies: task ready only when every dep is `succeeded`; if any dep is
  `failed`/`cancelled` while run active, cascade cancel the dependent (and
  transitively), run failure handled by failing task.
- Retry: `nextRunAt` in future means not ready until due; when due, eligible.
- Budgets: before dispatch check `maxTaskAttempts` (total attempts across run >=
  limit → fail run with budget error) and elapsed > `maxDurationMs` → fail run,
  abort/cleanup running tasks. After each attempt sum costUsd: if cumulative >=
  maxCostUsd (and maxCostUsd set) fail run with budget error. NEVER exceed
  maxConcurrency of the run or global maxConcurrency across runs.
- Lease recovery: running task with leaseExpiresAt <= now → mark attempt
  `lease_expired` (if still running), clear worker/lease; if attempt < maxAttempts
  requeue pending with backoff (emit `task.retrying`) else fail task/run cascade.
  Should work across two Orchestrator/Store instances on the same DB file.
- Run status recompute while active: any running task → `running`; else any
  `waiting_approval` → `waiting_approval`; else `running`. Terminal run statuses
  never change. When all tasks `succeeded` → run `succeeded`, finishedAt, event
  `run.completed`, audit `run.completed`.
- `recordAudit` is Store.appendAudit; actor convention: `key:<id> (<name>)` from
  API clients and CLI mutations (CLI uses the HTTP API); scheduler `system`.
- Events (use these exact `type` strings where applicable): `run.created`,
  `run.status`, `run.completed`, `run.cancelled`, `task.started`, `task.succeeded`,
  `task.failed`, `task.retrying`, `task.cancelled`, `task.waiting_approval`,
  `approval.requested`, `approval.decided`. Payloads are small JSON objects with
  `taskKey`/`taskId`/`status` etc.

## Server (`src/server/**`) and CLI (`src/cli.ts`)

`src/server/app.ts` must export:
- `interface ServerOptions { dataDir?: string; workspaceRoot?: string; host?: string; port?: number; webDir?: string; env?: NodeJS.ProcessEnv; rateLimitPerMin?: number; adapter?: WorkerAdapter; configOverrides?: Partial<OrchestratorConfig>; logger?: ... }`
- `createApp(options?: ServerOptions): { handler: (req, res) => void; orchestrator: Orchestrator; store: Store; config: ...; close(): Promise<void> }` (no listening; for tests).
- `startServer(options?: ServerOptions): Promise<{ server: http.Server; url: string; port: number; close(): Promise<void>; orchestrator: Orchestrator; store: Store }>`
Use `AEO_*` env vars (documented below) when options omit them. If `port` is 0,
listen on an ephemeral port and return actual port.

Config env: `AEO_HOST` 127.0.0.1, `AEO_PORT` 8787, `AEO_DATA_DIR` ./data,
`AEO_WORKSPACE_ROOT` process.cwd(), `AEO_WEB_DIR` `web/dist` relative to repo/package
root (resolved from `import.meta.url` of the module, not cwd), `AEO_LEASE_MS` 30000,
`AEO_HEARTBEAT_MS` default lease/3, `AEO_POLL_MS` 100, `AEO_MAX_CONCURRENCY` 8,
`AEO_ALLOWED_BINARIES` comma list, `AEO_RATE_LIMIT_PER_MIN` 240 (0 disables).

API keys (`src/server/auth.ts`):
- File `dataDir/api-keys.json`: `{ "keys": [{ "id": "...", "name": "...", "role": "admin|operator|viewer", "keyHash": "<sha256 hex>", "createdAt": "..." }] }`.
- When server/CLI local key operations need an admin key and none exists, generate
  random key `aeo_admin_<48 hex chars>`, store only its SHA-256 hash in JSON, write
  plaintext to `dataDir/admin.key`. Return `{id,name,role,key,path}` on create.
- Export functions: `ensureAdminKey(dataDir): {key: string; id: string; created: boolean; path: string}`,
  `createApiKey(dataDir, {name, role}): {id,name,role,key,createdAt}`,
  `listApiKeys(dataDir): Array<{id,name,role,createdAt}>`, `revokeApiKey(dataDir, id): boolean`,
  `verifyApiKey(dataDir, token): {id,name,role} | null` (compare SHA-256 hex safely).
  Support env `AEO_API_KEYS` as JSON array of `{id,name,role,key}` for tests/ops
  overriding the file (plaintext keys only in env; never written to disk).
- Roles: viewer = GET/HEAD on `/api/*` except audit (admin only); operator = viewer
  + create run, cancel, approve/reject; admin = everything including audit.
  `/metrics` requires any valid key. `/healthz`, `/readyz`, static assets, GET `/`
  are public. SSE `/api/runs/:id/stream` accepts `Authorization: Bearer` or
  `?token=` (EventSource-friendly); 401 otherwise.

HTTP API (JSON; errors `{ "error": { "code", "message", "details"? } }`):
- `GET /api/me` → `{ name, role, id }`
- `POST /api/runs` (operator+) body `{ pipeline: PipelineDefinition }` (extra body
  `metadata` ignored/allowed? keep strict: only `pipeline`); header
  `Idempotency-Key` optional (falls back to pipeline.metadata.idempotencyKey? no —
  header only). 201 `{ run, replayed: false }`; idempotent replay 200
  `{ run, replayed: true }`. Audit actor `key:<id> (<name>)`.
- `GET /api/runs?status=&limit=&offset=` → `{ runs: Run[] }`
- `GET /api/runs/:id` → `{ run, tasks, approvals, attempts }`
- `POST /api/runs/:id/cancel` (operator+) → `{ run }`
- `GET /api/runs/:id/events?after=0&limit=500` → `{ events: RunEvent[] }`
- `GET /api/runs/:id/stream?after=0` → `text/event-stream`; replay events with
  `seq > after`, then live; frames `event: <type>\ndata: <json>\n\n`, heartbeat
  `: ping\n\n` every 15s; closes on terminal run after flushing a final event;
  cleans up on request close.
- `GET /api/runs/:id/tasks/:taskId/attempts` → `{ attempts: Attempt[] }`
  (`taskId` is task id; 404 if run/task mismatch).
- `GET /api/approvals?status=&runId=&limit=` → `{ approvals: Approval[] }` (limit 1..1000, default 100; larger values are clamped to 1000; run detail returns ALL approvals for the run via `listApprovalsForRun`)
- `POST /api/approvals/:id/approve` (operator+) body `{ note?: string }` → `{ approval, run }`
- `POST /api/approvals/:id/reject` (operator+) body `{ note?: string }` → `{ approval, run }`
- `GET /api/audit?limit=&offset=&beforeId=` (admin only) → `{ events: AuditEvent[], total: number }` (`total` is exact `countAudit()`; limit 1..1000, default 100, larger values clamp to 1000; `beforeId` cursor returns `id < beforeId`)
- `GET /api/audit/verify` (admin only) → `AuditVerification`
- `GET /metrics` (any key) → Prometheus text; include `aeo_runs_by_status{status="..."}`,
  `aeo_tasks_by_status{status="..."}`, `aeo_attempts_total`, `aeo_http_requests_total{method,status}`,
  `aeo_tasks_in_flight`, plus `# HELP`/`# TYPE`.
- `GET /healthz` → 200 `{ status: "ok" }`; `GET /readyz` → 200 `{ status: "ready" }`
  or 503 if DB check fails.
- Unknown `/api/*` → 404 JSON. Static files served from webDir for non-API GET
  with SPA fallback to `index.html`, safe path resolution (no traversal), content
  types, security headers: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer`, `Content-Security-Policy: default-src 'self';
  script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:;
  connect-src 'self'; font-src 'self'` on HTML responses (adjust if needed for
  built assets, but keep scripts self-only). JSON body limit 1 MiB → 413.
  Rate limit per API key (or IP for unauth) fixed window 60s → 429 with Retry-After on
  `/api/*` and `/metrics` (applied before auth rejection); health/readiness/static exempt.
  HEAD is supported on API GET routes with the same RBAC and no body.
  Request ID header `X-Request-Id` echoed; structured JSON logs via `src/server/logger.ts`
  (redact secrets via core/redact).
- CORS: disabled by default; if `AEO_CORS_ORIGIN` set, allow that single origin for
  /api/* with OPTIONS preflight. Same-origin dashboard needs nothing.

CLI (`src/cli.ts`, run as `node src/cli.ts ...`, package bin `aeo`):
- `aeo serve [--port N] [--host H] [--data-dir D] [--workspace-root W]` — start
  server, ensure admin key, print URL, dashboard URL, admin key path, workspace root;
  graceful SIGINT/SIGTERM shutdown.
- `aeo run <pipeline.json> [--server URL] [--token KEY] [--watch|--no-watch] [--idempotency-key K]`
  — submit pipeline, print run id; default watch polls until terminal, printing
  task status changes/table; if waiting_approval print approval ids and exit code 0
  (not an error) after showing instructions. Exit 1 on run failed/cancelled? Use 1
  for failed, 130? Keep: 0 success or waiting approval, 1 failed/cancelled/error.
- `aeo status <run-id> [--json]`, `aeo list [--status S] [--json]`
- `aeo approvals [--status pending]`, `aeo approve <approval-id> [--note N]`,
  `aeo reject <approval-id> [--note N]`
- `aeo attempts <run-id> <task-id-or-key>` (print attempt logs), maybe `aeo logs` alias.
- `aeo cancel <run-id>`
- `aeo audit [--verify] [--json]`
- `aeo keys create --role R --name N | keys list | keys revoke <id>` — local dataDir.
- `aeo version`, `aeo help`.
Global options `--server` default env `AEO_SERVER` || `http://127.0.0.1:8787`,
`--token` default env `AEO_TOKEN` || contents of `<data-dir>/admin.key` (data-dir
default `./data`). All CLI output to stdout/stderr, colors optional (no deps).
Unknown flags → exit 2 with usage. Do not print tokens.

## Web dashboard (`web/**`)

Svelte 5 + Vite 8, static build in `web/dist`. Must work in two modes:
1. **Live mode** (served by AEO server, same origin): calls `/api/*` with
   `Authorization: Bearer <key>`; login screen asks for API key, stores in
   localStorage (`aeo.key`); validates via `/api/me`; logout clears.
2. **Demo mode** (on `*.github.io` host or `?demo=1`): in-browser mock client with
   realistic seeded data (runs in various statuses, tasks, attempts, pending
   approval, audit chain) and simulated execution timers when creating a run or
   approving; approve/reject/cancel/new-run work locally; banner says demo data,
   link to GitHub repo/releases + local quickstart. No network calls.
Pages/tabs: Dashboard (stat cards + runs list), Run detail (status timeline,
dependency-aware task cards/table, attempt output viewer, approval actions,
cancel button, live SSE updates in live mode / simulated in demo),
Approvals, Audit (table + verify button), New Run (textarea prefilled with sample
pipeline + templates, submit; in demo accepts any JSON validated client-side),
Docs/About (quickstart + architecture summary + links).
Design: dark-first modern ops console, CSS custom-property tokens (no hardcoded
hex in components), responsive down to ~390px, accessible labels/focus states,
no external network assets/icons (inline SVG allowed), no heavy deps. Vite config
must set `base: process.env.BASE_PATH || '/'` and dev proxy `/api`, `/healthz`,
`/readyz`, `/metrics` → `http://127.0.0.1:8787`. Default sample pipeline should
use `examples/engineering-pipeline.json` content (copy a bundled TS constant).
UI must not fabricate data in live mode; show loading/error/empty states.

## Verification commands (from repo root)

- `npm run typecheck` — tsc (src+tests) + svelte-check
- `npm test` — node --test tests (tests auto-discovered; use *.test.ts)
- `npm run web:build` — vite build → web/dist
- `npm run check` — all of the above
- Targeted: `node --test tests/core/scheduler.test.ts`
- Smoke: `node src/cli.ts --help`, `node src/cli.ts version`
