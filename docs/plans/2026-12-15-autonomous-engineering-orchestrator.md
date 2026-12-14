# Autonomous Engineering Orchestrator (AEO)

เสร็จ = โปรแกรม AEO (Node 26 TypeScript service + CLI + Svelte web dashboard) รันได้จริงในเครื่อง,
`npm run check` ผ่าน (typecheck + tests + web build), reviewer ตรวจ diff แล้วไม่มี blocker,
push ขึ้น GitHub public repo `worrrrrr/autonomous-engineering-orchestrator` พร้อม GitHub Pages
ลิงก์จริงและ Release v0.1.0 ที่ดาวน์โหลด/ติดตั้งได้

## บริบท
- `D:\realwor` ว่างก่อนเริ่ม; git repo เริ่มที่ coordinator (`main`)
- Node v26.13.0 (รัน `.ts` native, `node:sqlite` ใช้ได้), npm, git, gh (auth `worrrrrr`), ไม่มี Docker/pnpm
- Runtime dependencies = 0; dev deps เท่านั้น (typescript, @types/node, svelte, vite, svelte-check, vite-plugin-svelte)
- Contracts: `src/shared/types.ts`, `docs/contracts.md` (frozen)
- Workers แยกไฟล์ตาม ownership ใน `docs/contracts.md`; coordinator รวม/ตรวจ/เผยแพร่

## สิ่งที่จะไม่ทำ
- ไม่เชื่อม LLM provider จริงใน v0.1 (มี `WorkerAdapter` + `ShellAdapter` + demo agent script)
- ไม่มี multi-node distributed queue, Kubernetes/Terraform, Docker image (ไม่มี Docker ในเครื่อง)
- ไม่มี web dashboard แบบ server-rendered; เป็น static SPA ที่ server เดียวกันเสิร์ฟ + GitHub Pages demo mode
- ไม่ deploy backend สาธารณะ (Pages เป็น static demo; ตัวจริงรันในเครื่อง/เซิร์ฟเวอร์ของผู้ใช้)
- ไม่ publish ขึ้น npm registry

## Task — Phase 0: Foundation (coordinator)
1. `package.json`, `tsconfig.json`, `web/package.json`, `.gitignore`, `LICENSE` — ตั้ง workspace, scripts, native TS — พิสูจน์: `npm install` exit 0, `node -e "require('node:sqlite')"` exit 0
2. `src/shared/types.ts`, `docs/contracts.md` — ตรึง domain + API + ownership — พิสูจน์: `npx tsc --noEmit` ไม่มี error ใน shared types
3. Plan artifact นี้ + initial commit — พิสูจน์: `git log --oneline -1`

## Task — Phase 1: Core engine (W1, Orca worker)
4. `src/core/errors.ts`, `redact.ts`, `audit.ts`, `pipeline.ts` — error types, redaction, hash-chained audit, DAG validation — พิสูจน์: `node --test tests/core`
5. `src/core/store.ts`, `executor.ts` — SQLite schema/repos, idempotent create, audit chain, ShellAdapter with allowlist/timeout/output cap — พิสูจน์: `node --test tests/core`
6. `src/core/scheduler.ts` — durable scheduler: concurrency, retries/backoff, approvals, cancel, budgets, lease recovery, events/audit — พิสูจน์: `node --test tests/core/scheduler.test.ts` (diamond DAG, retry, approval, cancel, budget, lease recovery, idempotency, failure cascade)
   - จุดยืนยัน: core tests ผ่านทั้งหมด + typecheck ผ่าน

## Task — Phase 2: API + CLI (W3, Orca worker; เริ่มหลัง/core พร้อม但是却ทำคู่ขนานตาม contract)
7. `src/server/auth.ts`, `config.ts`, `logger.ts`, `metrics.ts` — key store/RBAC, env config, JSON logs, Prometheus metrics — พิสูจน์: `node --test tests/server`
8. `src/server/app.ts` — REST API, SSE, static serving + security headers, body limit, rate limit, audit endpoints, createApp/startServer — พิสูจน์: `node --test tests/server` (401/403, CRUD, approval flow, SSE replay, audit verify, 413, 429, static)
9. `src/cli.ts` — serve/run/status/list/approvals/approve/reject/attempts/cancel/audit/keys/version/help — พิสูจน์: `node src/cli.ts version`, `node --test tests/cli`
   - จุดยืนยัน: API+CLI tests ผ่าน + typecheck ผ่าน

