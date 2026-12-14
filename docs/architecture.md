# AEO Architecture

This document describes how the pieces of AEO fit together, which properties the system
guarantees, and where the trade-offs are. The frozen interface contract is
[`docs/contracts.md`](contracts.md) and the domain types are [`src/shared/types.ts`](../src/shared/types.ts).

## 1. Invariants

1. **Single source of truth for shapes.** All domain and API payloads come from
   `src/shared/types.ts`. Erasable TypeScript only (no enums, namespaces or constructor
   parameter properties); imports use explicit `.ts` extensions and `import type`. Node.js 26
   executes `.ts` files directly.
2. **Zero runtime dependencies.** Runtime code uses only Node built-ins (`node:http`,
   `node:sqlite`, `node:crypto`, `node:child_process`, `node:test`). `package.json` has dev
   dependencies only.
3. **DAG validity.** Task keys match `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`. Pipelines must have at
   least one task, unique keys, no unknown dependencies, no self-dependencies and no cycles.
   `topologicalOrder` returns a stable order (input order breaks ties).
4. **Workspace confinement.** Every task `cwd` is relative to `AEO_WORKSPACE_ROOT`, defaults to
   `"."`, cannot be absolute, and is resolved and verified to stay inside the workspace root
   before spawn (`validatePipeline` and `resolveWorkspaceDir`).
5. **No shell.** `ShellAdapter` always spawns an executable plus an argument array with
   `shell: false`. The executable basename must be in the allowlist. The default is
   platform-specific: `node`, `git`, `python`, `python3` on Windows, and `node`, `npm`, `npx`,
   `git`, `python`, `python3` on Linux/macOS. On Windows, explicit `.cmd`/`.bat` commands are
   rejected with a `ValidationError` because they require a shell (use a real `.exe` or
   `node script.js`); the `.exe` suffix is stripped before comparison.
6. **Terminal states are final.** `succeeded`, `failed` and `cancelled` runs/tasks never move
   back. Late adapter results after cancellation or failure cannot flip a cancelled task/run.
7. **Bounded work.** `maxAttempts` is `1..10`, per-run concurrency `1..32` (default 2), global
   concurrency `maxConcurrency` (default 8), per-attempt `timeoutMs` (default 60 000 ms),
   stdout/stderr captured up to 64 KiB each, JSON request bodies up to 1 MiB.
8. **Exactly-once run creation per idempotency key.** `createRunWithTasks` inserts the run and
   its tasks atomically; a repeated `idempotencyKey` returns the existing run with
   `created: false` and emits no duplicate events or audit entries.
9. **One approval per gated task.** An `approvalRequired` task requests approval once before its
   first attempt; later scheduler ticks never duplicate the approval row.
10. **Audit chain integrity.** Audit events are append-only with `prevHash` + SHA-256 hash over
    `prevHash + "\n" + stableStringify({ts, actor, action, entityType, entityId, detail})`.
    The first event links to `GENESIS_HASH` (64 zeros).
11. **Concurrency caps are hard.** Neither a run's `concurrency` nor the global
    `maxConcurrency` is ever exceeded, regardless of how many runs are active.

## 2. Layers and boundaries

| Layer | Location | Responsibilities | Must not |
|---|---|---|---|
| Shared contract | `src/shared/types.ts` | Domain entities, status unions, adapter and API shapes | Contain runtime logic beyond status constants |
| Core primitives | `src/core/errors.ts`, `redact.ts`, `audit.ts`, `pipeline.ts` | Error model, redaction, audit hashing/verification, DAG validation + topological order | Do I/O outside their concern |
| Persistence | `src/core/store.ts` | SQLite schema, WAL, atomic run/task creation, CRUD queries, events, audit append/verify, stats, subscriptions | Spawn processes or make HTTP decisions |
| Execution | `src/core/executor.ts` | `ShellAdapter` implementing `WorkerAdapter`: allowlist, env construction, spawn, timeout/abort kill, output cap | Hold orchestration state |
| Scheduling | `src/core/scheduler.ts` | `Orchestrator`: tick loop, claim/lease/heartbeat, retries/backoff, approvals, cancel, budgets, cascade, events/audit | Expose HTTP or render UI |
| HTTP server | `src/server/app.ts`, `auth.ts`, `config.ts`, `logger.ts`, `metrics.ts` | Config from `AEO_*`, API key store + RBAC, routes, SSE, static SPA serving, headers, rate limit, metrics, health | Contain DAG rules |
| CLI | `src/cli.ts` | Argument parsing, local key ops, HTTP client for remote commands, watch loop, pretty output | Write DB rows directly when talking to a server |
| Dashboard | `web/**` | Svelte 5 SPA: live client (Bearer + SSE) and demo mock client | Fabricate data in live mode |
| Packaging & examples | `examples/**`, `scripts/**`, `.github/**` | Demo agent/pipeline, installers, release zip, CI/Pages | Be required at runtime beyond the demo pipeline |

