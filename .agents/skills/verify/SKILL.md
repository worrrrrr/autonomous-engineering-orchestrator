---
name: verify
description: Verification commands for AEO (Autonomous Engineering Orchestrator) — typecheck, tests, web build, full check, smoke, packaging and installers, with the claim each command proves, expected results, timings and the package-lock.json SHA-256. Use when you need evidence that a change is correct, before saying work is complete, or when the lockfile changes.
---

# verify — AEO verification commands

Run from the repository root (`D:\realwor` or a checkout). Node.js **>= 26** is required
(`node --version`). Do not claim a check passed without pasting its actual output/exit code.

## Lockfile fingerprint

- `lockfile-sha256: fbd19f7813161b591e4538a8cd62a2b6dd6c272bfdf02726200953d623015772`
- Refresh this value whenever `package-lock.json` changes:
  - `certutil -hashfile package-lock.json SHA256` (Windows), or
  - `node -e "const c=require('crypto'),f=require('fs');console.log(c.createHash('sha256').update(f.readFileSync('package-lock.json')).digest('hex'))"`
  - `sha256sum package-lock.json` (POSIX).
- If the recorded hash no longer matches the current `package-lock.json`, the lockfile changed:
  re-run `npm ci` / `npm install`, re-run the checks below, and update this line.

## Commands

| Command | Claim proven | Expected result | Approx. time | When to use |
|---|---|---|---|---|
| `npm run typecheck` | `src/` + `tests/` typecheck under Node 26 erasable TS and the Svelte dashboard typechecks | exit `0`, no `tsc` errors, `svelte-check` 0 errors | 15–40 s | After editing any `.ts` or `web/**` file |
| `npm test` | All `node:test` suites (core scheduler/store/pipeline/audit/redact/executor, server API/auth/SSE, CLI) pass | exit `0`, all tests pass, 0 failures | 10–40 s | After changing core/server/CLI behavior; before PR |
| `node --test tests/core/scheduler.test.ts` | DAG execution, retry/backoff, approval, cancel, budgets, lease recovery, idempotency, failure cascade (targeted) | exit `0`, all subtests pass | 5–20 s | Fast loop while editing the scheduler |
| `npm run web:build` | Dashboard compiles with Vite 8 + Svelte 5 and emits static assets | exit `0`, `web/dist/index.html` exists | 3–15 s | After editing `web/**`, or before `npm run package` / checking static serving |
| `npm run check` | CI gate: typecheck → tests → web build (what `.github/workflows/ci.yml` runs after `npm ci` on `ubuntu-latest` and `windows-latest`) | exit `0` across all three stages | 30–90 s | Before saying work is complete; before PR/publish |
| `node src/cli.ts version` | CLI entrypoint loads natively on Node 26 | exit `0`, prints version | < 1 s | Smoke test after CLI/packaging changes |
| `node src/cli.ts --help` | CLI command surface loads and prints usage | exit `0`, usage text on stdout | < 1 s | Smoke test after CLI changes |
| `node examples/demo-agent.mjs plan` | Demo agent runs a valid step on Windows/PowerShell and exits 0; invalid steps exit 1 | exit `0` with `[plan] ...` lines; `node examples/demo-agent.mjs nope` exits `1` with stderr | 1–2 s | After editing examples or pipeline validation |
| `node --check examples/demo-agent.mjs` and `node --check scripts/package-release.mjs` | Example and packaging scripts parse as ESM on Node 26 | exit `0`, no output | < 1 s | After editing either `.mjs` file |
| Pipeline JSON sanity (`node -e` script) | `examples/engineering-pipeline.json` is valid JSON with the expected tasks/deps/config | prints OK, exit `0` | < 1 s | After editing the example pipeline |
| PowerShell parse of `scripts/install.ps1` (`[System.Management.Automation.Language.Parser]::ParseFile(...)`) | Installer script has no syntax errors | `powershell-parse: OK`, 0 parse errors | < 1 s | After editing `install.ps1` |
| `npm run package` | Standalone release tree + zip build; requires `src/cli.ts` and `web/dist` (run `npm run web:build` first) | exit `0`, prints `dist-release/aeo-orchestrator-v<version>.zip`, size and SHA-256 | 5–20 s | Before publishing a release; after editing packaging/install scripts |
| Extract zip + `node <staged>/src/cli.ts version` | Release artifact runs standalone with zero `npm install` | exit `0`, prints version | 5–20 s | After `npm run package` (release verification) |

## Notes and failure triage

- `npm run check` is the single authoritative gate. CI (`.github/workflows/ci.yml`) runs
  `npm ci` then `npm run check` on a matrix of `ubuntu-latest` and `windows-latest`; the Windows
  job additionally parses `scripts/install.ps1` with the PowerShell parser. Local runs after
  `npm install` should match CI.
- Platform behavior to keep in mind: on Windows the default `ShellAdapter` allowlist is
  `node,git,python,python3` and explicit `.cmd`/`.bat` commands are rejected (`npm`/`npx` are
  `.cmd` shims); on Linux/macOS the default is `node,npm,npx,git,python,python3`. The Windows CI
  leg covers these paths.
- The verify skill itself does not modify files. It is read-only evidence gathering.
- `npm run package` intentionally fails with a clear message if `web/dist/index.html` or
  `src/cli.ts` is missing; build the web app first. It excludes `node_modules`, `.git`,
  `data`, `tests` and `workspace` from the release.
- `scripts/install.ps1` is syntax-checked locally; executing it downloads a GitHub release, so
  only run it against a published release/tag.
- Web build output goes to `web/dist/` (gitignored). Release staging goes to
  `dist-release/` (gitignored). `workspace/aeo-demo/` is produced by the demo agent (gitignored).
- Timing values are approximate on a typical developer machine and in GitHub Actions.
