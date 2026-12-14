# AEO Operations Runbook

Audience: operators running AEO v0.1. Commands assume the repo root or an installed `aeo`
launcher (`~/.aeo/bin/aeo`). API examples use the admin key from `data/admin.key` (or
`AEO_TOKEN`).

## 1. Start and stop

### From a checkout

```bash
npm install                 # once; dev dependencies only
npm start                   # = node src/cli.ts serve
```

or explicitly:

```bash
node src/cli.ts serve --host 127.0.0.1 --port 8787 --data-dir ./data --workspace-root .
```

On start the server ensures an admin key exists (writing the plaintext to
`<data-dir>/admin.key` on first run), prints the API URL, dashboard URL, admin key path and
workspace root, and begins ticking the scheduler.

### From a release install

```bash
aeo serve
```

### Stop

Press `Ctrl+C` (or send `SIGINT`/`SIGTERM`). Shutdown is graceful: the scheduler stops its
polling loop, aborts running child tasks, waits for them to settle and closes the server.
Interrupted running tasks are requeued as `pending` **without consuming an attempt budget**
(their interrupted attempt rows stay `cancelled` with unique attempt numbers), so they resume on
the next start/tick. Tasks interrupted by a hard crash recover through lease expiry (or
immediately if `leaseExpiresAt` has already passed). Persisted state is **not** wiped on stop.

To run detached, redirect stdout/stderr to log files with your process supervisor of choice
(systemd, NSSM, Task Scheduler, etc.); AEO does not daemonize itself.

## 2. Logs

- The server logs structured JSON lines to stdout/stderr (request logs, scheduler
  lifecycle/errors). Log strings are redacted (bearer tokens, API-key-like patterns, URL
  secrets, password fields).
- Redirect stdout/stderr to a file or your log collector for long-running use. Logs are not
  rotated by AEO.
- Per-attempt task stdout/stderr is stored in SQLite (capped at 64 KiB per stream) and read via
  `GET /api/runs/:id/tasks/:taskId/attempts` or `aeo attempts <run-id> <task-key|task-id>`.

## 3. Health, readiness and metrics

| Check | Command | Healthy result |
|---|---|---|
| Liveness | `curl -s http://127.0.0.1:8787/healthz` | `200 {"status":"ok"}` |
| Readiness | `curl -s -i http://127.0.0.1:8787/readyz` | `200 {"status":"ready"}`; `503 {"status":"not_ready"}` if the DB check fails |
| Metrics | `curl -s -H "Authorization: Bearer $(cat data/admin.key)" http://127.0.0.1:8787/metrics` | Prometheus text |
| Version | `aeo version` / `node src/cli.ts version` | version line |

Metrics exposed:

- `aeo_runs_by_status{status="..."}`
- `aeo_tasks_by_status{status="..."}`
- `aeo_attempts_total`
- `aeo_http_requests_total{method,status}`
- `aeo_tasks_in_flight`

If `/readyz` returns `503`: check `AEO_DATA_DIR` exists and is writable, disk has free space,
and no other process holds a lock/corruption on the DB file; inspect the server log.

## 4. API keys: creation, rotation, revocation

Local key operations read the data directory (default `./data`):

```bash
node src/cli.ts keys list
node src/cli.ts keys create --role operator --name ci-runner
node src/cli.ts keys create --role viewer --name dashboard-readonly
node src/cli.ts keys revoke <key-id>
```

- `data/api-keys.json` stores metadata and SHA-256 hashes only. `aeo keys create` intentionally
  prints the new plaintext key **once** — store it in your secret manager immediately. Existing
  tokens are never printed by the CLI or logs. `data/admin.key` holds the plaintext of the
  auto-generated bootstrap admin key; restrict its file permissions.
- **Rotation:** create a replacement key (`keys create --role admin --name admin-2`), deploy it
  to clients, verify it works (`GET /api/me`), then `keys revoke <old-id>`. For the bootstrap
  admin key, update any scripts reading `data/admin.key` to use the new key (or `AEO_TOKEN`).
- **Revocation:** `aeo keys revoke <id>` (or remove an entry from `AEO_API_KEYS` if you use the
  environment override) takes effect for new requests immediately; already-open SSE streams may
  remain until they close/restart.
- **Lost admin key:** create a replacement with `aeo keys create --role admin --name recovery`
  while you still have local data-dir access; if all admin credentials are lost, stop the
  server and remove/repair `data/api-keys.json` (back it up first) so a new admin key is
  generated on next start — this deletes existing key metadata, so prefer a planned rotation.
- `AEO_API_KEYS` (JSON array of `{id,name,role,key}`) overrides the file for tests/ops; never
  commit it.

## 5. Backup and restore