## Task — Phase 3: Web dashboard (W2, Orca worker, ขนานกับ Phase 1)
10. `web/vite.config.ts`, `web/tsconfig.json`, `web/index.html`, `web/src/**` — Svelte 5 ops console: live mode (API key login, SSE) + demo mode (mock seeded data, GitHub Pages), pages Dashboard/Run/Approvals/Audit/New Run/Docs — พิพิสูจน์: `npm run web:check` 0 errors, `npm run web:build` exit 0, `web/dist/index.html` มี
11. `web/src/lib/demo.ts` — seeded runs/audits + simulated progression/approve/reject/cancel/create — พิสูจน์: build ผ่าน + ตรวจด้วยตาใน demo mode (`?demo=1`): approve แล้ว task เดินต่อ
   - จุดยืนยัน: build + svelte-check ผ่าน; coordinator smoke ด้วย HTTP + browser/HTML check

## Task — Phase 4: Docs, CI, packaging (W4, Orca worker)
12. `examples/demo-agent.mjs`, `examples/engineering-pipeline.json` — ตัวอย่าง pipeline engineering (plan → implement → test → review พร้อม approval) ที่รันกับ ShellAdapter ได้จริง — พิสูจน์: `node examples/demo-agent.mjs plan` exit 0
13. `.github/workflows/ci.yml`, `.github/workflows/pages.yml` — CI (`npm ci`, `npm run check`) + Pages deploy (`BASE_PATH=/autonomous-engineering-orchestrator/`) — พิสูจน์: `node -e` parse YAML? หรือตรวจไฟล์ + `actionlint` ไม่มี; ตรวจด้วยตา + push แล้วดู `gh run`
14. `scripts/install.ps1`, `scripts/install.sh`, `scripts/package-release.mjs` — release zip + installer script — พิสูจน์: `npm run package` สร้าง zip; ทดสอบ extract/run `node src/cli.ts version` จาก zip
15. `README.md`, `docs/architecture.md`, `docs/threat-model.md`, `docs/runbook.md`, `docs/adr/*.md`, `SECURITY.md`, `CONTRIBUTING.md` — เอกสารตรงกับโค้ดจริง — พิสูจน์: `rg` ตรวจคำสั่ง/พอร์ต/endpoint ตรงกับ implementation + README quickstart รันได้
16. `.agents/skills/verify/SKILL.md` — verify commands + lockfile sha256 — พิสูจน์: hash ตรง `sha256sum package-lock.json`

## Task — Phase 5: Integration, verification, publish (coordinator + reviewer)
17. รวมงาน, รัน `npm run check`, smoke E2E: start server, `aeo run examples/engineering-pipeline.json`, approve, ดู succeeded; SSE/metrics/audit verify — พิสูจน์: output/exit code จริง
18. Orca reviewer worker ตรวจ code/diff หา bug/security/regression — พิสูจน์: review report + แก้ blocker ถ้ามี
19. `git init` remote, push, เปิด GitHub Pages, สร้าง Release v0.1.0 + asset zip, ตรวจ URL ตอบ 200 — พิสูจน์: `gh repo view`, `gh run list`, `curl` Pages/Release URL
20. อัปเดต `## ผล` ในแผน + knowledge add decisions/traps

## ตรวจอะไรหลังเสร็จ
- `npm run check` → exit 0 (tsc + svelte-check 0 errors, tests ผ่านทั้งหมด, web build สำเร็จ)
- `node src/cli.ts serve --port <p>` + curl `/healthz` → 200; E2E pipeline → succeeded
- reviewer report: ไม่มี blocker
- GitHub: repo public, Pages URL 200, Release v0.1.0 มี asset
- ตรวจด้วยตา: GitHub Pages demo mode แสดง dashboard และ approve แล้ว state เปลี่ยน; README quickstart ทำตามได้

