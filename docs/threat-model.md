# AEO Threat Model

Scope: AEO v0.1 — the single-node orchestrator (`src/core`, `src/server`, `src/cli.ts`), the
static dashboard (`web/`), and the packaging/install scripts (`scripts/`, `.github/workflows/`).
AEO is designed to run on a developer machine or an internal server behind the operator's own
network controls.

## 1. Assets

| Asset | Why it matters |
|---|---|
| API keys (`data/admin.key`, `data/api-keys.json`, `AEO_API_KEYS`, browser `localStorage` `aeo.key`) | Grant control over runs, approvals and audit |
| Pipeline definitions and run metadata | May contain internal repository names, commands, paths, notes |
| Workspace files and host processes | Tasks execute real commands with the server user's privileges |
| SQLite state (runs, tasks, attempts, approvals, events) | Integrity of orchestration state and attempt output (may include logs) |
| Audit log (hash chain in SQLite) | Non-repudiation of who created, approved, cancelled or failed runs |
| Dashboard static bundle and release artifacts | Supply-chain integrity of what users run |

## 2. Trust boundaries

```text
[ Browser / CLI client ] --HTTP(S)--> [ AEO server ] --spawn--> [ child processes on host ]
                                           |
                                           +--> [ data dir: SQLite, api-keys.json, admin.key ]
[ GitHub Pages static demo ]  (no backend; in-browser mock data only)
[ GitHub release zip / installer scripts ] --download--> [ user's ~/.aeo ]
```

- **Browser/CLI → server:** untrusted input (headers, JSON body, query params, SSE token).
- **Server → child process:** pipeline-supplied command/args/cwd/env crosses into OS process
  execution.
- **Server → data dir:** local filesystem; anyone who can read/write it controls keys and state.
- **Operator → release/install path:** scripts fetched from `main` / release assets over TLS.

## 3. Threats and mitigations