The server and CLI only call the public `Store` methods listed in the contract; scheduler
internals (claiming, leases) are hidden behind `Orchestrator`. Only `ShellAdapter` spawns
processes.

## 3. State machines

### Run

```text
                  +---> succeeded (all tasks succeeded)
  running <-------+---> failed    (task failed, approval rejected, budget exceeded)
    ^   |         +---> cancelled (operator cancel)
    |   v
  waiting_approval  (no running tasks, at least one task waiting; returns to running on approve)
```

Recompute rule while active: any `running` task → `running`; else any `waiting_approval` task →
`waiting_approval`; else `running`. Terminal statuses never change.

### Task

```text
pending --claim--> running --exit 0----------> succeeded
  |                   |--non-zero/error------> pending (retry, nextRunAt = now + backoff)
  |                   |                        \-> failed (attempts exhausted)
  |                   |--timeout/abort--------> pending (retry) or failed
  |                   |--lease expired--------> pending (retry) or failed
  |                   |--operator cancel------> cancelled
  |--approval required--> waiting_approval --approve--> pending
  |                            |--reject------------> failed
  |                            |--cancel------------> cancelled
  |--dependency failed/cancelled--------------------> cancelled (cascade)
  pending/running/waiting_approval --operator cancel-> cancelled
```

Retries schedule `nextRunAt = now + backoffMs * 2^(attempt-1)`, capped at 5 minutes. A task is
ready only when every dependency is `succeeded`, its `nextRunAt` is due, it is not waiting for
approval, and the relevant concurrency slots are free.

### Approval

`pending → approved | rejected | cancelled` (approved/rejected only from pending; reject also
fails the task and run and cascades cancellation; run cancel cancels pending approvals).

### Attempt

`running → succeeded | failed | timed_out | cancelled | lease_expired`. Each execution creates
one attempt row with a unique `attemptNo` per task. Normal retries use the incremented task
attempt counter; graceful-stop requeues allocate the next attempt number from
`MAX(attempt_no) + 1` so interrupted attempt rows never collide with later claims.

## 4. Durable scheduler

- **Storage.** SQLite via `node:sqlite` (`DatabaseSync`) in WAL mode with `foreign_keys` and a
  `busy_timeout`. The DB path is created by the store (unless `:memory:`). Tables persist all
  domain fields, the full pipeline definition, task commands, run budgets/metadata, attempt
  stdout/stderr and events; the exact schema is internal.
- **Polling loop.** `start()` runs a non-overlapping `tick()` loop every `pollMs` (default
  100 ms). `tick()` is guarded by an internal lock and is safe to call concurrently or directly
  from tests. `stop()` stops the loop, aborts running child tasks and waits for them to settle
  without wiping state. Gracefully stopped running tasks are requeued as `pending` **without
  consuming an attempt budget** (the interrupted attempt row stays `cancelled`, and the task
  attempt counter is restored), so they resume on the next start or tick. Because attempt row
  numbers are allocated uniquely (`MAX(attempt_no) + 1`), the requeued claim cannot hit the
  `UNIQUE(task_id, attempt_no)` constraint.
- **Tick phases.** (1) recover expired leases, (2) enforce duration and budget deadlines,
  (3) dispatch ready tasks up to per-run and global concurrency.
- **Atomic claim.** A task is claimed `pending → running` atomically, its attempt row is created
  as `running`, `task.attempt` is incremented, and a lease (`leaseExpiresAt = now + leaseMs`)
  is recorded with `workerId`. A heartbeat extends the lease every `heartbeatMs` (default
  `leaseMs / 3`) while the adapter runs.
- **Lease recovery.** Any orchestrator tick (including a second process on the same DB file)
  reclaims a `running` task whose lease expired: the attempt becomes `lease_expired`, worker and
  lease are cleared, and the task is requeued with backoff if attempts remain, otherwise it and
  the run fail with cascade. This is the crash-recovery mechanism. If the run's total attempts
  have already reached `maxTaskAttempts`, the run fails immediately with a budget error instead of
  waiting for the backoff timer.
