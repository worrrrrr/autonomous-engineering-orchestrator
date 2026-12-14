import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConflictError, NotFoundError, ValidationError } from '../../src/core/errors.ts';
import { ShellAdapter } from '../../src/core/executor.ts';
import { Orchestrator, type OrchestratorConfig } from '../../src/core/scheduler.ts';
import { Store } from '../../src/core/store.ts';
import type {
  RunEvent,
  TaskDefinition,
  TaskExecutionContext,
  TaskResult,
  WorkerAdapter,
} from '../../src/shared/types.ts';

function taskDef(key: string, extra: Partial<TaskDefinition> = {}): TaskDefinition {
  return {
    key,
    command: { command: 'node', args: ['-e', '0'], cwd: '.', env: {} },
    ...extra,
  };
}

function pipelineOf(
  tasks: TaskDefinition[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { name: 'test-pipeline', tasks, ...extra };
}

function makeAdapter(
  fn: (ctx: TaskExecutionContext) => Promise<TaskResult> | TaskResult,
  name = 'fake',
): WorkerAdapter {
  return {
    name,
    execute: async (ctx: TaskExecutionContext) => fn(ctx),
  };
}

function okResult(extra: Partial<TaskResult> = {}): TaskResult {
  return { exitCode: 0, stdout: '', stderr: '', ...extra };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('cancelled'));
      return;
    }
    let timer: NodeJS.Timeout | null = null;
    const onAbort = (): void => {
      if (timer) clearTimeout(timer);
      reject(new Error('cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  orch: Orchestrator,
  predicate: () => boolean,
  timeoutMs = 6000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await orch.tick();
    if (predicate()) return;
    await delay(5);
  }
  throw new Error('waitFor timed out');
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error('waitUntil timed out');
}

function makeEnv(
  t: TestContext,
  options: {
    adapter?: WorkerAdapter;
    config?: Partial<OrchestratorConfig>;
    onEvent?: (event: RunEvent) => void;
  } = {},
): { dir: string; dbPath: string; store: Store; orch: Orchestrator } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeo-core-sched-'));
  const dbPath = path.join(dir, 'aeo.db');
  const store = new Store(dbPath, options.onEvent ? { onEvent: options.onEvent } : {});
  const orch = new Orchestrator({
    store,
    adapter: options.adapter ?? makeAdapter(() => okResult()),
    config: {
      workspaceRoot: dir,
      pollMs: 5,
      leaseMs: 5000,
      heartbeatMs: 1000,
      ...options.config,
    },
  });
  t.after(async () => {
    await orch.stop();
    store.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failure
    }
  });
  return { dir, dbPath, store, orch };
}

async function waitForProcessGone(pid: number, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return true;
    }
    await delay(20);
  }
  return false;
}

test('scheduler: diamond DAG executes in dependency order with per-run concurrency', async (t) => {
  const order: string[] = [];
  let active = 0;
  let maxActive = 0;
  const fake = makeAdapter(async (ctx) => {
    const key = ctx.task.key;
    order.push(`start:${key}`);
    active += 1;
    maxActive = Math.max(maxActive, active);
    await sleep(25, ctx.signal);
    active -= 1;
    order.push(`end:${key}`);
    return okResult();
  });
  const { store, orch } = makeEnv(t, { adapter: fake });

  const { run } = await orch.createRun({
    pipeline: pipelineOf(
      [
        taskDef('a'),
        taskDef('b', { dependsOn: ['a'] }),
        taskDef('c', { dependsOn: ['a'] }),
        taskDef('d', { dependsOn: ['b', 'c'] }),
      ],
      { name: 'diamond', concurrency: 2 },
    ),
    actor: 'tester',
  });

  await waitFor(orch, () => store.getRun(run.id)?.status === 'succeeded');

  const idx = (name: string): number => order.indexOf(name);
  assert.ok(idx('start:a') >= 0);
  assert.ok(idx('end:a') < idx('start:b'));
  assert.ok(idx('end:a') < idx('start:c'));
  assert.ok(idx('end:b') < idx('start:d'));
  assert.ok(idx('end:c') < idx('start:d'));
  assert.equal(maxActive, 2, 'diamond middle layer should run b and c in parallel');
  assert.ok(maxActive <= 2, 'per-run concurrency must never be exceeded');

  const finalRun = store.getRun(run.id);
  assert.ok(finalRun);
  assert.equal(finalRun.status, 'succeeded');
  assert.ok(finalRun.finishedAt);
  assert.equal(finalRun.taskCounts?.succeeded, 4);
  assert.equal(finalRun.taskCounts?.total, 4);
  assert.equal(finalRun.error, null);

  const attempts = store.listAttempts(run.id);
  assert.equal(attempts.length, 4);
  assert.ok(attempts.every((a) => a.status === 'succeeded'));

  const events = store.listEvents(run.id);
  const types = events.map((e) => e.type);
  assert.equal(types[0], 'run.created');
  assert.equal(types.filter((x) => x === 'task.started').length, 4);
  assert.equal(types.filter((x) => x === 'task.succeeded').length, 4);
  const completed = events.find((e) => e.type === 'run.completed');
  assert.equal(completed?.payload.status, 'succeeded');

  const auditAsc = store.listAuditAscending();
  assert.deepEqual(
    auditAsc.map((a) => a.action),
    ['run.created', 'run.completed'],
  );
  assert.equal(auditAsc[0]?.actor, 'tester');
  assert.equal(auditAsc[0]?.detail.name, 'diamond');
  assert.equal(auditAsc[1]?.detail.status, 'succeeded');
  assert.equal(store.verifyAudit().valid, true);
});

test('scheduler: global maxConcurrency is respected across multiple runs', async (t) => {
  let globalActive = 0;
  let maxGlobal = 0;
  const fake = makeAdapter(async (ctx) => {
    globalActive += 1;
    maxGlobal = Math.max(maxGlobal, globalActive);
    await sleep(25, ctx.signal);
    globalActive -= 1;
    return okResult();
  });
  const { store, orch } = makeEnv(t, { adapter: fake, config: { maxConcurrency: 2 } });

  const pipeline = pipelineOf([taskDef('a'), taskDef('b')], { concurrency: 2 });
  const { run: r1 } = await orch.createRun({ pipeline });
  const { run: r2 } = await orch.createRun({ pipeline });
  await waitFor(
    orch,
    () =>
      store.getRun(r1.id)?.status === 'succeeded' && store.getRun(r2.id)?.status === 'succeeded',
  );
  assert.ok(maxGlobal <= 2, `global concurrency exceeded: ${maxGlobal}`);
  assert.equal(maxGlobal, 2);
});