| Threat | Mitigation in AEO |
|---|---|
| **API key leakage via disk** | Only SHA-256 hashes of keys are stored in `api-keys.json`; the plaintext auto-generated admin key is written once to `data/admin.key` (local file, operator should restrict permissions and never commit `data/`). `AEO_API_KEYS` plaintext stays in the environment and is never written to disk. |
| **API key leakage via logs/errors** | Structured JSON logs pass strings through `redactString`/`redactObject` (bearer tokens, `sk-…`, `ghp_…`, `gho_…`, `github_pat_…`, `AIza…`, `xox?-…`, `AKIA…`, URL `token|key|secret|password|api_key=…`, JSON password fields). The CLI never prints existing tokens; `aeo keys create` intentionally prints the newly created key once so the operator can store it. Logs are written to stdout/stderr, not into run events. |
| **API key leakage in URLs** | Keys are normally sent in `Authorization: Bearer`. SSE also accepts `?token=` because browser `EventSource` cannot set headers; this is a documented trade-off — query strings may appear in proxy/access logs, so use a short-lived key or terminate TLS carefully, and keep the server on loopback by default. |
| **Unauthorized actions / privilege escalation** | Server-side RBAC on every `/api/*` route: viewer = GET/HEAD except audit; operator = viewer + create run/cancel/approve/reject; admin = everything including audit. Key verification hashes the presented token and compares safely. `/metrics` requires any valid key; `/healthz`, `/readyz`, static assets and `GET /` expose no state. |
| **Command injection** | `ShellAdapter` never enables a shell: commands are an executable plus argument array (`spawn` with no shell), so pipeline args cannot inject shell metacharacters. The executable basename must be on `AEO_ALLOWED_BINARIES` (default Windows: `node,git,python,python3`; Linux/macOS: `node,npm,npx,git,python,python3`). Explicit `.cmd`/`.bat` commands are rejected with a `ValidationError` on Windows because batch shims require a shell — use a real `.exe` or `node script.js`. `cwd` is resolved and verified inside `AEO_WORKSPACE_ROOT`. |
| **Path traversal** | Pipeline validation rejects absolute or escaping `cwd`; `resolveWorkspaceDir` resolves and checks containment before spawn. Static serving resolves request paths safely inside `web/dist` with SPA fallback to `index.html`, rejecting traversal. |
| **Secret leakage into child processes** | `ShellAdapter` builds the child environment from a fixed safe base list (`PATH`, `PATHEXT`, `SystemRoot`, `windir`, `ComSpec`, `TEMP`, `TMP`, `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`) plus explicit task `env`, and strips keys matching `/^AEO_.*(KEY|TOKEN|SECRET)/i`. Other ambient secrets (e.g. unrelated cloud credentials) are not inherited, though files readable by the OS user remain accessible to the child. |
| **SSRF** | Not applicable in the default design: the server makes no outbound HTTP requests based on pipeline input. Browsers only talk to the same-origin API; CORS is disabled unless a single `AEO_CORS_ORIGIN` is configured. Note the default allowlist excludes `curl`/`wget`; if an operator allows them, pipelines can make network calls at the OS level. |
| **Output/log secret leakage** | Attempt stdout/stderr are capped at 64 KiB per stream (`…[truncated]` appended) and stored as captured; they are visible to viewers of that run. Commands that print secrets can still persist them in attempt output — avoid passing secrets to tasks and prefer consuming them via explicit task env. Server logs are redacted; attempt output is not rewritten. |
| **Audit tampering** | Audit rows cover run lifecycle (`run.created`, `run.completed`, `run.cancelled`) and approval decisions (`approval.approved`, `approval.rejected`); task/run progress is emitted as separate non-chained `RunEvent`s. Audit rows are append-only and hash-chained: each hash is SHA-256 over `prevHash + "\n" + stableStringify({ts, actor, action, entityType, entityId, detail})` (sorted keys), starting from `GENESIS_HASH` (64 zeros). `verifyAudit`/`GET /api/audit/verify`/`aeo audit --verify` check linkage and recomputed hashes and report the failing event id. `GET /api/audit` returns an exact `total` count and supports a `beforeId` cursor. Audit endpoints are admin-only. Residual: someone with write access to the SQLite file can rewrite the whole chain consistently; anchor/preserve copies off-box if that matters. |
| **Idempotency replay / duplicate runs** | `Idempotency-Key` is recorded with the run and checked atomically in the same transaction as creation; a replay returns the original run (`created: false`, HTTP `200 { replayed: true }`) without new events or audit entries. The key comes only from the header and is unique per store. |
| **DoS via oversized requests** | JSON bodies are limited to 1 MiB (HTTP `413`). Fixed-window rate limit per API key (or IP when unauthenticated) applies to `/api/*` and `/metrics` before auth rejection, default 240 requests/60 s (`429` + `Retry-After`; `AEO_RATE_LIMIT_PER_MIN=0` disables). `/healthz`, `/readyz` and static assets are exempt (deploy rate limiting at the proxy if static traffic is untrusted). |
| **DoS via tasks** | Per-attempt timeout (`timeoutMs`, default 60 000 ms) kills the process tree; per-run concurrency (1..32) and global `AEO_MAX_CONCURRENCY` (default 8) bound parallelism; `maxAttempts` 1..10; exponential backoff capped at 5 minutes; run budgets cap duration, total attempts and cumulative cost (`maxTaskAttempts` is enforced immediately when an attempt completes or a lease is recovered, not after backoff); stdout/stderr caps bound disk/memory per attempt. |
| **Child process escape / container escape** | AEO v0.1 has **no OS sandbox or container boundary**. Allowlisted binaries run directly on the host as the server user. The allowlist and no-shell spawn prevent accidental injection but not a malicious pipeline (e.g. `node -e …` is allowed and is arbitrary code). Treat pipeline authoring as privileged: run untrusted pipelines in a container, VM or dedicated low-privilege account with restricted filesystem/network. There is no container to escape in AEO itself. |
| **Cross-origin attacks / XSS** | Dashboard login key lives in `localStorage`; HTML responses carry a strict CSP (`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`. No external network assets are loaded by the dashboard. CORS is off by default. |
| **Malicious release / installer** | Release zips are built only from owned directories, excluding `node_modules`, `.git`, `data`, `tests`; installers download over HTTPS from the `worrrrrr/autonomous-engineering-orchestrator` GitHub release URL, verify Node >= 26, and extract over a cleaned `~/.aeo/app`. Residual: no code signing; users should verify the release checksum published with the release. |
| **Supply chain** | Zero runtime npm dependencies; dev dependencies are limited to TypeScript, `@types/node`, Svelte, Vite, `svelte-check` and the Svelte Vite plugin, locked via `package-lock.json`. CI runs `npm ci` + `npm run check` on Ubuntu and Windows (the Windows job also parses `scripts/install.ps1`). |

## 4. Residual risks and operator guidance

1. **Host execution is privileged.** Any `operator` (not just `admin`) can submit a pipeline
   whose allowed binary (e.g. `node`) runs arbitrary code as the server user. Only give operator
   keys to trusted users; isolate the service when pipelines are not fully trusted.
2. **Local file trust.** `data/` contains the admin key, SQLite state and audit chain. Protect
   with OS permissions, exclude from backups you do not control, and treat write access as
   equivalent to admin access.
3. **No encryption at rest.** SQLite, attempt logs, `api-keys.json` (hashes) and `admin.key`
   (plaintext) rely on filesystem/disk encryption. Attempt output may contain sensitive data.
4. **SSE query-string token.** `?token=` can leak into logs/proxies. Prefer Bearer headers for
   non-browser clients and loopback/TLS for browser use.
5. **Loopback by default.** Binding `AEO_HOST` to a non-loopback interface exposes the API to
   the network. Put it behind a TLS reverse proxy with authentication/network restrictions and
   never send keys over plaintext HTTP off-host.
6. **Audit chain is local.** Deleting or rewriting the entire DB can hide history; ship or
   anchor verified audit exports if tamper evidence must survive host compromise.
7. **Static demo mode has no backend.** GitHub Pages / `?demo=1` runs entirely in the browser
   with fabricated seeded data. Never paste real API keys or secrets into the demo, and do not
   mistake it for a live deployment. The key entered in live mode is stored in browser
   `localStorage` under `aeo.key`, so shared-browser use requires logout/clear.
8. **Rate limit is per-process, fixed-window.** A single-node in-memory limiter; restarting the
   server resets counters and horizontal deployments would not share it.

## 5. Reporting

Report vulnerabilities privately per [SECURITY.md](../SECURITY.md); do not open a public issue
with exploit details.