- **Retry and backoff.** A failed attempt with remaining attempts moves the task back to
  `pending` with `nextRunAt` in the future and emits `task.retrying`. When total attempts across
  the run reach `maxTaskAttempts`, the run fails immediately with a budget error as soon as the
  attempt completes (or a lease is recovered) — it does not wait for the backoff timer.
  Exhausted task attempts fail the task, fail the run with an error, cascade-cancel pending and
  waiting tasks (and all their pending approvals, with no page-size cap), and abort other running
  tasks of that run (marked cancelled when they settle).
- **Dependency cascade.** If a dependency ends `failed` or `cancelled` while the run is active,
  dependents are transitively cancelled.
- **Budgets.** `maxTaskAttempts` is enforced immediately when an attempt completes or a lease is
  recovered (as well as before dispatch): once total attempts across the run reach the limit, the
  run fails with a budget error and running tasks are cleaned up. Elapsed wall clock exceeding
  `maxDurationMs` fails the run at the next budget check and aborts running tasks. After each
  attempt the cumulative `costUsd` is summed; reaching `maxCostUsd` (when set) fails the run.
  Budget values are optional.
- **Approvals.** Before the first attempt of an `approvalRequired` task, it moves to
  `waiting_approval`, one pending approval row is created (reason `Task "<key>" requires
  approval before execution`), `approval.requested` and `task.waiting_approval` events are
  emitted, and the run is recomputed. Approve sets the approval `approved`, moves the task to
  `pending` with `approvedAt`, audits `approval.approved`, emits `approval.decided` plus a task
  queued event (`task.queued`), and the next tick (or an immediate kick) runs it. Reject sets
  the approval `rejected`, fails the task (`Approval rejected`) and run, and cancels remaining
  tasks and all pending approvals.
- **Cancellation.** Cancels non-terminal runs: pending and waiting tasks and **all** pending
  approvals become cancelled (batch SQL updates, so runs with more than 500 pending approvals are
  fully cleaned up), running attempts are aborted and their tasks become cancelled when they
  settle. Audit `run.cancelled` and event `run.cancelled` are written; finished time is set.
  Terminal runs reject cancel with `ConflictError`.
- **Idempotency.** Run creation uses `crypto.randomUUID()` ids. `createRunWithTasks` checks for
  an existing run with the same `idempotencyKey` in the same transaction and returns it with
  `created: false`; the API responds `200 { run, replayed: true }` instead of re-emitting
  `run.created` or audit.
- **Events.** Scheduler state transitions append a `RunEvent` with a per-run monotonically
  increasing `seq`, delivered to store listeners (listener exceptions are swallowed). Event types:
  `run.created`, `run.status`, `run.completed`, `run.cancelled`, `task.started`,
  `task.succeeded`, `task.failed`, `task.retrying`, `task.cancelled`, `task.waiting_approval`,
  `approval.requested`, `approval.decided`, plus `task.queued` after approval.

## 5. Execution boundary (`ShellAdapter`)

- Validates the binary basename against `allowedBinaries`; rejects with a clear error otherwise.
  Platform defaults: Windows `node`, `git`, `python`, `python3`; Linux/macOS `node`, `npm`,
  `npx`, `git`, `python`, `python3` (`npm`/`npx` are `.cmd` shims on Windows that cannot be
  spawned with `shell: false`). On Windows, explicit `.cmd`/`.bat` commands are rejected with a
  `ValidationError`; use a real `.exe` or `node script.js`.
- Builds the child environment from a safe base list plus task `env`, dropping keys matching
  `/^AEO_.*(KEY|TOKEN|SECRET)/i`.
- Spawns with `cwd` resolved under the workspace root, no shell, `windowsHide: true`.
- Captures stdout/stderr capped at `maxOutputBytes` (default 64 KiB) and appends `…[truncated]`.
- On timeout/abort kills the process tree (`taskkill /pid <pid> /T /F` best effort on Windows),
  rejecting with an error containing `timed out`; the scheduler maps timeout/abort to
  `timed_out`/`cancelled`.
- Resolves `{ exitCode, stdout, stderr }`. Custom `WorkerAdapter` implementations can be
  injected for tests or other runtimes.

## 6. API, auth and observability

- `src/server/config.ts` resolves options over `AEO_*` environment defaults; `AEO_WEB_DIR`
  defaults to `web/dist` resolved from the module's location, not the process cwd.