test('scheduler: retry with exponential backoff then success', async (t) => {
  const calls = new Map<string, number>();
  const fake = makeAdapter(async (ctx) => {
    const key = ctx.task.key;
    const n = (calls.get(key) ?? 0) + 1;
    calls.set(key, n);
    if (n === 1) {
      return { exitCode: 1, stdout: '', stderr: 'boom' };
    }
    return okResult({ stdout: 'ok on retry' });
  });
  const { store, orch } = makeEnv(t, { adapter: fake });

  const { run } = await orch.createRun({
    pipeline: pipelineOf([taskDef('flaky', { maxAttempts: 2, backoffMs: 50 })]),
  });
  await waitFor(orch, () => store.getRun(run.id)?.status === 'succeeded');

  const attempts = store.listAttempts(run.id);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0]?.status, 'failed');
  assert.equal(attempts[0]?.exitCode, 1);
  assert.equal(attempts[0]?.stderr, 'boom');
  assert.match(attempts[0]?.error ?? '', /exited with code 1/);
  assert.equal(attempts[1]?.status, 'succeeded');
  assert.equal(attempts[1]?.exitCode, 0);
  assert.equal(attempts[1]?.stdout, 'ok on retry');

  const events = store.listEvents(run.id);
  const retrying = events.find((e) => e.type === 'task.retrying');
  assert.ok(retrying);
  assert.equal(retrying.payload.attempt, 1);
  assert.equal(retrying.payload.taskKey, 'flaky');
  const nextRunAt = Date.parse(String(retrying.payload.nextRunAt));
  const finishedAt = Date.parse(String(attempts[0]?.finishedAt));
  assert.ok(Number.isFinite(nextRunAt) && Number.isFinite(finishedAt));
  assert.ok(nextRunAt - finishedAt >= 40, 'retry should be delayed by backoffMs');
  assert.ok(nextRunAt - finishedAt < 1000);
  assert.ok(events.some((e) => e.type === 'task.succeeded'));

  const task = store.getTask(store.getTasks(run.id)[0]?.id ?? '');
  assert.equal(task?.attempt, 2);
  assert.equal(task?.status, 'succeeded');
  assert.equal(store.getRun(run.id)?.error, null);
  assert.equal(store.verifyAudit().valid, true);
});

test('scheduler: task failure cascades cancellation to dependents and sibling running tasks', async (t) => {
  const calls: string[] = [];
  const fake = makeAdapter(async (ctx) => {
    const key = ctx.task.key;
    calls.push(key);
    if (key === 'a') return { exitCode: 1, stdout: '', stderr: 'kaboom' };
    await sleep(500, ctx.signal);
    return okResult();
  });
  const { store, orch } = makeEnv(t, { adapter: fake });

  const { run } = await orch.createRun({
    pipeline: pipelineOf(
      [
        taskDef('a'),
        taskDef('b', { dependsOn: ['a'] }),
        taskDef('c', { dependsOn: ['b'] }),
        taskDef('d'),
      ],
      { concurrency: 3 },
    ),
  });
  await waitFor(orch, () => store.getRun(run.id)?.status === 'failed');

  const finalRun = store.getRun(run.id);
  assert.ok(finalRun);
  assert.equal(finalRun.status, 'failed');
  assert.match(finalRun.error ?? '', /a.*failed/i);
  assert.ok(finalRun.finishedAt);

  const tasks = store.getTasks(run.id);
  const byKey = new Map(tasks.map((x) => [x.key, x]));
  assert.equal(byKey.get('a')?.status, 'failed');
  assert.match(byKey.get('a')?.error ?? '', /exited with code 1/i);
  assert.equal(byKey.get('b')?.status, 'cancelled');
  assert.equal(byKey.get('c')?.status, 'cancelled');
  assert.equal(byKey.get('d')?.status, 'cancelled');
  assert.ok(!calls.includes('b'));
  assert.ok(!calls.includes('c'));

  const attempts = store.listAttempts(run.id);
  const aAttempt = attempts.find((x) => x.taskKey === 'a');
  const dAttempt = attempts.find((x) => x.taskKey === 'd');
  assert.equal(aAttempt?.status, 'failed');
  assert.equal(aAttempt?.exitCode, 1);
  assert.equal(dAttempt?.status, 'cancelled');
  assert.ok(attempts.every((x) => x.status !== 'running'));

  const events = store.listEvents(run.id);
  assert.ok(events.some((e) => e.type === 'task.failed' && e.payload.taskKey === 'a'));
  assert.ok(events.some((e) => e.type === 'task.cancelled' && e.payload.taskKey === 'b'));
  assert.ok(events.some((e) => e.type === 'task.cancelled' && e.payload.taskKey === 'd'));
  const completed = events.find((e) => e.type === 'run.completed');
  assert.equal(completed?.payload.status, 'failed');
  const auditAsc = store.listAuditAscending();
  assert.ok(
    auditAsc.some(
      (a) => a.action === 'run.completed' && (a.detail as Record<string, unknown>).status === 'failed',
    ),
  );
  assert.equal(store.verifyAudit().valid, true);
});

