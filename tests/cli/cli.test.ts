import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startServer } from '../../src/server/app.ts';
import { verifyApiKey } from '../../src/server/auth.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_PATH = path.join(REPO_ROOT, 'src', 'cli.ts');

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('AEO_')) delete env[key];
  }
  return { ...env, ...extra };
}

function runCli(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {},
): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [CLI_PATH, ...args],
      {
        cwd: options.cwd ?? REPO_ROOT,
        env: options.env ?? cleanEnv(),
        timeout: options.timeout ?? 25_000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        let code = 0;
        if (error) {
          if (typeof error.code === 'number') code = error.code;
          else if (error.killed) code = 124;
          else code = 1;
        }
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
    void child;
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  fn: () => Promise<T | false | null | undefined>,
  timeoutMs = 15_000,
  intervalMs = 100,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition');
    await sleep(intervalMs);
  }
}

async function fetchDetail(url: string, token: string, runId: string): Promise<any> {
  const res = await fetch(`${url}/api/runs/${encodeURIComponent(runId)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  return res.json();
}

test('CLI version, help, unknown flags and commands exit codes', async () => {
  const version = await runCli(['version']);
  assert.equal(version.code, 0, version.stderr);
  assert.match(version.stdout, /^aeo 0\.1\.0/);

  const help = await runCli(['--help']);
  assert.equal(help.code, 0, help.stderr);
  assert.ok(help.stdout.includes('Usage:'));
  assert.ok(help.stdout.includes('aeo serve'));

  const helpCmd = await runCli(['help']);
  assert.equal(helpCmd.code, 0);
  assert.ok(helpCmd.stdout.includes('Usage:'));

  const unknownFlag = await runCli(['list', '--bogus']);
  assert.equal(unknownFlag.code, 2);
  assert.ok(unknownFlag.stderr.includes('Unknown flag'));
  assert.ok(unknownFlag.stderr.includes('Usage:'));

  const unknownFlagGlobal = await runCli(['--nope']);
  assert.equal(unknownFlagGlobal.code, 2);

  const unknownCommand = await runCli(['frobnicate']);
  assert.equal(unknownCommand.code, 2);
  assert.ok(unknownCommand.stderr.includes('Unknown command'));

  const noArgs = await runCli([]);
  assert.equal(noArgs.code, 2);
  assert.ok(noArgs.stderr.includes('Usage:'));

  const badFlagForCommand = await runCli(['version', '--json']);
  assert.equal(badFlagForCommand.code, 2);
  assert.ok(badFlagForCommand.stderr.includes('Unknown flag'));
});

test('CLI local keys create/list/revoke operate on dataDir and hide plaintext in storage', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aeo-cli-keys-'));
  try {
    const dataDir = path.join(dir, 'data');
    const create = await runCli([
      'keys',
      'create',
      '--role',
      'viewer',
      '--name',
      'ci-viewer',
      '--data-dir',
      dataDir,
    ]);
    assert.equal(create.code, 0, create.stderr);
    const keyMatch = /Key: (aeo_viewer_[0-9a-f]{48})/.exec(create.stdout);
    assert.ok(keyMatch, `expected plaintext key in output:\n${create.stdout}`);
    const idMatch = /ID: (\S+)/.exec(create.stdout);
    assert.ok(idMatch);
    const plaintext = keyMatch[1]!;
    const keyId = idMatch[1]!;

    const stored = await readFile(path.join(dataDir, 'api-keys.json'), 'utf8');
    assert.ok(!stored.includes(plaintext), 'plaintext key must not be stored');
    assert.ok(verifyApiKey(dataDir, plaintext, {}));
    assert.equal(verifyApiKey(dataDir, plaintext, {})?.role, 'viewer');

    const list = await runCli(['keys', 'list', '--data-dir', dataDir]);
    assert.equal(list.code, 0, list.stderr);
    assert.ok(list.stdout.includes('ci-viewer'));
    assert.ok(list.stdout.includes('viewer'));
    assert.ok(list.stdout.includes(keyId));
    assert.ok(!list.stdout.includes(plaintext));

    // Revoke using a unique id prefix.
    const revoke = await runCli(['keys', 'revoke', keyId.slice(0, 12), '--data-dir', dataDir]);
    assert.equal(revoke.code, 0, revoke.stderr);
    assert.ok(revoke.stdout.includes(keyId));
    assert.equal(verifyApiKey(dataDir, plaintext, {}), null);

    const listAfter = await runCli(['keys', 'list', '--data-dir', dataDir]);
    assert.equal(listAfter.code, 0);
    assert.ok(!listAfter.stdout.includes('ci-viewer'));

    const badRole = await runCli(['keys', 'create', '--role', 'root', '--name', 'x', '--data-dir', dataDir]);
    assert.equal(badRole.code, 2);

    // Missing local token gives a helpful error and does not hit the network.
    const missingToken = await runCli([
      'list',
      '--server',
      'http://127.0.0.1:9',
      '--data-dir',
      path.join(dir, 'empty-data'),
    ]);
    assert.equal(missingToken.code, 1);
    assert.match(missingToken.stderr, /aeo serve|--token/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI end-to-end against a live server: run, status, list, attempts, audit, approvals, cancel', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aeo-cli-e2e-'));
  const dataDir = path.join(dir, 'data');
  const workspaceRoot = path.join(dir, 'workspace');
  await mkdir(workspaceRoot, { recursive: true });

  const token = 'aeo_admin_cli_e2e_token';
  const env: NodeJS.ProcessEnv = {
    AEO_API_KEYS: JSON.stringify([{ id: 'admin-cli', name: 'CLI Admin', role: 'admin', key: token }]),
  };
  const started = await startServer({
    dataDir,
    workspaceRoot,
    webDir: path.join(dir, 'missing-web'),
    host: '127.0.0.1',
    port: 0,
    env,
    rateLimitPerMin: 5000,
    logger: 'silent',
  });
  const url = started.url;
  try {
    const serverArgs = ['--server', url, '--token', token];

    const pipelinePath = path.join(dir, 'pipeline.json');
    await writeFile(
      pipelinePath,
      JSON.stringify({
        name: 'cli-e2e',
        tasks: [
          {
            key: 'a',
            name: 'CLI Task',
            command: { command: 'node', args: ['-e', 'console.log("cli-e2e-output")'] },
          },
        ],
      }),
    );

    const submitted = await runCli([
      'run',
      pipelinePath,
      ...serverArgs,
      '--no-watch',
      '--idempotency-key',
      'cli-idem-1',
    ]);
    assert.equal(submitted.code, 0, submitted.stderr);
    const runId = /Run ID: ([0-9a-f-]+)/.exec(submitted.stdout)?.[1];
    assert.ok(runId, `expected run id in output:\n${submitted.stdout}`);

    const replay = await runCli([
      'run',
      pipelinePath,
      ...serverArgs,
      '--no-watch',
      '--idempotency-key',
      'cli-idem-1',
    ]);
    assert.equal(replay.code, 0, replay.stderr);
    assert.ok(replay.stdout.includes(`Run ID: ${runId}`));
    assert.ok(replay.stdout.includes('Replayed: yes'));

    await waitFor(async () => {
      const detail = await fetchDetail(url, token, runId);
      return detail.run.status === 'succeeded';
    });

    const statusJson = await runCli(['status', runId, '--json', ...serverArgs]);
    assert.equal(statusJson.code, 0, statusJson.stderr);
    const detail = JSON.parse(statusJson.stdout);
    assert.equal(detail.run.id, runId);
    assert.equal(detail.run.status, 'succeeded');
    assert.equal(detail.tasks.length, 1);
    assert.equal(detail.tasks[0].status, 'succeeded');
    assert.equal(detail.attempts.length, 1);

    const statusPlain = await runCli(['status', runId, ...serverArgs]);
    assert.equal(statusPlain.code, 0, statusPlain.stderr);
    assert.ok(statusPlain.stdout.includes(`Run: ${runId}`));
    assert.ok(statusPlain.stdout.includes('Status: succeeded'));

    const listJson = await runCli(['list', '--json', ...serverArgs]);
    assert.equal(listJson.code, 0, listJson.stderr);
    const listed = JSON.parse(listJson.stdout);
    assert.ok(listed.runs.some((r: { id: string }) => r.id === runId));
    const listPlain = await runCli(['list', ...serverArgs]);
    assert.equal(listPlain.code, 0);
    assert.ok(listPlain.stdout.includes('succeeded'));
    assert.ok(listPlain.stdout.includes('cli-e2e'));

    const attempts = await runCli(['attempts', runId, 'a', ...serverArgs]);
    assert.equal(attempts.code, 0, attempts.stderr);
    assert.ok(attempts.stdout.includes('Attempt #1'));
    assert.ok(attempts.stdout.includes('cli-e2e-output'));

    const logs = await runCli(['logs', runId, 'a', ...serverArgs]);
    assert.equal(logs.code, 0, logs.stderr);
    assert.ok(logs.stdout.includes('cli-e2e-output'));

    const auditVerify = await runCli(['audit', '--verify', ...serverArgs]);
    assert.equal(auditVerify.code, 0, auditVerify.stderr);
    assert.ok(auditVerify.stdout.includes('Audit chain valid'));

    const auditVerifyJson = await runCli(['audit', '--verify', '--json', ...serverArgs]);
    assert.equal(auditVerifyJson.code, 0, auditVerifyJson.stderr);
    const verification = JSON.parse(auditVerifyJson.stdout);
    assert.equal(verification.valid, true);
    assert.ok(verification.count >= 1);

    const auditJson = await runCli(['audit', '--json', ...serverArgs]);
    assert.equal(auditJson.code, 0, auditJson.stderr);
    const audit = JSON.parse(auditJson.stdout);
    assert.ok(audit.events.length >= 1);
    assert.ok(audit.total >= 1);

    const auditPlain = await runCli(['audit', ...serverArgs]);
    assert.equal(auditPlain.code, 0, auditPlain.stderr);
    assert.ok(auditPlain.stdout.includes('Audit events:'));

    // Watch -> waiting_approval exits 0 and prints approval instructions.
    const approvalPath = path.join(dir, 'approval.json');
    await writeFile(
      approvalPath,
      JSON.stringify({
        name: 'cli-approval',
        tasks: [
          {
            key: 'gated',
            command: { command: 'node', args: ['-e', 'console.log("cli-approved-output")'] },
            approvalRequired: true,
          },
        ],
      }),
    );
    const watchRun = await runCli(['run', approvalPath, ...serverArgs]);
    assert.equal(watchRun.code, 0, watchRun.stderr);
    assert.ok(watchRun.stdout.includes('Waiting for approval'));
    const approvalId = /Approval ID: (\S+)/.exec(watchRun.stdout)?.[1];
    assert.ok(approvalId, `expected approval id in output:\n${watchRun.stdout}`);
    const watchedRunId = /Run ID: ([0-9a-f-]+)/.exec(watchRun.stdout)?.[1];
    assert.ok(watchedRunId);

    const approvalsList = await runCli(['approvals', '--status', 'pending', ...serverArgs]);
    assert.equal(approvalsList.code, 0, approvalsList.stderr);
    assert.ok(approvalsList.stdout.includes(approvalId));

    const approve = await runCli(['approve', approvalId, '--note', 'ok from cli', ...serverArgs]);
    assert.equal(approve.code, 0, approve.stderr);
    assert.ok(approve.stdout.includes(`Approved approval ${approvalId}`));

    await waitFor(async () => {
      const d = await fetchDetail(url, token, watchedRunId);
      return d.run.status === 'succeeded';
    });

    // Reject command.
    const rejectRun = await runCli(['run', approvalPath, ...serverArgs, '--no-watch']);
    assert.equal(rejectRun.code, 0, rejectRun.stderr);
    const rejectRunId = /Run ID: ([0-9a-f-]+)/.exec(rejectRun.stdout)?.[1];
    assert.ok(rejectRunId);
    const waiting = await waitFor(async () => {
      const d = await fetchDetail(url, token, rejectRunId);
      return d.run.status === 'waiting_approval' ? d : false;
    });
    const rejectApprovalId = waiting.approvals.find((a: { status: string }) => a.status === 'pending')?.id;
    assert.ok(rejectApprovalId);
    const reject = await runCli(['reject', rejectApprovalId, '--note', 'nope', ...serverArgs]);
    assert.equal(reject.code, 0, reject.stderr);
    assert.ok(reject.stdout.includes(`Rejected approval ${rejectApprovalId}`));
    const rejectedDetail = await fetchDetail(url, token, rejectRunId);
    assert.equal(rejectedDetail.run.status, 'failed');

    // Failing pipeline with watch exits 1.
    const failPath = path.join(dir, 'fail.json');
    await writeFile(
      failPath,
      JSON.stringify({
        name: 'cli-fail',
        tasks: [{ key: 'boom', command: { command: 'node', args: ['-e', 'process.exit(3)'] } }],
      }),
    );
    const failRun = await runCli(['run', failPath, ...serverArgs]);
    assert.equal(failRun.code, 1);
    assert.match(failRun.stderr, /Run failed/);

    // Cancel command.
    const slowPath = path.join(dir, 'slow.json');
    await writeFile(
      slowPath,
      JSON.stringify({
        name: 'cli-slow',
        tasks: [
          {
            key: 'slow',
            command: { command: 'node', args: ['-e', 'setTimeout(() => {}, 5000)'] },
          },
        ],
      }),
    );
    const slowRun = await runCli(['run', slowPath, ...serverArgs, '--no-watch']);
    assert.equal(slowRun.code, 0, slowRun.stderr);
    const slowId = /Run ID: ([0-9a-f-]+)/.exec(slowRun.stdout)?.[1];
    assert.ok(slowId);
    const cancel = await runCli(['cancel', slowId, ...serverArgs]);
    assert.equal(cancel.code, 0, cancel.stderr);
    assert.ok(cancel.stdout.includes('Status: cancelled'));

    // Unknown run HTTP error is clear and non-zero.
    const missing = await runCli(['status', 'does-not-exist', ...serverArgs]);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /404|NOT_FOUND|not found/i);
  } finally {
    await started.close();
    await rm(dir, { recursive: true, force: true });
  }
});
