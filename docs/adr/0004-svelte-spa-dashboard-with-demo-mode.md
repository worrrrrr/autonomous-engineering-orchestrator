# ADR 0004 — Svelte 5 static SPA dashboard with in-browser demo mode

## Status

Accepted (2026-12-15)

## Context

Operators need a visual console for runs, task DAGs, attempt logs, approvals and audit
verification, with live updates. We also want a public, always-available demonstration on
GitHub Pages without deploying a backend (the plan explicitly avoids a publicly deployed
server). The dashboard must be served by the AEO server itself on the same origin in live
use, with no external network assets.

## Decision

- Build a single-page app with **Svelte 5 + Vite 8** in the `web/` workspace, emitting static
  assets to `web/dist`. `vite.config.ts` sets `base: process.env.BASE_PATH || '/'` so the same
  build works at `/` (server) and `/autonomous-engineering-orchestrator/` (GitHub Pages), and
  proxies `/api`, `/healthz`, `/readyz`, `/metrics` to `http://127.0.0.1:8787` in dev.
- The AEO server serves `web/dist` for non-API GETs with SPA fallback to `index.html`, safe
  path resolution, security headers and a strict CSP (`script-src 'self'`, no external
  assets).
- **Live mode** calls same-origin `/api/*` with `Authorization: Bearer <key>`, asks for the
  key on a login screen, validates via `/api/me`, stores it in `localStorage` under `aeo.key`,
  and receives events over SSE. It shows loading/error/empty states and never fabricates data.
- **Demo mode** is selected on `*.github.io` hosts or with `?demo=1`. It uses an in-browser
  mock client with realistic seeded runs, tasks, attempts, a pending approval and audit chain,
  plus simulated timers for creating/approving/rejecting/cancelling. No network calls. A
  banner states that data is demo data and links to the repo/releases and local quickstart.
- UI: dark-first ops console using CSS custom-property tokens (no hardcoded hex in
  components), responsive down to ~390 px, accessible labels/focus states, inline SVG icons.
- CI (`.github/workflows/ci.yml`) runs `npm ci` and `npm run check`; Pages workflow builds
  with `BASE_PATH=/autonomous-engineering-orchestrator/` and deploys via
  `actions/configure-pages`, `actions/upload-pages-artifact` (path `web/dist`) and
  `actions/deploy-pages`.

## Consequences

- Positive: one static bundle serves both self-hosted live use and a backend-free public
  demo; no server-side rendering or public backend to secure; fast, dependency-light UI;
  release zip includes `web/dist` and runs without building.
- Negative: demo mode duplicates domain behavior in the browser and can drift from the real
  scheduler (acceptable for a clearly labelled demo; live verification uses the real server);
  live mode stores the API key in `localStorage`, so shared browsers require logout; SSE
  needs `?token=` for `EventSource` (noted in the threat model); the dashboard requires a
  built `web/dist` when running from source (`npm run web:build`).