test('scheduler: approval gating creates exactly one approval, approve dispatches once', async (t) => {
  let executions = 0;
  const fake = makeAdapter(async (ctx) => {
    executions += 1;
    await sleep(10, ctx.signal);
    return okResult({ stdout: 'approved run' });
  });
  const { store, orch } = makeEnv(t, { adapter: fake });

  const { run } = await orch.createRun({
    pipeline: pipelineOf([taskDef('deploy', { approvalRequired: true })]),
  });

  await orch.tick();
  const tasks = store.getTasks(run.id);
  assert.equal(tasks[0]?.status, 'waiting_approval');
  assert.equal(store.getRun(run.id)?.status, 'waiting_approval');
  assert.equal(executions, 0);

  const approvals = store.listApprovals({ runId: run.id, status: 'pending' });
  assert.equal(approvals.length, 1);
  const approval = approvals[0];
  assert.ok(approval);
  assert.match(approval.reason, /requires approval before execution/i);
  assert.equal(approval.taskKey, 'deploy');

  // Repeated ticks must never create duplicate approvals or events.
  await orch.tick();
  await orch.tick();
  await orch.tick();
  assert.equal(store.listApprovals({ runId: run.id }).length, 1);
  const requested = store.listEvents(run.id).filter((e) => e.type === 'approval.requested');
  assert.equal(requested.length, 1);
  const waitingEvents = store.listEvents(run.id).filter((e) => e.type === 'task.waiting_approval');
  assert.equal(waitingEvents.length, 1);
  const statusEvents = store.listEvents(run.id).filter((e) => e.type === 'run.status');
  assert.ok(statusEvents.some((e) => e.payload.status === 'waiting_approval'));
  assert.equal(executions, 0);

  await assert.rejects(() => orch.approve('missing-approval', 'op'), NotFoundError);
  await assert.rejects(() => orch.reject('missing-approval', 'op'), NotFoundError);

  const approved = await orch.approve(approval.id, 'operator:alice', 'looks good');
  assert.equal(approved.approval.status, 'approved');
  assert.equal(approved.approval.decidedBy, 'operator:alice');
  assert.equal(approved.approval.note, 'looks good');
  assert.ok(approved.approval.decidedAt);
  assert.equal(approved.run.status, 'running');
  const queuedTask = store.getTask(tasks[0]?.id ?? '');
  assert.equal(queuedTask?.status, 'pending');
  assert.ok(queuedTask?.approvedAt);

  // Second decision must conflict.
  await assert.rejects(
    () => orch.approve(approval.id, 'operator:alice'),
    (err: unknown) => err instanceof ConflictError && err.status === 409 && err.code === 'CONFLICT',
  );
  await assert.rejects(
    () => orch.reject(approval.id, 'operator:alice'),
    (err: unknown) => err instanceof ConflictError,
  );

  await waitFor(orch, () => store.getRun(run.id)?.status === 'succeeded');
  assert.equal(executions, 1);
  const attempts = store.listAttempts(run.id);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0]?.status, 'succeeded');

  const events = store.listEvents(run.id);
  assert.ok(events.some((e) => e.type === 'approval.decided' && e.payload.status === 'approved'));
  assert.ok(events.some((e) => e.type === 'task.queued'));
  assert.ok(events.some((e) => e.type === 'run.completed' && e.payload.status === 'succeeded'));
  const auditAsc = store.listAuditAscending();
  assert.ok(
    auditAsc.some(
      (a) =>
        a.action === 'approval.approved' &&
        a.actor === 'operator:alice' &&
        a.entityId === approval.id,
    ),
  );
  assert.equal(store.verifyAudit().valid, true);
});

test('scheduler: reject fails task/run, cancels dependents and other pending approvals', async (t) => {
  let executions = 0;
  const fake = makeAdapter(async () => {
    executions += 1;
    return okResult();
  });
  const { store, orch } = makeEnv(t, { adapter: fake });

  const { run } = await orch.createRun({
    pipeline: pipelineOf([
      taskDef('deploy', { approvalRequired: true }),
      taskDef('verify', { approvalRequired: true }),
      taskDef('after', { dependsOn: ['deploy'] }),
    ]),
  });
  await orch.tick();
  const pending = store.listApprovals({ runId: run.id, status: 'pending' });
  assert.equal(pending.length, 2);
  const deployApproval = pending.find((a) => a.taskKey === 'deploy');
  const verifyApproval = pending.find((a) => a.taskKey === 'verify');
  assert.ok(deployApproval && verifyApproval);
  assert.equal(store.getRun(run.id)?.status, 'waiting_approval');

  const rejected = await orch.reject(deployApproval.id, 'operator:bob', 'not today');
  assert.equal(rejected.approval.status, 'rejected');
  assert.equal(rejected.approval.decidedBy, 'operator:bob');
  assert.equal(rejected.approval.note, 'not today');
  assert.equal(rejected.run.status, 'failed');
  assert.ok(rejected.run.finishedAt);

  const tasks = store.getTasks(run.id);
  const byKey = new Map(tasks.map((x) => [x.key, x]));
  assert.equal(byKey.get('deploy')?.status, 'failed');
  assert.equal(byKey.get('deploy')?.error, 'Approval rejected');
  assert.equal(byKey.get('verify')?.status, 'cancelled');
  assert.equal(byKey.get('after')?.status, 'cancelled');

  const verifyNow = store.getApproval(verifyApproval.id);
  assert.equal(verifyNow?.status, 'cancelled');
  assert.equal(verifyNow?.decidedBy, 'operator:bob');
  await assert.rejects(
    () => orch.approve(verifyApproval.id, 'operator:bob'),
    (err: unknown) => err instanceof ConflictError,
  );
  await assert.rejects(
    () => orch.reject(deployApproval.id, 'operator:bob'),
    (err: unknown) => err instanceof ConflictError,
  );
  assert.equal(executions, 0);
  assert.equal(store.listAttempts(run.id).length, 0);

  const events = store.listEvents(run.id);
  assert.ok(
    events.some(
      (e) =>
        e.type === 'approval.decided' &&
        e.payload.status === 'rejected' &&
        e.payload.approvalId === deployApproval.id,
    ),
  );
  assert.ok(events.some((e) => e.type === 'task.failed' && e.payload.taskKey === 'deploy'));
  assert.ok(events.some((e) => e.type === 'task.cancelled' && e.payload.taskKey === 'after'));
  assert.ok(
    events.some(
      (e) =>
        e.type === 'approval.decided' &&
        e.payload.status === 'cancelled' &&
        e.payload.approvalId === verifyApproval.id,
    ),
  );
  assert.ok(events.some((e) => e.type === 'run.completed' && e.payload.status === 'failed'));

  const auditAsc = store.listAuditAscending();
  assert.ok(auditAsc.some((a) => a.action === 'approval.rejected' && a.entityId === deployApproval.id));
  assert.equal(store.verifyAudit().valid, true);
});

