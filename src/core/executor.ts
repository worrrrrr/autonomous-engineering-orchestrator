import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { ValidationError } from './errors.ts';
import type { TaskExecutionContext, TaskResult, WorkerAdapter } from '../shared/types.ts';

// On Windows `npm`/`npx` are .cmd shims which cannot be spawned with
// shell:false; keep them out of the Windows default allowlist. POSIX can
// execute them directly via shebang.
export const DEFAULT_ALLOWED_BINARIES: readonly string[] = Object.freeze(
  process.platform === 'win32'
    ? ['node', 'git', 'python', 'python3']
    : ['node', 'npm', 'npx', 'git', 'python', 'python3'],
);

const SAFE_ENV_KEYS: readonly string[] = [
  'PATH',
  'PATHEXT',
  'SystemRoot',
  'windir',
  'ComSpec',
  'TEMP',
  'TMP',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
];

const SECRET_ENV_RE = /^AEO_.*(KEY|TOKEN|SECRET)/i;

function findProcessEnv(key: string): string | undefined {
  const direct = process.env[key];
  if (direct !== undefined) return direct;
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toLowerCase() === lower && v !== undefined) return v;
  }
  return undefined;
}

/**
 * Build a safe child-process environment: a minimal OS allowlist plus optional
 * base overrides and task env. Any key matching /^AEO_.*(KEY|TOKEN|SECRET)/i
 * is stripped from task-supplied values.
 */
export function buildSafeEnv(
  taskEnv?: Record<string, string>,
  baseEnvOverride?: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_ENV_KEYS) {
    const value = findProcessEnv(key);
    if (value !== undefined) env[key] = value;
  }
  const apply = (source?: Record<string, string>): void => {
    if (!source) return;
    for (const [key, value] of Object.entries(source)) {
      if (typeof value !== 'string') continue;
      if (key.length === 0 || key.includes('=') || key.includes('\0')) continue;
      if (SECRET_ENV_RE.test(key)) continue;
      env[key] = value;
    }
  };
  apply(baseEnvOverride);
  apply(taskEnv);
  return env;
}