## ผล

ทำจริง:
- Phase 0–4 ครบ: Node 26 native TypeScript + `node:sqlite` service, CLI `aeo`, Svelte 5 + Vite 8 dashboard (live + demo mode), examples, CI/Pages, installer/release script, docs/ADRs/OpenAPI/threat model/runbook ผ่าน Orca workers 4 ตัว (core, API+CLI, web, docs/CI/packaging) ใน workspace เดียวกัน
- Orca reviewer รอบ 1 พบ BLOCKER 1 (graceful stop→restart ทำให้ attempt_no ชน UNIQUE แล้ว run ค้าง), MAJOR 3 (Windows npm/npx `.cmd` spawn ไม่ได้, `/api/audit` total ถูก cap 1000, Minimal hello template เรียก step ที่ไม่มี), MINOR 9, NIT 3 — workers ทั้ง 4 แก้ครบ (attemptNo = MAX+1, platform-aware allowlist + reject `.cmd`/`.bat`, maxTaskAttempts บังคับทันที, bulk cancel approvals >500, audit total = countAudit + `beforeId`, HEAD บน API GET, rate limit ก่อน auth, templates ตรง examples JSON, validator mirror, demo approval หลัง deps, audit cursor, Runs/Overview pagination, docs/OpenAPI, installer shim relative, Windows CI matrix)
- Reviewer รอบ 2 ยืนยันว่า BLOCKER + MAJOR 2 ตัวแรกหายแล้ว แต่เหลือ MAJOR 1 (`src/server/config.ts` ยัง hardcode allowlist เดิมบน Windows) + MINOR 4/NIT 2 — coordinator แก้ครบ (config import `DEFAULT_ALLOWED_BINARIES` จาก executor + test, approvals default 100 + CLI `limit=1000`, Runs loadMore/refresh race guard, docs/contracts/OpenAPI/README/ADR actor + limit clamping, static/health exemption, Actions versions v7/v6/v5)
- หลักฐาน: `npm run check` exit 0 — tsc + svelte-check 0 errors, 92 tests (91 pass, 1 POSIX-only skip บน Windows), Vite build สำเร็จ; E2E `examples/engineering-pipeline.json`: plan→implement→test+docs→waiting_approval→approve→review→succeeded, audit chain valid (3 events), HEAD `/api/runs` 200, `/metrics` 200 (attempts_total 5), dashboard 200 + CSP; zip standalone (`node src/cli.ts version` → `aeo 0.1.0`) ไม่มี node_modules
- Publish: public repo https://github.com/worrrrrr/autonomous-engineering-orchestrator (commit สุดท้ายบน main), GitHub Pages https://worrrrrr.github.io/autonomous-engineering-orchestrator/ (HTTP 200, JS/CSS assets 200), CI ubuntu-latest + windows-latest ผ่าน, Release `v0.1.0` แนบ `aeo-orchestrator-v0.1.0.zip`, ทดสอบ `scripts/install.ps1` ติดตั้งจาก release จริงแล้วรัน `aeo version` ผ่าน

เบี่ยงจากแผน:
- ไม่มี LLM provider จริง (ตาม "สิ่งที่จะไม่ทำ") — `ShellAdapter` + demo agent เป็น reference adapter
- GitHub Pages เป็น static demo mode (ข้อมูลจำลองใน browser) ไม่มี backend; ตัวจริงรันในเครื่อง/เซิร์ฟเวอร์ผู้ใช้
- Actions ถูกอัปเดตเป็นเวอร์ชันล่าสุด (checkout@v7, setup-node@v7, upload-artifact@v7, configure-pages@v6, upload-pages-artifact@v5, deploy-pages@v5) หลังรอบแรกผ่านเพื่อลบ Node 20 deprecation warnings — ยืนยันด้วย workflow รอบ commit สุดท้าย

ค้าง: ไม่มี blocker; งานต่อยอดที่เป็นไปได้: real LLM WorkerAdapter, multi-node queue, Docker/K8s manifests, public hosted backend