test('scheduler: cancelRun aborts running work and ignores late adapter results', async (t) => {
  let releaseLate: (() => void) | null = null;
  const fake = makeAdapter(async () => {
    // Intentionally ignore the abort signal and resolve successfully later.
    await new Promise<void>((resolve) => {
      releaseLate = resolve;
      setTimeout(resolve, 80);
    });
    return okResult({ stdout: 'late success must be ignored' });
  });
  const { store, orch } = makeEnv(t, { adapter: fake });

  const { run } = await orch.createRun({
    pipeline: pipelineOf([taskDef('long')]),
  });
  await orch.tick();
  const taskId = store.getTasks(run.id)[0]?.id ?? '';
  assert.equal(store.getTask(taskId)?.status, 'running');
  assert.equal(store.getRun(run.id)?.status, 'running');

  await assert.rejects(() => orch.cancelRun('no-such-run', 'op'), NotFoundError);

  const cancelled = await orch.cancelRun(run.id, 'operator:carol');
  assert.equal(cancelled.status, 'cancelled');
  assert.ok(cancelled.finishedAt);

  await assert.rejects(
    () => orch.cancelRun(run.id, 'operator:carol'),
    (err: unknown) => err instanceof ConflictError,
  );
  await waitFor(orch, () => store.getTask(taskId)?.status === 'cancelled');
  if (releaseLate) (releaseLate as () => void)();
  await delay(30);
  await orch.tick();

  assert.equal(store.getRun(run.id)?.status, 'cancelled');
  assert.equal(store.getTask(taskId)?.status, 'cancelled');
  const attempt = store.listAttempts(run.id)[0];
  assert.equal(attempt?.status, 'cancelled');
  assert.equal(attempt?.exitCode, null);
  assert.notEqual(attempt?.stdout, 'late success must be ignored');

  const events = store.listEvents(run.id);
  assert.ok(events.some((e) => e.type === 'run.cancelled'));
  assert.ok(events.some((e) => e.type === 'task.cancelled'));
  assert.ok(!events.some((e) => e.type === 'task.succeeded'));
  assert.ok(!events.some((e) => e.type === 'run.completed'));
  assert.ok(store.listAuditAscending().some((a) => a.action === 'run.cancelled' && a.actor === 'operator:carol'));
  assert.equal(store.verifyAudit().valid, true);

  // Pending approvals are cancelled with the run and cannot be approved afterwards.
  const { run: approvalRun } = await orch.createRun({
    pipeline: pipelineOf([taskDef('gate', { approvalRequired: true })]),
  });
  await orch.tick();
  const approval = store.listApprovals({ runId: approvalRun.id, status: 'pending' })[0];
  assert.ok(approval);
  await orch.cancelRun(approvalRun.id, 'operator:carol');
  assert.equal(store.getApproval(approval.id)?.status, 'cancelled');
  assert.equal(store.getApproval(approval.id)?.decidedBy, 'operator:carol');
  assert.equal(store.getTasks(approvalRun.id)[0]?.status, 'cancelled');
  await assert.rejects(
    () => orch.approve(approval.id, 'operator:carol'),
    (err: unknown) => err instanceof ConflictError,
  );
  const approveCancelled = store.listEvents(approvalRun.id);
  assert.ok(
    approveCancelled.some(
      (e) => e.type === 'approval.decided' && e.payload.status === 'cancelled',
    ),
  );
});

test('scheduler: budget maxTaskAttempts fails run before dispatching beyond the limit', async (t) => {
  const fake = makeAdapter(async () => okResult({ stdout: 'done' }));
  const { store, orch } = makeEnv(t, { adapter: fake });

  const { run } = await orch.createRun({
    pipeline: pipelineOf(
      [taskDef('first'), taskDef('second', { dependsOn: ['first'] })],
      { concurrency: 1, budget: { maxTaskAttempts: 1 } },
    ),
  });
  await waitFor(orch, () => store.getRun(run.id)?.status === 'failed');

  const finalRun = store.getRun(run.id);
  assert.ok(finalRun);
  assert.match(finalRun.error ?? '', /maxTaskAttempts/);
  const tasks = store.getTasks(run.id);
  assert.equal(tasks[0]?.key, 'first');
  assert.equal(tasks[0]?.status, 'succeeded');
  assert.equal(tasks[1]?.key, 'second');
  assert.equal(tasks[1]?.status, 'cancelled');
  assert.equal(store.listAttempts(run.id).length, 1);
  const events = store.listEvents(run.id);
  assert.ok(events.some((e) => e.type === 'run.completed' && e.payload.status === 'failed'));
  assert.equal(store.verifyAudit().valid, true);
});

test('scheduler: budget maxDurationMs fails run, aborts and cancels running tasks', async (t) => {
  const fake = makeAdapter(async (ctx) => {
    await sleep(2000, ctx.signal);
    return okResult();
  });
  const { store, orch } = makeEnv(t, { adapter: fake });

  const started = Date.now();
  const { run } = await orch.createRun({
    pipeline: pipelineOf([taskDef('slow', { timeoutMs: 10000 })], {
      budget: { maxDurationMs: 60 },
    }),
  });
  await waitFor(orch, () => store.getRun(run.id)?.status === 'failed');
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1500, `duration budget should fail quickly, took ${elapsed}ms`);

  const finalRun = store.getRun(run.id);
  assert.ok(finalRun);
  assert.match(finalRun.error ?? '', /maxDurationMs/);
  const task = store.getTasks(run.id)[0];
  assert.equal(task?.status, 'cancelled');
  const attempt = store.listAttempts(run.id)[0];
  assert.equal(attempt?.status, 'cancelled');
  const events = store.listEvents(run.id);
  assert.ok(events.some((e) => e.type === 'task.cancelled'));
  assert.ok(events.some((e) => e.type === 'run.completed' && e.payload.status === 'failed'));
  assert.equal(store.verifyAudit().valid, true);
});

test('scheduler: budget maxCostUsd sums attempt cost and fails run once reached', async (t) => {
  const fake = makeAdapter(async () => okResult({ costUsd: 0.6, tokens: 5 }));
  const { store, orch } = makeEnv(t, { adapter: fake });

  const { run } = await orch.createRun({
    pipeline: pipelineOf(
      [taskDef('one'), taskDef('two', { dependsOn: ['one'] })],
      { concurrency: 1, budget: { maxCostUsd: 1.0 } },
    ),
  });
  await waitFor(orch, () => store.getRun(run.id)?.status === 'failed');

  const finalRun = store.getRun(run.id);
  assert.ok(finalRun);
  assert.match(finalRun.error ?? '', /maxCostUsd/);
  const attempts = store.listAttempts(run.id);
  assert.equal(attempts.length, 2);
  assert.ok(attempts.every((a) => a.status === 'succeeded' && a.costUsd === 0.6));
  assert.equal(store.getTasks(run.id)[1]?.status, 'succeeded');
  const events = store.listEvents(run.id);
  assert.ok(events.some((e) => e.type === 'run.completed' && e.payload.status === 'failed'));
  assert.equal(store.verifyAudit().valid, true);
});