- Auth: keys live in `<dataDir>/api-keys.json` as SHA-256 hashes; if no admin key exists one is
  generated and its plaintext is written to `<dataDir>/admin.key`. `AEO_API_KEYS` JSON can
  override for tests/ops. `verifyApiKey` compares hashes safely. Role checks: viewer reads
  `/api/*` with GET and HEAD (audit is admin-only); operator adds create/cancel/approve/reject;
  admin adds audit. HEAD is supported on API GET routes with the same authentication and role
  rules (status/headers only, no body). `/metrics` needs any valid key; `/healthz`, `/readyz`,
  static files and `GET /` are public. `/readyz` returns `503 { "status": "not_ready" }` when the
  DB check fails. SSE authenticates via `Authorization: Bearer` or `?token=`.
- Pagination and limits: `/api/runs` `limit` 1..500 (default 50, `offset`); run events `limit`
  1..2000 (default 500, `after`); `/api/approvals` `limit` 1..1000 (default 100; larger values
  are clamped to 1000); run detail returns all approvals for the run; `/api/audit` `limit`
  1..1000 (default 100; larger values are clamped to 1000) with `offset` or a `beforeId`
  cursor (`id < beforeId`, newest first), and `total` is an exact `COUNT(*)` of all audit rows
  (not capped by the page size). The CLI `aeo approvals` explicitly requests `limit=1000`.
- HTTP hardening: 1 MiB JSON limit (`413`), fixed-window rate limit per key or IP (`429` with
  `Retry-After`, `AEO_RATE_LIMIT_PER_MIN=0` disables) on `/api/*` and `/metrics` (health,
  readiness and static assets are exempt), `X-Request-Id` echo, security headers and
  CSP on HTML, opt-in single-origin CORS via `AEO_CORS_ORIGIN`, safe static path resolution with
  SPA fallback to `index.html`, structured JSON logs redacted through `core/redact`.
- Metrics text: `aeo_runs_by_status{status}`, `aeo_tasks_by_status{status}`,
  `aeo_attempts_total`, `aeo_http_requests_total{method,status}`, `aeo_tasks_in_flight`, each
  with `# HELP`/`# TYPE`.
- SSE `/api/runs/:id/stream?after=N` replays events `seq > after`, then streams live, sends
  `: ping` heartbeats every 15 s, closes a terminal run after flushing a final event, and
  cleans up on request close.

## 7. Failure modes and detection

| Failure | Detection | Recovery / behavior |
|---|---|---|
| Server process crashes mid-task | No heartbeat; `leaseExpiresAt <= now` | Any tick (same or second orchestrator on same DB) marks attempt `lease_expired`, requeues with backoff or fails task/run |
| Task hangs | Per-attempt `timeoutMs` | Abort + kill tree, attempt `timed_out`, retry if attempts remain |
| Task exits non-zero or adapter throws | Adapter result/error | Attempt `failed`, retry with exponential backoff, else fail task/run and cascade |
| Dependency fails | Task status query during tick | Dependents transitively cancelled; failing task fails run |
| Run overruns time or attempts | Budget check in tick, on attempt completion and on lease recovery | Run fails immediately with budget error (no wait for backoff); running tasks aborted and cancelled |
| Cost overrun | Sum of attempt `costUsd` vs `maxCostUsd` | Run fails with budget error once cumulative cost reaches the cap |
| Operator cancels | `cancelRun` | Pending/waiting tasks + all pending approvals cancelled (even >500), running processes aborted; late results ignored |
| Graceful stop (`SIGINT`/`SIGTERM`) | `Orchestrator.stop()` | Running tasks aborted and requeued `pending` without consuming an attempt; interrupted attempt rows stay `cancelled` with unique numbers; they resume on next start/tick |
| Approval rejected | `reject` | Task `failed` (`Approval rejected`), run `failed`, cascade cancel |
| Stuck approval | Run stays `waiting_approval`, approval `pending` | Operator approves/rejects or cancels the run; persists across restarts |
| Duplicate submit (network retry) | `Idempotency-Key` matches existing run | Returns existing run with `replayed: true`, no duplicate events/audit |
| DB unavailable / corrupt path | `GET /readyz` DB check fails | `503`; operator inspects `AEO_DATA_DIR` permissions/disk |
| Audit tampered or truncated | `verifyAuditChain`/`verifyAudit` | Reports `valid: false` with failing event id in `brokenAt` and a reason |
| Forbidden binary, Windows `.cmd`/`.bat` command, or escaping cwd | `ShellAdapter` / `validatePipeline` | Rejected with `ValidationError`/clear error (use a real `.exe` or `node script.js` on Windows); attempt/task fails |

