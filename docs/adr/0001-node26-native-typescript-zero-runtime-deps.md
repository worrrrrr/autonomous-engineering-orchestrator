# ADR 0001 — Node.js 26 native TypeScript and zero runtime dependencies

## Status

Accepted (2026-12-15)

## Context

AEO is a self-hosted orchestrator that operators download as a release zip and run on a
developer machine or internal server. We want the smallest possible operational and
supply-chain footprint, and the target runtime is Node.js 26, which executes erasable
TypeScript files directly and ships `node:sqlite`, `node:test`, `node:http` and
`node:crypto`. Adding a web framework, ORM, logger, metrics library or CLI parser would pull
in runtime dependencies that need `npm install`, auditing and versioning.

## Decision

- Runtime code is TypeScript executed natively by Node.js >= 26; the release ships `.ts`
  sources with no build step.
- Only **erasable TypeScript syntax** is allowed (no enums, namespaces or constructor parameter
  properties). Relative imports use explicit `.ts` extensions and type-only imports use
  `import type`.
- **Zero runtime dependencies.** `package.json` contains only dev dependencies (TypeScript,
  `@types/node`, Svelte, Vite, `svelte-check`, `@sveltejs/vite-plugin-svelte`). HTTP routing,
  SSE, auth, redaction, audit hashing, logging, Prometheus formatting and CLI parsing are small
  in-repo modules built on Node built-ins.
- State is stored with built-in `node:sqlite`; tests use `node:test`.
- `engines.node` is `>=26.0.0`, and installers refuse to run on older Node versions with a
  clear error.

## Consequences

- Positive: release zip runs with `node src/cli.ts` and no `npm install`; minimal dependency
  and supply-chain risk; one language and type model across core, API, CLI and tests; no build
  artifacts to drift from source.
- Negative: requires a very recent Node.js (26+), which may lag on some managed environments;
  Node's native TypeScript support only accepts erasable syntax, so enums/parameter properties
  are unavailable and must be replaced with unions/plain fields; we maintain small
  hand-written infrastructure (router, metrics, CLI parser) and must test it ourselves.
- Constraints on contributors: typecheck must run with `tsc --noEmit` targeting Node 26;
  adding a runtime dependency requires a new ADR and changes the packaging contract.