test('scheduler: lease recovery across two instances marks lease_expired, requeues and completes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeo-core-lease-'));
  const dbPath = path.join(dir, 'aeo.db');
  const storeA = new Store(dbPath);
  const storeB = new Store(dbPath);
  let aborted = false;
  const adapterA = makeAdapter(
    (ctx) =>
      new Promise<TaskResult>((_resolve, reject) => {
        const onAbort = (): void => {
          aborted = true;
          reject(new Error('cancelled'));
        };
        if (ctx.signal.aborted) onAbort();
        else ctx.signal.addEventListener('abort', onAbort, { once: true });
      }),
  );
  const adapterB = makeAdapter(async (ctx) => {
    await sleep(5, ctx.signal);
    return okResult({ stdout: 'from B' });
  });
  const orchA = new Orchestrator({
    store: storeA,
    adapter: adapterA,
    config: {
      workspaceRoot: dir,
      leaseMs: 60,
      heartbeatMs: 100_000,
      pollMs: 5,
      instanceId: 'worker-A',
    },
  });
  const orchB = new Orchestrator({
    store: storeB,
    adapter: adapterB,
    config: {
      workspaceRoot: dir,
      leaseMs: 1000,
      heartbeatMs: 300,
      pollMs: 5,
      instanceId: 'worker-B',
    },
  });
  t.after(async () => {
    await orchA.stop();
    await orchB.stop();
    storeA.close();
    storeB.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  const { run } = await orchA.createRun({
    pipeline: pipelineOf([taskDef('a', { maxAttempts: 2, backoffMs: 20 })]),
  });
  await orchA.tick();
  const task = storeA.getTasks(run.id)[0];
  assert.ok(task);
  assert.equal(task.status, 'running');
  assert.equal(task.workerId, 'worker-A');
  assert.ok(task.leaseExpiresAt);

  await delay(100);
  // A's heartbeat is far in the future, so the lease expired but task is still running.
  assert.equal(storeA.getTask(task.id)?.status, 'running');

  await waitFor(orchB, () => storeB.getRun(run.id)?.status === 'succeeded');

  const attempts = storeB.listAttempts(run.id);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0]?.status, 'lease_expired');
  assert.equal(attempts[0]?.workerId, 'worker-A');
  assert.match(attempts[0]?.error ?? '', /lease expired/i);
  assert.equal(attempts[1]?.status, 'succeeded');
  assert.equal(attempts[1]?.workerId, 'worker-B');
  assert.equal(attempts[1]?.stdout, 'from B');

  const events = storeA.listEvents(run.id);
  assert.ok(
    events.some((e) => e.type === 'task.retrying' && e.payload.reason === 'lease_expired'),
  );
  assert.ok(events.some((e) => e.type === 'run.completed' && e.payload.status === 'succeeded'));

  // Stopping the stale instance must not overwrite the recovered attempt/run.
  await orchA.stop();
  assert.equal(aborted, true);
  const after = storeA.listAttempts(run.id);
  assert.equal(after[0]?.status, 'lease_expired');
  assert.equal(storeA.getRun(run.id)?.status, 'succeeded');
  assert.equal(storeA.verifyAudit().valid, true);
});

test('scheduler: expired lease without remaining attempts fails task and run', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeo-core-lease-fail-'));
  const dbPath = path.join(dir, 'aeo.db');
  const storeA = new Store(dbPath);
  const storeB = new Store(dbPath);
  const adapterA = makeAdapter(
    (ctx) =>
      new Promise<TaskResult>((_resolve, reject) => {
        const onAbort = (): void => reject(new Error('cancelled'));
        if (ctx.signal.aborted) onAbort();
        else ctx.signal.addEventListener('abort', onAbort, { once: true });
      }),
  );
  const orchA = new Orchestrator({
    store: storeA,
    adapter: adapterA,
    config: {
      workspaceRoot: dir,
      leaseMs: 50,
      heartbeatMs: 100_000,
      pollMs: 5,
      instanceId: 'worker-A',
    },
  });
  const orchB = new Orchestrator({
    store: storeB,
    adapter: makeAdapter(() => okResult()),
    config: {
      workspaceRoot: dir,
      leaseMs: 1000,
      heartbeatMs: 300,
      pollMs: 5,
      instanceId: 'worker-B',
    },
  });
  t.after(async () => {
    await orchA.stop();
    await orchB.stop();
    storeA.close();
    storeB.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  const { run } = await orchA.createRun({
    pipeline: pipelineOf([taskDef('only', { maxAttempts: 1 })]),
  });
  await orchA.tick();
  assert.equal(storeA.getTasks(run.id)[0]?.status, 'running');
  await delay(90);
  await orchB.tick();

  const finalRun = storeB.getRun(run.id);
  assert.equal(finalRun?.status, 'failed');
  assert.match(finalRun?.error ?? '', /lease expired/i);
  const task = storeB.getTasks(run.id)[0];
  assert.equal(task?.status, 'failed');
  assert.match(task?.error ?? '', /lease expired/i);
  const attempts = storeB.listAttempts(run.id);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0]?.status, 'lease_expired');
  const events = storeB.listEvents(run.id);
  assert.ok(events.some((e) => e.type === 'task.failed'));
  assert.ok(events.some((e) => e.type === 'run.completed' && e.payload.status === 'failed'));
  assert.equal(storeB.verifyAudit().valid, true);
});

test('scheduler: heartbeat keeps a running lease alive so another instance does not steal it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeo-core-heartbeat-'));
  const dbPath = path.join(dir, 'aeo.db');
  const storeA = new Store(dbPath);
  const storeB = new Store(dbPath);
  const orchA = new Orchestrator({
    store: storeA,
    adapter: makeAdapter(async (ctx) => {
      await sleep(600, ctx.signal);
      return okResult({ stdout: 'A finished' });
    }),
    config: {
      workspaceRoot: dir,
      leaseMs: 80,
      heartbeatMs: 25,
      pollMs: 5,
      instanceId: 'worker-A',
    },
  });
  const orchB = new Orchestrator({
    store: storeB,
    adapter: makeAdapter(() => okResult({ stdout: 'B should not run' })),
    config: {
      workspaceRoot: dir,
      leaseMs: 80,
      heartbeatMs: 25,
      pollMs: 5,
      instanceId: 'worker-B',
    },
  });
  t.after(async () => {
    await orchA.stop();
    await orchB.stop();
    storeA.close();
    storeB.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  const { run } = await orchA.createRun({
    pipeline: pipelineOf([taskDef('long', { maxAttempts: 2, backoffMs: 10 })]),
  });
  await orchA.tick();
  const taskId = storeA.getTasks(run.id)[0]?.id ?? '';
  assert.equal(storeA.getTask(taskId)?.status, 'running');

  for (let i = 0; i < 8; i += 1) {
    await delay(20);
    await orchB.tick();
    const current = storeB.getTask(taskId);
    assert.equal(current?.status, 'running', `B stole the task at iteration ${i}`);
    assert.equal(current?.workerId, 'worker-A');
  }

  await waitFor(orchA, () => storeA.getRun(run.id)?.status === 'succeeded');
  const attempts = storeA.listAttempts(run.id);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0]?.status, 'succeeded');
  assert.equal(attempts[0]?.workerId, 'worker-A');
  assert.equal(storeA.listEvents(run.id).some((e) => e.type === 'task.retrying'), false);
});

