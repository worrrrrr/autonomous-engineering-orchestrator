# ADR 0003 — API-key RBAC with hashed storage and hash-chained audit log

## Status

Accepted (2026-12-15)

## Context

The API can launch arbitrary allowlisted processes and decide approval gates, so it needs
authentication and authorization even on localhost, plus an accountable history of who did
what. A self-hosted single-node tool should not require an external identity provider or
database. Keys and audit data sit in the local data directory, which an attacker with file
access might read or modify.

## Decision

- **Authentication:** opaque random API keys sent as `Authorization: Bearer <key>` (SSE also
  accepts `?token=` because browser `EventSource` cannot set headers). Keys are stored in
  `data/api-keys.json` as SHA-256 hashes only; verification hashes the presented token and
  compares safely.
- **Bootstrap:** when no admin key exists, the server/CLI generates `aeo_admin_<48 hex>`,
  stores only its hash, and writes the plaintext once to `<dataDir>/admin.key` for local
  operators. `AEO_API_KEYS` env JSON can override keys for tests/ops without writing
  plaintext to disk.
- **Authorization:** three roles — `viewer` (GET/HEAD on `/api/*` except audit), `operator`
  (viewer + create run, cancel, approve/reject), `admin` (everything including audit).
  `/metrics` requires any valid key; `/healthz`, `/readyz`, static assets and `GET /` are
  public. Role checks happen server-side on every request.
- **Accountability:** run lifecycle changes and approval decisions append audit events —
  `run.created`, `run.completed` (with `status` `"succeeded"` or `"failed"`), `run.cancelled`,
  `approval.approved` and `approval.rejected` — with actor convention
  (`key:<id> (<name>)` for API clients and CLI mutations through the API, `system` for
  scheduler) inside a
  serialized transaction. Task transitions, retries and other progress are separate
  `RunEvent` rows and are not part of the audit chain. Each audit event stores `prevHash` and
  `hash = SHA-256(prevHash + "\n" + stableStringify(entry))`, starting from `GENESIS_HASH`
  (64 zeros). `verifyAudit`/`aeo audit --verify` checks linkage and recomputed hashes and
  reports the failing event id as `brokenAt`.
- Logs pass through redaction (`redactString`/`redactObject`). The CLI never prints existing
  tokens; `aeo keys create` intentionally prints the newly created key once so the operator can
  store it.

## Consequences

- Positive: no external IdP; no plaintext keys in the key file; least-privilege separation
  between read-only viewers, operators who run/approve work, and admins who read audit;
  tampering with or deleting individual audit rows is detectable; verification is a single
  CLI/API call.
- Negative: no key expiry, OIDC or per-pipeline ACLs in v0.1; rotating the bootstrap key is a
  manual operator procedure; the audit chain is only tamper-evident relative to an untrusted
  writer who does not rewrite the whole chain (off-box anchoring is future work); `?token=`
  for SSE can appear in proxy/access logs; operators can execute arbitrary allowlisted
  binaries, so key distribution must be trusted.
- Security notes: `admin.key` is plaintext on disk and must be permission-protected; loss of
  the data directory or key file is handled with local CLI key commands.
