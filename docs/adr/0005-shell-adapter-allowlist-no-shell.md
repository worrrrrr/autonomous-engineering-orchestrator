# ADR 0005 — ShellAdapter: no shell, binary allowlist, workspace-confined cwd, safe env

## Status

Accepted (2026-12-15)

## Context

Pipelines describe commands as `{ command, args, cwd, env }`. Passing those strings to a
system shell makes every pipeline a command-injection vector, especially when pipelines come
from an API client. An autonomous engineering tool also wants to limit which executables run
and prevent a task from wandering outside its workspace, while keeping arbitrary custom
adapters possible. v0.1 has no container runtime available and does not ship an OS sandbox.

## Decision

- `ShellAdapter implements WorkerAdapter` is the default executor. It spawns the executable
  directly with an argument vector and **never** sets `shell: true`.
- Executable basenames must be in `allowedBinaries`. The default is platform-specific:
  `node`, `git`, `python`, `python3` on Windows, and `node`, `npm`, `npx`, `git`, `python`,
  `python3` on Linux/macOS. `npm`/`npx` are excluded on Windows because they are `.cmd` shims
  that cannot be spawned with `shell: false`; any explicit `.cmd`/`.bat` command is rejected on
  Windows with a `ValidationError` (use a real `.exe` or `node script.js`). The `.exe` suffix is
  stripped for comparison on Windows. Unknown binaries are rejected with a clear error.
  Operators can change the list with `AEO_ALLOWED_BINARIES`.
- `cwd` is relative to `AEO_WORKSPACE_ROOT` (default process cwd), defaults to `.`, cannot be
  absolute and is resolved/verified to stay inside the workspace root before spawn
  (`resolveWorkspaceDir`).
- Child environment is a safe base (`PATH`, `PATHEXT`, `SystemRoot`, `windir`, `ComSpec`,
  `TEMP`, `TMP`, `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`) plus explicit task `env`;
  keys matching `/^AEO_.*(KEY|TOKEN|SECRET)/i` are stripped.
- Output is captured with a cap (default 64 KiB per stream, appending `…[truncated]`).
  Timeout/abort kills the process tree (best-effort `taskkill /pid <pid> /T /F` on Windows)
  and rejects with an error containing `timed out`; `windowsHide: true` avoids console
  windows.
- `WorkerAdapter` remains an interface so tests and future runners (LLM agents, containers)
  can replace the adapter without changing the scheduler.

## Consequences

- Positive: shell metacharacters in args cannot be interpreted; clear failure for
  disallowed binaries; workspace containment by default; fewer ambient secrets leak to child
  processes; bounded output and reliable timeout kills; adapter seam for future backends.
- Negative: pipelines that relied on shell features (pipes, redirection, globbing,
  `&&`) must invoke an allowed binary such as `node` or an explicit script; on Windows `npm`
  and `npx` cannot be invoked directly (use a real `.exe` or `node script.js`). The
  allowlist is not a security sandbox - any allowed binary (notably `node -e`) can run
  arbitrary code with the server user's OS privileges. Running untrusted pipelines requires a
  container, VM or low-privilege account; this is documented as a residual risk in
  `docs/threat-model.md`.
- Operational: adding a binary requires editing `AEO_ALLOWED_BINARIES` and restarting;
  scripts that need a shell should be committed inside the workspace and launched via an
  allowed runtime. On Windows, avoid `.cmd`/`.bat` shims: invoke the JavaScript entrypoint with
  `node` (for example `node script.js`) or point the pipeline at a real `.exe`.