test('scheduler: retry backoff is capped at five minutes', async (t) => {
  const fake = makeAdapter(async () => ({ exitCode: 1, stdout: '', stderr: 'fail once' }));
  const { store, orch } = makeEnv(t, { adapter: fake });
  const { run } = await orch.createRun({
    pipeline: pipelineOf([taskDef('capped', { maxAttempts: 3, backoffMs: 600_000 })]),
  });
  await waitFor(orch, () => store.listEvents(run.id).some((e) => e.type === 'task.retrying'));
  const retrying = store.listEvents(run.id).find((e) => e.type === 'task.retrying');
  assert.ok(retrying);
  const nextRunAt = Date.parse(String(retrying.payload.nextRunAt));
  const finishedAt = Date.parse(String(store.listAttempts(run.id)[0]?.finishedAt));
  const delayMs = nextRunAt - finishedAt;
  assert.ok(delayMs >= 299_000 && delayMs <= 301_000, `expected 5min cap, got ${delayMs}ms`);
  assert.equal(store.getTasks(run.id)[0]?.status, 'pending');
});

test('scheduler: per-attempt timeout marks attempt timed_out even if adapter ignores abort', async (t) => {
  const fake = makeAdapter(
    () =>
      new Promise<TaskResult>((resolve) => {
        // Intentionally ignore context.signal and resolve late.
        setTimeout(() => resolve(okResult({ stdout: 'late' })), 120);
      }),
  );
  const { store, orch } = makeEnv(t, { adapter: fake });
  const { run } = await orch.createRun({
    pipeline: pipelineOf([taskDef('hang', { maxAttempts: 1, timeoutMs: 25 })]),
  });
  await waitFor(orch, () => store.getRun(run.id)?.status === 'failed');
  const task = store.getTasks(run.id)[0];
  assert.equal(task?.status, 'failed');
  const attempt = store.listAttempts(run.id)[0];
  assert.equal(attempt?.status, 'timed_out');
  assert.match(attempt?.error ?? '', /timed out/i);
  assert.match(store.getRun(run.id)?.error ?? '', /timed out/i);
  // Let the abandoned adapter timer settle before test teardown.
  await delay(150);
  await orch.tick();
  assert.equal(store.listAttempts(run.id)[0]?.status, 'timed_out');
  assert.equal(store.getTasks(run.id)[0]?.status, 'failed');
  assert.notEqual(store.listAttempts(run.id)[0]?.stdout, 'late');
});

test('scheduler: maxTaskAttempts exhausted on attempt completion fails immediately during long backoff', async (t) => {
  const fake = makeAdapter(async () => ({ exitCode: 1, stdout: '', stderr: 'boom' }));
  const { store, orch } = makeEnv(t, { adapter: fake });
  const started = Date.now();
  const { run } = await orch.createRun({
    pipeline: pipelineOf([taskDef('flaky', { maxAttempts: 3, backoffMs: 60_000 })], {
      budget: { maxTaskAttempts: 1 },
    }),
  });
  await waitFor(orch, () => store.getRun(run.id)?.status === 'failed', 2000);
  assert.ok(Date.now() - started < 1500, 'budget failure must not wait for retry backoff');

  const finalRun = store.getRun(run.id);
  assert.equal(finalRun?.status, 'failed');
  assert.match(finalRun?.error ?? '', /maxTaskAttempts/);
  const task = store.getTasks(run.id)[0];
  assert.equal(task?.status, 'failed');
  assert.equal(task?.nextRunAt, null);
  assert.equal(store.listAttempts(run.id).length, 1);
  const events = store.listEvents(run.id);
  assert.equal(events.some((e) => e.type === 'task.retrying'), false);
  assert.ok(events.some((e) => e.type === 'run.completed' && e.payload.status === 'failed'));
  assert.equal(store.verifyAudit().valid, true);
});

test('scheduler: maxTaskAttempts allows runs that succeed exactly at the limit', async (t) => {
  const fake = makeAdapter(async () => okResult({ stdout: 'ok' }));
  const { store, orch } = makeEnv(t, { adapter: fake });

  const { run: single } = await orch.createRun({
    pipeline: pipelineOf([taskDef('only')], { budget: { maxTaskAttempts: 1 } }),
  });
  await waitFor(orch, () => store.getRun(single.id)?.status === 'succeeded');
  assert.equal(store.getRun(single.id)?.status, 'succeeded');
  assert.equal(store.getRun(single.id)?.error, null);

  const { run: two } = await orch.createRun({
    pipeline: pipelineOf([taskDef('one'), taskDef('two', { dependsOn: ['one'] })], {
      concurrency: 1,
      budget: { maxTaskAttempts: 2 },
    }),
  });
  await waitFor(orch, () => store.getRun(two.id)?.status === 'succeeded');
  assert.equal(store.getRun(two.id)?.status, 'succeeded');
  assert.equal(store.getTasks(two.id).filter((x) => x.status === 'succeeded').length, 2);
  assert.equal(store.listAttempts(two.id).length, 2);
  assert.equal(store.verifyAudit().valid, true);
});

test('scheduler: lease recovery enforces maxTaskAttempts instead of requeueing', async (t) => {
  const fake = makeAdapter(
    (ctx) =>
      new Promise<TaskResult>((_resolve, reject) => {
        const onAbort = (): void => reject(new Error('cancelled'));
        if (ctx.signal.aborted) onAbort();
        else ctx.signal.addEventListener('abort', onAbort, { once: true });
      }),
  );
  const { store, orch } = makeEnv(t, {
    adapter: fake,
    config: { leaseMs: 50, heartbeatMs: 100_000, instanceId: 'lease-budget-worker' },
  });
  const { run } = await orch.createRun({
    pipeline: pipelineOf([taskDef('stale', { maxAttempts: 3, backoffMs: 60_000 })], {
      budget: { maxTaskAttempts: 1 },
    }),
  });
  await orch.tick();
  assert.equal(store.getTasks(run.id)[0]?.status, 'running');
  await delay(90);
  await orch.tick();

  const finalRun = store.getRun(run.id);
  assert.equal(finalRun?.status, 'failed');
  assert.match(finalRun?.error ?? '', /maxTaskAttempts/);
  const task = store.getTasks(run.id)[0];
  assert.equal(task?.status, 'failed');
  assert.equal(task?.nextRunAt, null);
  const attempts = store.listAttempts(run.id);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0]?.status, 'lease_expired');
  const events = store.listEvents(run.id);
  assert.equal(events.some((e) => e.type === 'task.retrying'), false);
  assert.ok(events.some((e) => e.type === 'run.completed' && e.payload.status === 'failed'));
  assert.equal(store.verifyAudit().valid, true);
});