All persistent state lives in `AEO_DATA_DIR` (default `./data`): the SQLite database file plus
its WAL sidecar files (`-wal`, `-shm` when present), `api-keys.json`, and `admin.key`.

### Consistent backup (recommended: stop first)

1. Stop the server gracefully (Ctrl+C / `SIGTERM`) so the final checkpoint/write completes.
2. Copy the **entire** data directory, including any `-wal` and `-shm` files:
   ```bash
   cp -a data "backup/aeo-data-$(date +%Y%m%d-%H%M%S)"
   ```
   PowerShell: `Copy-Item -Recurse data "backup\aeo-data-$(Get-Date -Format yyyyMMdd-HHmmss)"`.
3. Restart the server.

### Online backup without stopping

Do **not** copy only the main database file while the server is running — recent committed
transactions may still be in the WAL. Either copy the whole directory consistently (filesystem
snapshot) or use SQLite's online backup/VACUUM INTO from a script using Node's built-in
`node:sqlite` (point it at the DB file inside `AEO_DATA_DIR` and write to a separate path).
Verify the backup by starting a test instance with `--data-dir <backup> --port <other>` and
checking `/healthz`, `/api/runs`, and `aeo audit --verify`.

### Restore

1. Stop the server.
2. Move the current data directory aside (don't delete it until verified).
3. Copy the backup data directory into place so it contains the DB, `api-keys.json` and
   `admin.key`.
4. Start the server; confirm `/readyz` is `200`, `aeo list` shows expected runs, and
   `aeo audit --verify` reports `valid: true`.
5. Tasks that were `running` in the backup resume via lease recovery; tasks waiting for
   approval remain waiting.

## 6. Crash recovery and lease expiry

- Running tasks hold a lease (`leaseExpiresAt`) renewed by a heartbeat. Defaults:
  `AEO_LEASE_MS=30000`, `AEO_HEARTBEAT_MS=leaseMs/3` (~10 s).
- If the server crashes or is killed hard, the child processes may die or be orphaned; once the
  lease expires, the next tick (after restart, or another orchestrator instance on the same DB
  file) marks the attempt `lease_expired`, clears worker/lease, and either requeues the task
  with backoff (if attempts remain) or fails the task and run with cascade cancellation.
- `maxTaskAttempts` is enforced immediately when an attempt finishes or a lease is recovered:
  once the run's total attempts reach the budget, the run fails right away instead of waiting
  for the retry backoff. Tasks requeued by a graceful stop do not consume an attempt budget and
  keep unique attempt numbers.
- On restart, no manual step is needed: pending and due retrying tasks resume automatically;
  `waiting_approval` tasks keep their pending approvals; terminal runs stay terminal.
- If a run appears stuck in `running` with no child processes, wait at least `AEO_LEASE_MS`
  plus a poll interval, then inspect the run with `aeo status <run-id>` and the server log. If a
  task never recovers, check the DB file is shared by only one data dir and system time is sane.
- Tune `AEO_LEASE_MS` upward on slow/overloaded hosts so heartbeats are not missed; lowering it
  speeds recovery but risks duplicate recovery of slow tasks.

## 7. Stuck approvals

A run in `waiting_approval` is normal for tasks with `approvalRequired: true`.

```bash
node src/cli.ts approvals                # pending approvals (newest first)
node src/cli.ts status <run-id>
node src/cli.ts approve <approval-id> --note "reviewed artifacts"
node src/cli.ts reject <approval-id> --note "changes requested"
```

- Approving moves the task back to `pending` (`approvedAt` set) and the scheduler runs it on the
  next tick.
- Rejecting fails the task (`Approval rejected`) and the run, and cancels remaining tasks.
- To abandon a waiting run, cancel it: `aeo cancel <run-id>` — pending/waiting tasks and **all**
  pending approvals become `cancelled` (batch update, even when a run has more than 500 pending
  approvals). Rejecting or failing a run likewise cancels all remaining pending approvals.
- If `approve` returns a conflict, the approval was already decided/cancelled; refresh with
  `aeo approvals --status approved` (or inspect the run).
- Approvals persist across restarts; there is no auto-timeout for approvals (use run budgets if
  you need a deadline).

## 8. Audit verification

```bash
node src/cli.ts audit --verify            # or: GET /api/audit/verify with an admin key
node src/cli.ts audit                     # recent audit events (newest first)
node src/cli.ts audit --json
```

Audited actions are run lifecycle and approval decisions: `run.created`, `run.completed`
(`status: "succeeded"` or `"failed"`), `run.cancelled`, `approval.approved` and
`approval.rejected`. Task transitions/retries are separate run events, not audit rows. For long
audit histories, page newest-first with `GET /api/audit?beforeId=<id>&limit=<n>` (`limit` max
1000; events with `id < beforeId`); `total` is the exact number of audit rows and `offset` is
also accepted.

Result shape: `{ valid, count, brokenAt?, reason? }`. On failure, `brokenAt` is the `id` of the
first event whose linkage/recomputed hash does not match. Actions:

1. Preserve the current data directory (copy it aside) before anything else.
2. Compare against a known-good backup; identify whether the break is corruption or tampering.
3. Do not continue trusting that DB for approvals; restore from a verified backup or start a
   fresh data directory and rotate all keys.

## 9. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `EADDRINUSE` / port already in use on start | Another process (or old AEO) is listening on 8787 | Stop the other process (`Get-NetTCPConnection -LocalPort 8787` / `lsof -i :8787`), or start with `--port 8788` / `AEO_PORT=8788` |
| Syntax/runtime errors on start, `node:sqlite` missing | Node.js older than 26 | `node --version` must be `v26.x` or newer; install Node 26+ (nvm/installer) and retry |
| Dashboard shows 404/blank page or API root is JSON 404 | `web/dist` not built | Run `npm run web:build`, or set `AEO_WEB_DIR` to a built dashboard directory (default resolves `web/dist` relative to the package root, not cwd) |
| Task fails with "not allowed" / policy denied binary | Executable not in `AEO_ALLOWED_BINARIES` (defaults: Windows `node,git,python,python3`; Linux/macOS `node,npm,npx,git,python,python3`) | Confirm the intended binary; add it to the comma-separated `AEO_ALLOWED_BINARIES` and restart. Prefer a scoped wrapper over broad shells |
| Windows: `npm`/`npx` not found, or `.cmd`/`.bat` command rejected | `.cmd`/`.bat` shims cannot be spawned with `shell: false`; Windows default allowlist omits `npm`/`npx` and explicit `.cmd`/`.bat` commands raise `ValidationError` | Run scripts through an allowed real executable: `node script.js` (for npm, e.g. `node "C:\Program Files\nodejs\node_modules\npm\bin\npm-cli.js" install` or an `.exe` on `PATH`) |
| Task fails immediately with cwd error | `cwd` absolute or escapes `AEO_WORKSPACE_ROOT` | Use a relative `cwd` inside the workspace root; set `AEO_WORKSPACE_ROOT` (or `--workspace-root`) appropriately |
| `401` from API/CLI | Missing/invalid token | Pass `--token`, set `AEO_TOKEN`, or ensure `<data-dir>/admin.key` exists and matches the server's data dir |
| `403` from API | Role too low (viewer writing, non-admin reading audit) | Use an operator/admin key for mutations; admin for `/api/audit*` |
| `429` with `Retry-After` | Rate limit hit (`AEO_RATE_LIMIT_PER_MIN`, default 240/min) | Wait for the window, reduce polling, or raise/disable (`0`) the limit |
| `413` on `POST /api/runs` | JSON body larger than 1 MiB | Reduce pipeline/metadata size |
| `/readyz` returns `503` | DB check failed (permissions, disk full, corrupt path) | Check `AEO_DATA_DIR` permissions/free space and server logs |
| Run in `waiting_approval` forever | Approval gate not yet decided | `aeo approvals` → `aeo approve <id>` (or reject/cancel) |
| Run failed with budget error | `maxDurationMs`, `maxTaskAttempts` or `maxCostUsd` exceeded (`maxTaskAttempts` triggers immediately on attempt completion or lease recovery) | Increase budgets if appropriate, inspect retries with `aeo attempts` |
| Task retries then fails | Non-zero exit/timeout; check output | `aeo attempts <run-id> <task-key>`; fix command or raise `timeoutMs` / `maxAttempts` in pipeline |
| `aeo` not recognized after install | `PATH` not refreshed / `-NoPath` used | Open a new terminal, or run `~/.aeo/bin/aeo` (`$HOME\.aeo\bin\aeo.cmd`) and add the dir to `PATH` |
| `npm run package` fails missing `web/dist` | Dashboard not built | `npm run web:build`, then `npm run package` |

## 10. Upgrade and uninstall

- **Upgrade:** re-run the installer (it replaces `~/.aeo/app` and preserves nothing there);
  your data directory (`./data` or configured `AEO_DATA_DIR`) is untouched. Or `git pull`,
  `npm install`, `npm run check`, restart.
- **Uninstall (installed release):** stop the server, remove the launcher
  (`~/.aeo/bin/aeo` or `aeo.cmd`), remove `~/.aeo`, and remove `~/.aeo/bin` from `PATH` if you
  added it. Data directories you created with `aeo serve` are separate; delete them only after
  backing up what you need.