## 8. Audit chain

`appendAudit` runs in a serialized transaction: read the last row's hash (or `GENESIS_HASH`),
compute `hash = SHA-256(prevHash + "\n" + stableStringify(entry))` over `{ts, actor, action,
entityType, entityId, detail}` with sorted object keys, and insert. `verifyAudit` loads events in
ascending order and checks hash linkage and recomputation; the failing event's `id` is returned
as `brokenAt`.

Audited actions are run lifecycle and approval decisions: `run.created`, `run.cancelled`,
`approval.approved`, `approval.rejected`, and `run.completed` (detail includes `status:
"succeeded"` or `"failed"`). Task transitions, retries, events and other progress are emitted as
`RunEvent`s and are not part of the audit chain. Actor convention: API clients (and the CLI,
which mutates through the API) `key:<id> (<name>)`; scheduler `system`. Local key-management
commands (`aeo keys ...`) modify `api-keys.json` only and do not append to the audit chain.

## 9. Trade-offs

- **Zero runtime dependencies.** Requires Node.js >= 26 (native TypeScript, `node:sqlite`),
  and the HTTP router, metrics serializer, logger and CLI parser are small hand-written modules
  rather than framework-backed. In exchange there is no supply-chain surface at runtime and the
  release zip runs without `npm install`.
- **Single-node SQLite WAL.** Gives durable transactions, atomic claim/idempotency and
  multi-instance lease recovery on one host without an external database, at the cost of write
  serialization and no horizontal scaling across machines. SQLite busy waits are bounded by
  `busy_timeout`.
- **Polling (`pollMs` 100 ms) instead of an external queue.** Simple and testable; adds minor
  latency and constant light DB polling. SSE gives clients push-style updates.
- **ShellAdapter allowlist without an OS sandbox.** Strong protection against accidental
  command injection (no shell, fixed env, workspace cwd). The default allowlist is
  platform-specific: Windows omits `npm`/`npx` and rejects explicit `.cmd`/`.bat` commands because
  they require a shell, while Linux/macOS can spawn them directly. An allowed binary still
  executes arbitrary code with the server user's OS privileges. Isolation of untrusted pipelines
  is the operator's responsibility (container/VM/low-privilege user).
- **SPA + demo mode.** One static bundle works both served by the server (live API + SSE) and
  on GitHub Pages (in-browser mock, no network). Demo mode shares UI code but is clearly
  labelled and not a backend.
- **SQLite + no encryption at rest.** The database and `data/admin.key` rely on OS file
  permissions; full-disk encryption or volume controls are deployment concerns.

## 10. Sequence of a run

1. Client `POST /api/runs` with `{ pipeline }` and optional `Idempotency-Key`.
2. Server authenticates and checks role (`operator+`), parses the body (<= 1 MiB), calls
   `Orchestrator.createRun`.
3. `validatePipeline` normalizes defaults and rejects invalid DAGs/cwds/commands. Ids are
   generated; run + tasks are inserted atomically (or the existing run is returned on replay);
   audit `run.created` and event `run.created` are written. Response `201` (or `200` replay).
4. Scheduler ticks: ready root tasks are claimed atomically (`pending → running`, attempt row,
   lease), `task.started` emitted, heartbeat starts, `ShellAdapter` spawns the allowed binary
   with args/cwd/env, no shell.
5. On exit 0: attempt + task `succeeded`, `task.succeeded`; dependents become ready.
   On failure/timeout: attempt failed/timed_out; retry with backoff (`task.retrying`) or fail
   task/run, cascade-cancel remaining work and abort siblings.
6. An `approvalRequired` task with all deps succeeded moves to `waiting_approval`, creates one
   pending approval, emits `approval.requested` + `task.waiting_approval`; the run recomputes to
   `waiting_approval` if nothing else runs. Clients see this via SSE (`approval.requested`).
7. Operator `POST /api/approvals/:id/approve` (or `aeo approve`): approval `approved`, task
   `pending` with `approvedAt`, audit `approval.approved`, events `approval.decided` +
   `task.queued`. Next tick runs the task.
8. When every task is `succeeded`, the run becomes `succeeded` with `finishedAt`, emits
   `run.completed`, audits `run.completed`, and SSE streams close after the final event.
9. `GET /api/audit/verify` (admin) or `aeo audit --verify` confirms the hash chain.
