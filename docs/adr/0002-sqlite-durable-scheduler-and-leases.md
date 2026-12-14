# ADR 0002 — SQLite (WAL) durable scheduler with atomic claims and leases

## Status

Accepted (2026-12-15)

## Context

An autonomous engineering pipeline can run for minutes, crash, be cancelled, or hit a
timeout. We need durable run/task/attempt state, idempotent run creation, retries with
backoff, budgets, approval gates and recovery after a process crash — without operating an
external database for a single-node self-hosted tool. Multiple orchestrator instances may
briefly share the same database file (e.g. a restart racing a shut-down old process, or
tests with two instances), so task claiming must be safe.

## Decision

- Persist all orchestration state in SQLite via `node:sqlite` (`DatabaseSync`) in WAL mode
  with `foreign_keys` on and a `busy_timeout`, opened by `Store` on a file path (or
  `:memory:` for tests).
- Represent the DAG as `runs`, tasks, attempts, approvals, run events and audit rows; store
  pipeline definition JSON and all domain fields from `src/shared/types.ts`.
- Create runs and their tasks in a single transaction. A unique idempotency key makes replay
  return the existing run with `created: false` and no duplicate events/audit.
- Claims (`pending → running`) are atomic updates that record `workerId`, increment the task
  attempt, create the attempt row and set a lease (`leaseExpiresAt = now + leaseMs`). While
  the adapter runs, a heartbeat extends the lease every `heartbeatMs` (default `leaseMs / 3`).
- On each tick, any orchestrator recovers tasks whose lease is expired: attempt
  `lease_expired`, clear worker/lease, requeue with exponential backoff if attempts remain,
  otherwise fail task and run with cascade.
- Retry backoff is `backoffMs * 2^(attempt-1)` capped at 5 minutes via `nextRunAt`. Budgets
  (`maxDurationMs`, `maxTaskAttempts`, `maxCostUsd`) are enforced in the scheduler tick and
  after each attempt.
- The scheduler is a poll loop (`pollMs`, default 100 ms) with a non-overlapping tick guarded
  by an internal lock; `tick()` can be called directly in tests.

## Consequences

- Positive: durable local state with transactional guarantees and no external service; crash
  recovery via lease expiry works across processes sharing the DB file; idempotency and
  atomic claims are enforced by the store; tests can use `:memory:` or temp files and call
  `tick()` deterministically.
- Negative: single-node write serialization limits throughput and rules out multi-machine
  workers; polling adds up to `pollMs` latency and keeps a light constant load; SQLite file
  permissions are the security boundary for state at rest; clock skew between instances can
  cause early/late lease recovery, so lease tuning matters on overloaded hosts.
- Operational: backups must include WAL sidecar files or stop the server first (see
  `docs/runbook.md`).