function normalizePathForCompare(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function isInsideDir(rootAbs: string, candidateAbs: string): boolean {
  const root = normalizePathForCompare(rootAbs);
  const candidate = normalizePathForCompare(candidateAbs);
  const rel = path.relative(root, candidate);
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  const first = rel.split(path.sep)[0];
  return first !== '..';
}

/**
 * Resolve `cwd` relative to `workspaceRoot` and verify it stays inside the
 * workspace (including symlink resolution). Throws ValidationError otherwise.
 */
export function resolveWorkspaceDir(workspaceRoot: string, cwd: string = '.'): string {
  if (typeof workspaceRoot !== 'string' || workspaceRoot.trim().length === 0) {
    throw new ValidationError('Workspace root must be a non-empty string');
  }
  if (typeof cwd !== 'string') {
    throw new ValidationError('Working directory must be a string');
  }
  if (cwd.includes('\0')) {
    throw new ValidationError('Working directory must not contain null bytes');
  }
  if (
    path.isAbsolute(cwd) ||
    path.win32.isAbsolute(cwd) ||
    path.posix.isAbsolute(cwd) ||
    /^[A-Za-z]:/.test(cwd)
  ) {
    throw new ValidationError(`Working directory must be relative to the workspace root: ${cwd}`, {
      cwd,
    });
  }

  const rootAbs = path.resolve(workspaceRoot);
  const candidate = path.resolve(rootAbs, cwd === '' ? '.' : cwd);
  if (!isInsideDir(rootAbs, candidate)) {
    throw new ValidationError(`Working directory escapes workspace root: ${cwd}`, { cwd });
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(candidate);
  } catch {
    throw new ValidationError(`Working directory does not exist: ${cwd}`, { cwd });
  }
  if (!stat.isDirectory()) {
    throw new ValidationError(`Working directory is not a directory: ${cwd}`, { cwd });
  }

  try {
    const realRoot = fs.realpathSync(rootAbs);
    const realCandidate = fs.realpathSync(candidate);
    if (!isInsideDir(realRoot, realCandidate)) {
      throw new ValidationError(`Working directory escapes workspace root: ${cwd}`, { cwd });
    }
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    throw new ValidationError(`Unable to resolve working directory: ${cwd}`, { cwd });
  }

  return candidate;
}

function rawBinaryBasename(name: string): string {
  const segments = name.split(/[\\/]/);
  return segments[segments.length - 1] ?? name;
}

function strippedBinaryName(name: string): string {
  return rawBinaryBasename(name.trim())
    .toLowerCase()
    .replace(/\.(exe|cmd)$/i, '');
}

/** Windows .cmd/.bat batch shims require cmd.exe and cannot be spawned shell:false. */
function isWindowsBatchShim(command: string): boolean {
  if (process.platform !== 'win32') return false;
  return /\.(cmd|bat)$/i.test(rawBinaryBasename(command.trim()));
}

interface Capture {
  push(chunk: Buffer): void;
  text(): string;
}

function createCapture(maxBytes: number): Capture {
  const limit = Math.max(0, Math.floor(maxBytes));
  const chunks: Buffer[] = [];
  let stored = 0;
  let truncated = false;

  return {
    push(chunk: Buffer): void {
      if (chunk.length === 0) return;
      const remaining = limit - stored;
      if (remaining <= 0) {
        truncated = true;
        return;
      }
      if (chunk.length <= remaining) {
        chunks.push(chunk);
        stored += chunk.length;
      } else {
        chunks.push(chunk.subarray(0, remaining));
        stored += remaining;
        truncated = true;
      }
    },
    text(): string {
      const base = Buffer.concat(chunks, stored).toString('utf8');
      return truncated ? `${base}…[truncated]` : base;
    },
  };
}

function killProcessTree(child: ChildProcess): void {
  const killNow = (): void => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill('SIGKILL');
    } catch {
      // best effort
    }
  };
  if (!child.pid) {
    killNow();
    return;
  }
  if (process.platform === 'win32') {
    let fallbackTimer: NodeJS.Timeout | null = null;
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        shell: false,
      });
      killer.on('error', () => {
        if (fallbackTimer) {
          clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
        killNow();
      });
      killer.unref();
      // Give taskkill a moment to terminate the whole tree before falling back.
      fallbackTimer = setTimeout(killNow, 500);
      fallbackTimer.unref();
    } catch {
      killNow();
    }
    return;
  }
  killNow();
}

interface ShellAdapterOptions {
  allowedBinaries?: string[];
  baseEnv?: Record<string, string>;
  maxOutputBytes?: number;
}

class CommandError extends Error {
  stdout?: string;
  stderr?: string;
  code?: string;
}

export const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;

export class ShellAdapter implements WorkerAdapter {
  readonly name = 'shell';
  private readonly allowed: Set<string>;
  private readonly allowedList: string[];
  private readonly baseEnv?: Record<string, string>;
  private readonly maxOutputBytes: number;

  constructor(options: ShellAdapterOptions = {}) {
    const list = options.allowedBinaries ?? [...DEFAULT_ALLOWED_BINARIES];
    this.allowedList = list.map((item) => String(item));
    this.allowed = new Set(this.allowedList.map((item) => strippedBinaryName(item)));
    this.baseEnv = options.baseEnv;
    const max = options.maxOutputBytes;
    this.maxOutputBytes =
      typeof max === 'number' && Number.isFinite(max) && max >= 0
        ? Math.floor(max)
        : DEFAULT_MAX_OUTPUT_BYTES;
  }

  isAllowed(command: string): boolean {
    if (typeof command !== 'string' || command.trim().length === 0) return false;
    return this.allowed.has(strippedBinaryName(command));
  }

