import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_ALLOWED_BINARIES,
  ShellAdapter,
  buildSafeEnv,
  resolveWorkspaceDir,
} from '../../src/core/executor.ts';
import { ValidationError } from '../../src/core/errors.ts';
import type { TaskExecutionContext, TaskResult } from '../../src/shared/types.ts';

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aeo-core-exec-'));
}

function makeContext(
  root: string,
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: Record<string, string>;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): TaskExecutionContext {
  return {
    run: { id: 'run-1' } as never,
    task: {
      id: 'task-1',
      command: { command, args, cwd: '.', env: options.env ?? {} },
    } as never,
    attemptId: 'attempt-1',
    cwd: options.cwd ?? root,
    env: options.env ?? {},
    timeoutMs: options.timeoutMs ?? 10_000,
    signal: options.signal ?? new AbortController().signal,
  };
}

async function waitForProcessGone(pid: number, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

test('resolveWorkspaceDir resolves inside workspace and rejects escapes', () => {
  const root = tempRoot();
  try {
    fs.mkdirSync(path.join(root, 'sub', 'dir'), { recursive: true });
    fs.writeFileSync(path.join(root, 'file.txt'), 'x');

    assert.equal(resolveWorkspaceDir(root, '.'), path.resolve(root));
    assert.equal(resolveWorkspaceDir(root, 'sub'), path.join(path.resolve(root), 'sub'));
    assert.equal(resolveWorkspaceDir(root, 'sub/dir'), path.join(path.resolve(root), 'sub', 'dir'));

    for (const cwd of ['..', '../outside', 'sub/../..', '/etc', 'C:\\Windows', '\\\\server\\share']) {
      assert.throws(
        () => resolveWorkspaceDir(root, cwd),
        (err: unknown) => err instanceof ValidationError,
        `expected reject for ${cwd}`,
      );
    }
    assert.throws(() => resolveWorkspaceDir(root, 'missing-dir'), ValidationError);
    assert.throws(() => resolveWorkspaceDir(root, 'file.txt'), ValidationError);
    assert.throws(() => resolveWorkspaceDir(root, 'bad\0dir'), ValidationError);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildSafeEnv strips AEO secret keys and keeps safe overrides', () => {
  const env = buildSafeEnv(
    {
      SAFE_VAR: 'keep',
      AEO_API_KEY: 'secret1',
      AEO_TOKEN: 'secret2',
      AEO_CLIENT_SECRET: 'secret3',
      aeo_lower_token: 'secret4',
      AEO_BASE: 'not-secret',
    },
    { CUSTOM_BASE: 'base', AEO_ADMIN_KEY: 'secret5' },
  );
  assert.equal(env.SAFE_VAR, 'keep');
  assert.equal(env.CUSTOM_BASE, 'base');
  assert.equal(env.AEO_BASE, 'not-secret');
  assert.equal(env.AEO_API_KEY, undefined);
  assert.equal(env.AEO_TOKEN, undefined);
  assert.equal(env.AEO_CLIENT_SECRET, undefined);
  assert.equal(env.aeo_lower_token, undefined);
  assert.equal(env.AEO_ADMIN_KEY, undefined);
});

test('DEFAULT_ALLOWED_BINARIES is platform-aware (Windows excludes npm/npx w .cmd shims)', () => {
  assert.ok(DEFAULT_ALLOWED_BINARIES.includes('node'));
  assert.ok(DEFAULT_ALLOWED_BINARIES.includes('git'));
  assert.ok(DEFAULT_ALLOWED_BINARIES.includes('python'));
  assert.ok(DEFAULT_ALLOWED_BINARIES.includes('python3'));
  if (process.platform === 'win32') {
    assert.equal(DEFAULT_ALLOWED_BINARIES.includes('npm'), false);
    assert.equal(DEFAULT_ALLOWED_BINARIES.includes('npx'), false);
    assert.equal(DEFAULT_ALLOWED_BINARIES.includes('npm.cmd'), false);
    assert.equal(DEFAULT_ALLOWED_BINARIES.includes('npx.cmd'), false);
  } else {
    assert.ok(DEFAULT_ALLOWED_BINARIES.includes('npm'));
    assert.ok(DEFAULT_ALLOWED_BINARIES.includes('npx'));
  }
});

test('Windows: .cmd/.bat batch shims are rejected clearly before spawn', { skip: process.platform !== 'win32' }, async () => {
  const root = tempRoot();
  try {
    const adapter = new ShellAdapter({ allowedBinaries: ['npm', 'npx', 'node'] });
    for (const command of [
      'npm.cmd',
      'npx.cmd',
      'NPM.CMD',
      'node.cmd',
      'C:\\Program Files\\nodejs\\npm.cmd',
      'run.bat',
    ]) {
      await assert.rejects(
        () => adapter.execute(makeContext(root, command, ['--version'])),
        (err: unknown) => {
          assert.ok(err instanceof ValidationError, String(err));
          assert.match(err.message, /batch shim/i);
          assert.match(err.message, /without a shell/i);
          assert.match(err.message, /real \.exe|invoke "node"/i);
          return true;
        },
      );
    }

    // Windows defaults exclude npm/npx so even bare `npm` is rejected by allowlist.
    const defaults = new ShellAdapter();
    assert.equal(defaults.isAllowed('npm'), false);
    assert.equal(defaults.isAllowed('npx'), false);
    assert.equal(defaults.isAllowed('node'), true);
    for (const command of ['npm', 'npx']) {
      await assert.rejects(
        () => defaults.execute(makeContext(root, command, ['--version'])),
        /not allowed/i,
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('POSIX: default allowlist accepts npm/npx', { skip: process.platform === 'win32' }, () => {
  const adapter = new ShellAdapter();
  assert.equal(adapter.isAllowed('npm'), true);
  assert.equal(adapter.isAllowed('npx'), true);
  assert.equal(adapter.isAllowed('node'), true);
});

test('ShellAdapter runs allowed binaries and captures stdout/stderr', async () => {
  const root = tempRoot();
  try {
    assert.ok(DEFAULT_ALLOWED_BINARIES.includes('node'));
    const adapter = new ShellAdapter();
    assert.equal(adapter.name, 'shell');
    const ctx = makeContext(root, process.execPath, [
      '-e',
      "process.stdout.write('hello'); process.stderr.write('warn'); process.exit(0)",
    ]);
    const result = await adapter.execute(ctx);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, 'hello');
    assert.equal(result.stderr, 'warn');

    const failing = await adapter.execute(
      makeContext(root, 'node', ['-e', 'process.exit(3)']),
    );
    assert.equal(failing.exitCode, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ShellAdapter rejects non-allowlisted binaries and shell-like command strings', async () => {
  const root = tempRoot();
  try {
    const adapter = new ShellAdapter({ allowedBinaries: ['node'] });
    for (const command of ['bash', 'node & echo pwned', 'node;whoami', 'not-node']) {
      await assert.rejects(
        () => adapter.execute(makeContext(root, command, ['-e', '0'])),
        (err: unknown) => {
          assert.ok(err instanceof ValidationError, String(err));
          assert.match(err.message, /not allowed/i);
          return true;
        },
      );
    }
    const gitOnly = new ShellAdapter({ allowedBinaries: ['git'] });
    await assert.rejects(
      () => gitOnly.execute(makeContext(root, 'node', ['-e', '0'])),
      /not allowed/i,
    );
    assert.equal(gitOnly.isAllowed('git'), true);
    assert.equal(gitOnly.isAllowed('GIT.EXE'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ShellAdapter caps and truncates stdout/stderr at maxOutputBytes', async () => {
  const root = tempRoot();
  try {
    const adapter = new ShellAdapter({ allowedBinaries: ['node'], maxOutputBytes: 64 });
    const result = await adapter.execute(
      makeContext(root, 'node', [
        '-e',
        "process.stdout.write('A'.repeat(500)); process.stderr.write('B'.repeat(500));",
      ]),
    );
    assert.equal(result.exitCode, 0);
    assert.ok(result.stdout.startsWith('A'.repeat(64)));
    assert.ok(result.stdout.endsWith('…[truncated]'));
    assert.ok(!result.stdout.includes('A'.repeat(65)));
    assert.equal(result.stdout.length, 64 + '…[truncated]'.length);
    assert.ok(result.stderr.startsWith('B'.repeat(64)));
    assert.ok(result.stderr.endsWith('…[truncated]'));
    assert.ok(!result.stderr.includes('B'.repeat(65)));

    // Output below the limit is not marked truncated.
    const small = await adapter.execute(
      makeContext(root, 'node', ['-e', "process.stdout.write('short')"], {}),
    );
    assert.equal(small.stdout, 'short');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ShellAdapter timeout kills the process tree and rejects with timed out', async () => {
  const root = tempRoot();
  try {
    const adapter = new ShellAdapter({ allowedBinaries: ['node'] });
    const started = Date.now();
    let caught: Error | null = null;
    try {
      await adapter.execute(
        makeContext(
          root,
          'node',
          ['-e', 'process.stdout.write(String(process.pid)); setInterval(() => {}, 1000);'],
          { timeoutMs: 150 },
        ),
      );
    } catch (err) {
      caught = err as Error;
    }
    assert.ok(caught, 'expected timeout rejection');
    assert.match(caught.message, /timed out/i);
    assert.ok(Date.now() - started < 4000);
    const pidText = (caught as Error & { stdout?: string }).stdout ?? '';
    const pid = Number.parseInt(pidText.trim(), 10);
    if (Number.isFinite(pid) && pid > 0) {
      assert.equal(await waitForProcessGone(pid), true, `process ${pid} still alive after timeout`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ShellAdapter abort kills the running process', async () => {
  const root = tempRoot();
  try {
    const adapter = new ShellAdapter({ allowedBinaries: ['node'] });
    const controller = new AbortController();
    const promise = adapter.execute(
      makeContext(
        root,
        'node',
        ['-e', 'process.stdout.write(String(process.pid)); setInterval(() => {}, 1000);'],
        { timeoutMs: 10_000, signal: controller.signal },
      ),
    );
    setTimeout(() => controller.abort(), 180);
    let caught: Error | null = null;
    try {
      await promise;
    } catch (err) {
      caught = err as Error;
    }
    assert.ok(caught, 'expected abort rejection');
    assert.match(caught.message, /cancel/i);
    const pidText = (caught as Error & { stdout?: string }).stdout ?? '';
    const pid = Number.parseInt(pidText.trim(), 10);
    if (Number.isFinite(pid) && pid > 0) {
      assert.equal(await waitForProcessGone(pid), true, `process ${pid} still alive after abort`);
    }

    // Already-aborted signal rejects before spawning.
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () =>
        adapter.execute(
          makeContext(root, 'node', ['-e', '0'], { signal: preAborted.signal }),
        ),
      /cancel/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ShellAdapter never uses a shell: shell metacharacters in args stay literal', async () => {
  const root = tempRoot();
  try {
    const adapter = new ShellAdapter({ allowedBinaries: ['node'] });
    const result: TaskResult = await adapter.execute(
      makeContext(root, 'node', [
        '-e',
        "process.stdout.write(process.argv.slice(1).join('|'))",
        'a&b',
        'c|d',
        '>out.txt',
        '$(whoami)',
        '`echo nope`',
      ]),
    );
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, 'a&b|c|d|>out.txt|$(whoami)|`echo nope`');
    assert.equal(fs.existsSync(path.join(root, 'out.txt')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ShellAdapter child env includes safe base + task env without AEO secrets', async () => {
  const root = tempRoot();
  try {
    const adapter = new ShellAdapter({
      allowedBinaries: ['node'],
      baseEnv: { CUSTOM_BASE: 'base-yes', AEO_TOKEN: 'never-leak' },
    });
    const result = await adapter.execute(
      makeContext(root, 'node', [
        '-e',
        "process.stdout.write(JSON.stringify({safe:process.env.SAFE_VAR,base:process.env.CUSTOM_BASE,key:process.env.AEO_API_KEY??null,token:process.env.AEO_TOKEN??null,secret:process.env.AEO_CLIENT_SECRET??null}))",
      ], {
        env: {
          SAFE_VAR: 'task-yes',
          AEO_API_KEY: 'super-secret',
          AEO_TOKEN: 'super-secret',
          AEO_CLIENT_SECRET: 'super-secret',
        },
      }),
    );
    assert.equal(result.exitCode, 0);
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    assert.equal(parsed.safe, 'task-yes');
    assert.equal(parsed.base, 'base-yes');
    assert.equal(parsed.key, null);
    assert.equal(parsed.token, null);
    assert.equal(parsed.secret, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