test('scheduler: stop() requeue then fresh orchestrator on same DB completes with monotonic attempt numbers', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeo-core-stop-restart-'));
  const dbPath = path.join(dir, 'aeo.db');
  const store1 = new Store(dbPath);
  const errors: unknown[][] = [];
  const hanging = makeAdapter(
    (ctx) =>
      new Promise<TaskResult>((_resolve, reject) => {
        const onAbort = (): void => reject(new Error('cancelled'));
        if (ctx.signal.aborted) onAbort();
        else ctx.signal.addEventListener('abort', onAbort, { once: true });
      }),
  );
  const orch1 = new Orchestrator({
    store: store1,
    adapter: hanging,
    config: {
      workspaceRoot: dir,
      leaseMs: 5000,
      heartbeatMs: 1000,
      pollMs: 5,
      instanceId: 'stop-A',
    },
    logger: {
      info: () => {},
      warn: (...args: unknown[]) => errors.push(args),
      error: (...args: unknown[]) => errors.push(args),
      debug: () => {},
    },
  });
  const store2 = new Store(dbPath);
  const orch2 = new Orchestrator({
    store: store2,
    adapter: makeAdapter(async () => okResult({ stdout: 'resumed after stop' })),
    config: {
      workspaceRoot: dir,
      leaseMs: 5000,
      heartbeatMs: 1000,
      pollMs: 5,
      instanceId: 'stop-B',
    },
    logger: {
      info: () => {},
      warn: (...args: unknown[]) => errors.push(args),
      error: (...args: unknown[]) => errors.push(args),
      debug: () => {},
    },
  });
  t.after(async () => {
    await orch1.stop();
    await orch2.stop();
    store1.close();
    store2.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  orch1.start();
  const { run } = await orch1.createRun({
    pipeline: pipelineOf([taskDef('resume', { timeoutMs: 10_000 })]),
  });
  const taskId = store1.getTasks(run.id)[0]?.id ?? '';
  await waitUntil(() => store1.getTask(taskId)?.status === 'running');
  await orch1.stop();

  const afterStop = store1.getTask(taskId);
  assert.equal(afterStop?.status, 'pending');
  assert.equal(afterStop?.attempt, 0);
  let attempts = store1.listAttempts(run.id);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0]?.status, 'cancelled');
  assert.equal(attempts[0]?.attemptNo, 1);

  // Fresh orchestrator on the same DB file picks up the requeued task.
  await waitFor(orch2, () => store2.getRun(run.id)?.status === 'succeeded');
  const finalRun = store2.getRun(run.id);
  assert.equal(finalRun?.status, 'succeeded');
  const finalTask = store2.getTask(taskId);
  assert.equal(finalTask?.status, 'succeeded');
  assert.equal(finalTask?.attempt, 1);
  attempts = store2.listAttempts(run.id);
  assert.equal(attempts.length, 2);
  assert.deepEqual(
    attempts.map((a) => a.attemptNo),
    [1, 2],
  );
  assert.deepEqual(
    attempts.map((a) => a.status),
    ['cancelled', 'succeeded'],
  );
  assert.equal(attempts[1]?.stdout, 'resumed after stop');
  assert.deepEqual(new Set(attempts.map((a) => `${a.taskId}:${a.attemptNo}`)).size, 2);
  const startedEvents = store2
    .listEvents(run.id)
    .filter((e) => e.type === 'task.started')
    .map((e) => e.payload.attempt);
  assert.deepEqual(startedEvents, [1, 2]);
  assert.equal(errors.length, 0, `unexpected logger errors: ${JSON.stringify(errors)}`);
  assert.equal(store2.verifyAudit().valid, true);
});

test('scheduler: cancelRun bulk-cancels more than 500 pending approvals for the run', async (t) => {
  const { store, orch } = makeEnv(t);
  const count = 520;
  const tasks = Array.from({ length: count }, (_value, index) =>
    taskDef(`t${index}`, { approvalRequired: true }),
  );
  const { run } = await orch.createRun({ pipeline: pipelineOf(tasks) });
  const createdTasks = store.getTasks(run.id);
  assert.equal(createdTasks.length, count);

  store.transaction(() => {
    for (let i = 0; i < count; i += 1) {
      const task = createdTasks[i];
      assert.ok(task);
      store.updateTask(task.id, { status: 'waiting_approval' });
      store.insertApproval({
        id: `ap-${i}`,
        runId: run.id,
        taskId: task.id,
        taskKey: task.key,
        reason: `Task "${task.key}" requires approval before execution`,
        status: 'pending',
        requestedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
        decidedAt: null,
        decidedBy: null,
        note: null,
      });
    }
    store.updateRun(run.id, { status: 'waiting_approval' });
  });

  assert.equal(store.listApprovals({ runId: run.id, status: 'pending' }).length, 100);
  assert.equal(store.listApprovals({ runId: run.id, status: 'pending', limit: 1000 }).length, count);
  assert.equal(store.listApprovalsForRun(run.id).length, count);

  const cancelled = await orch.cancelRun(run.id, 'operator:bulk');
  assert.equal(cancelled.status, 'cancelled');
  const approvals = store.listApprovalsForRun(run.id);
  assert.equal(approvals.length, count);
  assert.ok(approvals.every((a) => a.status === 'cancelled'));
  assert.ok(
    approvals.every((a) => a.decidedBy === 'operator:bulk' && typeof a.decidedAt === 'string'),
  );
  assert.equal(store.listApprovals({ runId: run.id, status: 'pending', limit: 1000 }).length, 0);
  assert.ok(store.getTasks(run.id).every((task) => task.status === 'cancelled'));

  const events = store.listEvents(run.id, 0, 2000);
  assert.equal(
    events.filter(
      (e) => e.type === 'approval.decided' && e.payload.status === 'cancelled',
    ).length,
    count,
  );
  const audit = store.listAuditAscending().find((a) => a.action === 'run.cancelled');
  assert.equal((audit?.detail as Record<string, unknown>).cancelledApprovals, count);
  assert.equal((audit?.detail as Record<string, unknown>).cancelledTasks, count);
  assert.equal(store.verifyAudit().valid, true);
});

