# Security Policy

## Supported versions

| Version | Supported |
|---|---|
| `0.1.x` (latest release) | Yes |
| Older / unreleased commits | No |

Security fixes are made on `main` and published as a new release; only the latest release is
supported.

## Reporting a vulnerability

Please report vulnerabilities **privately** — do not open a public GitHub issue, discussion or
pull request containing exploit details.

- Preferred: GitHub private vulnerability reporting at
  <https://github.com/worrrrrr/autonomous-engineering-orchestrator/security/advisories/new>
  (Security tab → "Report a vulnerability").
- Include: affected version/commit, environment (OS, Node version), a description of the
  issue and impact, reproduction steps or a proof of concept, and any suggested fix.
- We aim to acknowledge reports within a few business days and will coordinate disclosure
  timing with you. Please allow time for a fix and release before public disclosure.

## Scope

**In scope**

- Authentication/authorization flaws in the API and CLI (API key handling, RBAC bypass,
  unauthenticated access to protected routes or SSE).
- `ShellAdapter` and pipeline validation weaknesses: allowlist bypass, shell injection,
  `cwd`/path traversal escaping the workspace root, environment variable secret leakage into
  child processes, timeout/abort kill failures.
- Audit log tampering or hash-chain verification bypass.
- HTTP server issues: request body limit bypass, rate limit bypass, path traversal or unsafe
  static serving, missing security headers/CSP, SSE leaks between runs, CORS misconfiguration.
- Idempotency replay creating duplicate runs or duplicate side effects.
- Dashboard vulnerabilities (XSS, unsafe rendering, secret exposure in live mode) and issues
  in the release packaging/installer scripts (path handling, arbitrary overwrite).
- Denial of service that bypasses documented limits (concurrency, output cap, request size,
  rate limit) in a realistic deployment.

**Out of scope**

- Anything a pipeline command itself does. Pipelines execute allowed binaries on the host
  with the server user's privileges by design; there is no OS sandbox in v0.1. Running
  untrusted pipelines without container/VM isolation is a documented residual risk (see
  `docs/threat-model.md`).
- The static GitHub Pages **demo mode**, which has no backend and uses fabricated in-browser
  data. Do not enter real secrets there.
- Missing hardening that requires a compromised host account, physical access, or
  write access to the data directory (write access to `data/` is equivalent to admin; audit
  chain limitations are documented).
- Vulnerabilities in third-party dev dependencies with no exploitable impact on shipped
  runtime code (runtime has zero npm dependencies), or reports produced only by automated
  scanners without a demonstrated impact.
- Social engineering, spam, or volumetric attacks against `github.io` hosting.

## Design notes

- **Keys:** only SHA-256 hashes of API keys are stored in `data/api-keys.json`. The
  auto-generated bootstrap admin key is written once in plaintext to `data/admin.key`.
  `AEO_API_KEYS` supplies plaintext keys from the environment only. Roles: viewer, operator,
  admin; audit endpoints are admin-only.
- **Execution:** `ShellAdapter` spawns without a shell, enforces a platform-specific binary
  allowlist (Windows: `node,git,python,python3`; Linux/macOS adds `npm,npx`; explicit
  `.cmd`/`.bat` commands are rejected on Windows), confines `cwd` to `AEO_WORKSPACE_ROOT`,
  strips `AEO_.*(KEY|TOKEN|SECRET)` from task env, caps output at 64 KiB per stream and kills
  process trees on timeout/cancel. It does **not** sandbox the process — use a container, VM or
  low-privilege user for untrusted pipelines.
- **Audit:** run lifecycle events (`run.created`, `run.completed`, `run.cancelled`) and approval
  decisions (`approval.approved`, `approval.rejected`) are SHA-256 hash-chained (`prevHash` +
  stable JSON of the entry); task progress is stored as run events, not audit rows. Verify with
  `aeo audit --verify` or `GET /api/audit/verify`; `GET /api/audit` returns an exact `total` and
  supports `beforeId` cursor pagination (limit max 1000).
- **HTTP:** 1 MiB JSON body limit, per-key/IP rate limit (default 240/min), strict CSP and
  security headers, path-safe static serving, CORS disabled unless `AEO_CORS_ORIGIN` is set.
  Bind to loopback (`AEO_HOST=127.0.0.1`) by default and put a TLS reverse proxy in front of
  any non-loopback deployment.
- **Logs:** structured logs are redacted; attempt output is stored as captured, so avoid
  printing secrets in tasks.

Full threat model and residual risks: [`docs/threat-model.md`](docs/threat-model.md).