  execute(context: TaskExecutionContext): Promise<TaskResult> {
    return new Promise<TaskResult>((resolve, reject) => {
      const command = context.task.command.command;
      const args = Array.isArray(context.task.command.args)
        ? context.task.command.args.map((arg) => String(arg))
        : [];

      if (isWindowsBatchShim(command)) {
        reject(
          new ValidationError(
            `Command "${command}" is a Windows batch shim (.cmd/.bat) and cannot be spawned without a shell; use a real .exe or invoke "node" with the script path`,
            { command },
          ),
        );
        return;
      }

      if (!this.isAllowed(command)) {
        reject(
          new ValidationError(
            `Command "${command}" is not allowed by the allowlist (allowed: ${this.allowedList.join(', ')})`,
            { command, allowed: this.allowedList },
          ),
        );
        return;
      }

      const cwd = context.cwd;
      if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
        reject(new ValidationError('Working directory must be an absolute path', { cwd }));
        return;
      }
      try {
        if (!fs.statSync(cwd).isDirectory()) {
          reject(new ValidationError(`Working directory is not a directory: ${cwd}`, { cwd }));
          return;
        }
      } catch {
        reject(new ValidationError(`Working directory does not exist: ${cwd}`, { cwd }));
        return;
      }

      if (context.signal?.aborted) {
        reject(new CommandError(`Command "${command}" cancelled before start`));
        return;
      }

      const env = buildSafeEnv(context.env, this.baseEnv);
      const stdoutCap = createCapture(this.maxOutputBytes);
      const stderrCap = createCapture(this.maxOutputBytes);

      let child: ChildProcess;
      try {
        child = spawn(command, args, {
          cwd,
          env,
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reject(new CommandError(`Failed to start command "${command}": ${message}`));
        return;
      }

      let settled = false;
      let timedOut = false;
      let aborted = false;
      let abortMessage: string | null = null;
      let timeoutTimer: NodeJS.Timeout | null = null;
      let killFallbackTimer: NodeJS.Timeout | null = null;

      const cleanup = (): void => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (killFallbackTimer) {
          clearTimeout(killFallbackTimer);
          killFallbackTimer = null;
        }
        try {
          context.signal?.removeEventListener('abort', onAbort);
        } catch {
          // ignore
        }
      };

      const fail = (error: CommandError): void => {
        if (settled) return;
        settled = true;
        cleanup();
        error.stdout = stdoutCap.text();
        error.stderr = stderrCap.text();
        reject(error);
      };

      const succeed = (exitCode: number): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          exitCode,
          stdout: stdoutCap.text(),
          stderr: stderrCap.text(),
        });
      };

      const armKillFallback = (message: string, isTimeout: boolean): void => {
        if (killFallbackTimer) return;
        killFallbackTimer = setTimeout(() => {
          const err = new CommandError(message);
          if (isTimeout) {
            timedOut = true;
          } else {
            aborted = true;
            abortMessage = message;
          }
          fail(err);
        }, 2000);
      };

      const onTimeout = (): void => {
        if (settled || timedOut) return;
        timedOut = true;
        const message = `Command "${command}" timed out after ${context.timeoutMs}ms`;
        killProcessTree(child);
        armKillFallback(message, true);
      };

      const onAbort = (): void => {
        if (settled || aborted) return;
        aborted = true;
        abortMessage = `Command "${command}" cancelled`;
        killProcessTree(child);
        armKillFallback(abortMessage, false);
      };

      child.stdout?.on('data', (chunk: Buffer | string) => {
        stdoutCap.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      });
      child.stderr?.on('data', (chunk: Buffer | string) => {
        stderrCap.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      });

      child.once('error', (err: Error) => {
        fail(new CommandError(`Failed to start command "${command}": ${err.message}`));
      });

      child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
        if (settled) return;
        if (timedOut) {
          fail(new CommandError(`Command "${command}" timed out after ${context.timeoutMs}ms`));
          return;
        }
        if (aborted) {
          fail(new CommandError(abortMessage ?? `Command "${command}" cancelled`));
          return;
        }
        const exitCode = code !== null ? code : signal !== null ? 1 : 0;
        succeed(exitCode);
      });

      if (Number.isFinite(context.timeoutMs) && context.timeoutMs > 0) {
        timeoutTimer = setTimeout(onTimeout, context.timeoutMs);
      }
      try {
        context.signal?.addEventListener('abort', onAbort, { once: true });
        if (context.signal?.aborted) onAbort();
      } catch {
        // ignore
      }
    });
  }
}