test('scheduler: createRun is idempotent on idempotencyKey without duplicate events/audit', async (t) => {
  const { store, orch } = makeEnv(t);
  const pipeline = pipelineOf([taskDef('a'), taskDef('b', { dependsOn: ['a'] })]);

  const first = await orch.createRun({
    pipeline,
    idempotencyKey: 'idem-1',
    actor: 'operator:dave',
  });
  assert.equal(first.created, true);
  const replay = await orch.createRun({
    pipeline,
    idempotencyKey: 'idem-1',
    actor: 'operator:dave',
  });
  assert.equal(replay.created, false);
  assert.equal(replay.run.id, first.run.id);
  assert.deepEqual(
    replay.run.taskCounts,
    first.run.taskCounts,
  );

  await orch.tick();
  const runs = store.listRuns();
  assert.equal(runs.length, 1);
  assert.equal(store.listEvents(first.run.id).filter((e) => e.type === 'run.created').length, 1);
  assert.equal(
    store.listAuditAscending().filter((a) => a.action === 'run.created').length,
    1,
  );

  // Concurrent createRun calls with a fresh key still produce one run.
  const [c1, c2] = await Promise.all([
    orch.createRun({ pipeline, idempotencyKey: 'idem-2' }),
    orch.createRun({ pipeline, idempotencyKey: 'idem-2' }),
  ]);
  assert.equal(c1.run.id, c2.run.id);
  assert.equal([c1.created, c2.created].filter(Boolean).length, 1);
  assert.equal(store.listAuditAscending().filter((a) => a.action === 'run.created').length, 2);

  // Invalid pipeline rejects with ValidationError and creates nothing.
  await assert.rejects(
    () => orch.createRun({ pipeline: { name: 'bad', tasks: [] } }),
    (err: unknown) => err instanceof ValidationError && err.code === 'VALIDATION_ERROR',
  );
  assert.equal(store.listRuns().length, 2);
});

test('scheduler: stop() aborts running shell tasks, requeues them and leaves no dangling loop', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeo-core-stop-'));
  const dbPath = path.join(dir, 'aeo.db');
  const store = new Store(dbPath);
  const orch = new Orchestrator({
    store,
    adapter: new ShellAdapter({ allowedBinaries: ['node'] }),
    config: {
      workspaceRoot: dir,
      leaseMs: 2000,
      heartbeatMs: 500,
      pollMs: 10,
      instanceId: 'stop-worker',
    },
  });
  t.after(async () => {
    await orch.stop();
    store.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  const pidFile = path.join(dir, 'child.pid');
  const script = `import('node:fs').then((m) => m.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))); setInterval(() => {}, 1000);`;
  orch.start();
  const { run } = await orch.createRun({
    pipeline: pipelineOf([
      taskDef('long', {
        command: { command: 'node', args: ['-e', script], cwd: '.', env: {} },
        timeoutMs: 10_000,
      }),
    ]),
  });

  await waitUntil(() => {
    const task = store.getTasks(run.id)[0];
    return task?.status === 'running' && fs.existsSync(pidFile);
  });
  const taskId = store.getTasks(run.id)[0]?.id ?? '';
  const pid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
  assert.ok(pid > 0);

  const stopStarted = Date.now();
  await orch.stop();
  const stopElapsed = Date.now() - stopStarted;
  assert.ok(stopElapsed < 4000, `stop took too long: ${stopElapsed}ms`);

  const task = store.getTask(taskId);
  assert.ok(task);
  assert.equal(task.status, 'pending');
  assert.equal(task.attempt, 0);
  assert.equal(task.workerId, null);
  assert.equal(task.leaseExpiresAt, null);
  const attempt = store.listAttempts(run.id)[0];
  assert.equal(attempt?.status, 'cancelled');
  assert.match(attempt?.error ?? '', /stopped/i);
  assert.equal(store.getRun(run.id)?.status, 'running');
  assert.equal(await waitForProcessGone(pid), true, `child process ${pid} still alive after stop`);

  // Background loop must be stopped: no new events appear afterwards.
  const before = store.listEvents(run.id).length;
  await delay(100);
  assert.equal(store.listEvents(run.id).length, before);
  assert.equal(store.getTask(taskId)?.status, 'pending');
  assert.equal(store.verifyAudit().valid, true);
});

test('scheduler: ShellAdapter integration handles success, failure and allowlist rejection', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeo-core-shell-'));
  const store = new Store(path.join(dir, 'aeo.db'));
  const orch = new Orchestrator({
    store,
    config: {
      workspaceRoot: dir,
      leaseMs: 2000,
      heartbeatMs: 500,
      pollMs: 10,
      instanceId: 'shell-worker',
    },
  });
  t.after(async () => {
    await orch.stop();
    store.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  orch.start();

  const okRun = await orch.createRun({
    pipeline: pipelineOf([
      taskDef('hello', {
        command: { command: 'node', args: ['-e', "console.log('hello shell')"], cwd: '.', env: {} },
      }),
    ]),
  });
  await waitFor(orch, () => store.getRun(okRun.run.id)?.status === 'succeeded');
  const okAttempt = store.listAttempts(okRun.run.id)[0];
  assert.equal(okAttempt?.status, 'succeeded');
  assert.equal(okAttempt?.exitCode, 0);
  assert.match(okAttempt?.stdout ?? '', /hello shell/);

  const failRun = await orch.createRun({
    pipeline: pipelineOf([
      taskDef('fail', {
        maxAttempts: 1,
        command: {
          command: 'node',
          args: ['-e', "console.error('bad'); process.exit(2)"],
          cwd: '.',
          env: {},
        },
      }),
    ]),
  });
  await waitFor(orch, () => store.getRun(failRun.run.id)?.status === 'failed');
  const failedAttempt = store.listAttempts(failRun.run.id)[0];
  assert.equal(failedAttempt?.status, 'failed');
  assert.equal(failedAttempt?.exitCode, 2);
  assert.match(failedAttempt?.stderr ?? '', /bad/);
  assert.match(store.getRun(failRun.run.id)?.error ?? '', /failed/i);

  const blockedRun = await orch.createRun({
    pipeline: pipelineOf([
      taskDef('blocked', {
        command: { command: 'bash', args: ['-c', 'echo should-not-run'], cwd: '.', env: {} },
      }),
    ]),
  });
  await waitFor(orch, () => store.getRun(blockedRun.run.id)?.status === 'failed');
  const blockedAttempt = store.listAttempts(blockedRun.run.id)[0];
  assert.equal(blockedAttempt?.status, 'failed');
  assert.match(blockedAttempt?.error ?? '', /not allowed/i);
  assert.equal(blockedAttempt?.stdout ?? '', '');
  assert.equal(store.verifyAudit().valid, true);
});
