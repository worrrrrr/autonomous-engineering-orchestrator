import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../../src/core/store.ts';
import type { Approval, Attempt, Run, RunEvent, Task } from '../../src/shared/types.ts';

function makeRun(id: string, overrides: Partial<Run> = {}): Run {
  const now = new Date().toISOString();
  return {
    id,
    name: `run-${id}`,
    description: null,
    status: 'running',
    concurrency: 2,
    budget: {},
    metadata: {},
    error: null,
    idempotencyKey: null,
    createdAt: now,
    startedAt: now,
    finishedAt: null,
    ...overrides,
  };
}

function makeTask(runId: string, id: string, key: string, overrides: Partial<Task> = {}): Task {
  const now = new Date().toISOString();
  return {
    id,
    runId,
    key,
    name: key,
    description: null,
    command: { command: 'node', args: ['-e', '0'], cwd: '.', env: {} },
    dependsOn: [],
    status: 'pending',
    attempt: 0,
    maxAttempts: 1,
    backoffMs: 250,
    timeoutMs: 60000,
    approvalRequired: false,
    idempotencyKey: null,
    nextRunAt: null,
    workerId: null,
    leaseExpiresAt: null,
    exitCode: null,
    error: null,
    startedAt: null,
    finishedAt: null,
    approvedAt: null,
    metadata: {},
    createdAt: now,
    ...overrides,
  };
}

function makeAttempt(runId: string, taskId: string, taskKey: string, id: string, attemptNo: number, startedAt: string): Attempt {
  return {
    id,
    runId,
    taskId,
    taskKey,
    attemptNo,
    status: 'succeeded',
    workerId: 'w1',
    exitCode: 0,
    stdout: 'out',
    stderr: '',
    error: null,
    costUsd: 0.25,
    tokens: 10,
    startedAt,
    finishedAt: startedAt,
    durationMs: 5,
  };
}

function tempDb(prefix = 'aeo-core-store-'): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, dbPath: path.join(dir, 'nested', 'aeo.db') };
}

test('Store creates parent directories, persists domain fields and supports :memory:', () => {
  const { dir, dbPath } = tempDb();
  const memory = new Store(':memory:');
  assert.equal(memory.getRun('nope'), undefined);
  memory.close();

  const store = new Store(dbPath);
  try {
    assert.ok(fs.existsSync(path.dirname(dbPath)));
    const run = makeRun('r1', {
      description: 'desc',
      budget: { maxDurationMs: 1000, maxTaskAttempts: 3, maxCostUsd: 2.5 },
      metadata: { team: 'core' },
      idempotencyKey: 'idem-1',
    });
    const task = makeTask('r1', 't1', 'build', {
      command: { command: 'node', args: ['-e', 'console.log(1)'], cwd: 'sub', env: { FOO: 'bar' } },
      dependsOn: [],
      metadata: { m: true },
      approvalRequired: true,
      timeoutMs: 1234,
      backoffMs: 42,
      maxAttempts: 4,
      idempotencyKey: 'task-idem',
    });
    const created = store.createRunWithTasks(run, [task], {
      name: 'run-r1',
      concurrency: 2,
      budget: run.budget,
      tasks: [{ key: 'build', command: task.command }],
    });
    assert.equal(created.created, true);
    assert.equal(created.run.id, 'r1');
    assert.equal(created.tasks.length, 1);

    const loaded = store.getRun('r1');
    assert.ok(loaded);
    assert.equal(loaded.description, 'desc');
    assert.deepEqual(loaded.budget, run.budget);
    assert.deepEqual(loaded.metadata, { team: 'core' });
    assert.equal(loaded.idempotencyKey, 'idem-1');
    assert.deepEqual(loaded.taskCounts, {
      pending: 1,
      running: 0,
      waiting_approval: 0,
      succeeded: 0,
      failed: 0,
      cancelled: 0,
      total: 1,
    });

    const loadedTask = store.getTask('t1');
    assert.ok(loadedTask);
    assert.deepEqual(loadedTask.command, task.command);
    assert.equal(loadedTask.approvalRequired, true);
    assert.equal(loadedTask.timeoutMs, 1234);
    assert.equal(loadedTask.backoffMs, 42);
    assert.equal(loadedTask.maxAttempts, 4);
    assert.equal(loadedTask.idempotencyKey, 'task-idem');
    assert.deepEqual(loadedTask.metadata, { m: true });
    assert.equal(store.getTasks('r1')[0]?.id, 't1');

    // Attempt fields round-trip.
    const attempt = makeAttempt('r1', 't1', 'build', 'a1', 1, '2026-01-01T00:00:00.000Z');
    store.insertAttempt(attempt);
    const loadedAttempt = store.getAttempt('a1');
    assert.deepEqual(loadedAttempt, attempt);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createRunWithTasks is atomic and idempotent on idempotencyKey', () => {
  const { dir, dbPath } = tempDb();
  const store = new Store(dbPath);
  try {
    const run = makeRun('r1', { idempotencyKey: 'key-1' });
    const tasks = [makeTask('r1', 't1', 'a'), makeTask('r1', 't2', 'b')];
    const first = store.createRunWithTasks(run, tasks);
    assert.equal(first.created, true);

    // Replay with a different run id but same idempotency key returns existing.
    const replay = store.createRunWithTasks(
      makeRun('r2', { idempotencyKey: 'key-1' }),
      [makeTask('r2', 't3', 'other')],
    );
    assert.equal(replay.created, false);
    assert.equal(replay.run.id, 'r1');
    assert.equal(replay.run.taskCounts?.total, 2);
    assert.deepEqual(
      replay.tasks.map((t) => t.id),
      ['t1', 't2'],
    );
    assert.equal(store.getRun('r2'), undefined);

    // Duplicate task keys roll the whole transaction back.
    assert.throws(() => {
      store.createRunWithTasks(makeRun('r3'), [
        makeTask('r3', 'x1', 'dup'),
        makeTask('r3', 'x2', 'dup'),
      ]);
    });
    assert.equal(store.getRun('r3'), undefined);
    assert.equal(store.getTasks('r3').length, 0);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('listRuns filters by status, newest first, with limit/offset clamps', () => {
  const { dir, dbPath } = tempDb();
  const store = new Store(dbPath);
  try {
    store.createRunWithTasks(makeRun('r1', { status: 'succeeded', createdAt: '2026-01-01T00:00:00.000Z' }), []);
    store.createRunWithTasks(makeRun('r2', { status: 'running', createdAt: '2026-01-02T00:00:00.000Z' }), []);
    store.createRunWithTasks(makeRun('r3', { status: 'failed', createdAt: '2026-01-03T00:00:00.000Z' }), []);
    store.createRunWithTasks(makeRun('r4', { status: 'running', createdAt: '2026-01-04T00:00:00.000Z' }), []);

    assert.deepEqual(
      store.listRuns().map((r) => r.id),
      ['r4', 'r3', 'r2', 'r1'],
    );
    assert.deepEqual(
      store.listRuns({ status: 'running' }).map((r) => r.id),
      ['r4', 'r2'],
    );
    assert.deepEqual(
      store.listRuns({ limit: 2, offset: 1 }).map((r) => r.id),
      ['r3', 'r2'],
    );
    assert.equal(store.listRuns({ limit: 0 }).length, 1);
    assert.equal(store.listRuns({ offset: -5, limit: 2 }).length, 2);
    assert.ok(store.listRuns()[0]?.taskCounts);
    assert.equal(store.listRuns({ status: 'succeeded' })[0]?.taskCounts?.total, 0);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getTasks keeps insertion order and listAttempts is chronological', () => {
  const { dir, dbPath } = tempDb();
  const store = new Store(dbPath);
  try {
    store.createRunWithTasks(makeRun('r1'), [
      makeTask('r1', 't3', 'z'),
      makeTask('r1', 't1', 'a'),
      makeTask('r1', 't2', 'm'),
    ]);
    assert.deepEqual(
      store.getTasks('r1').map((t) => t.key),
      ['z', 'a', 'm'],
    );
    store.insertAttempt(makeAttempt('r1', 't1', 'a', 'a2', 2, '2026-01-01T00:00:02.000Z'));
    store.insertAttempt(makeAttempt('r1', 't1', 'a', 'a1', 1, '2026-01-01T00:00:01.000Z'));
    store.insertAttempt(makeAttempt('r1', 't2', 'm', 'a3', 1, '2026-01-01T00:00:00.000Z'));

    assert.deepEqual(
      store.listAttempts('r1').map((a) => a.id),
      ['a3', 'a1', 'a2'],
    );
    assert.deepEqual(
      store.listAttempts('r1', 't1').map((a) => a.id),
      ['a1', 'a2'],
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('approvals round-trip, unique per task, filter and sort newest first', () => {
  const { dir, dbPath } = tempDb();
  const store = new Store(dbPath);
  try {
    store.createRunWithTasks(makeRun('r1'), [makeTask('r1', 't1', 'a'), makeTask('r1', 't2', 'b')]);
    const approval = (id: string, taskId: string, taskKey: string, requestedAt: string): Approval => ({
      id,
      runId: 'r1',
      taskId,
      taskKey,
      reason: `Task "${taskKey}" requires approval before execution`,
      status: 'pending',
      requestedAt,
      decidedAt: null,
      decidedBy: null,
      note: null,
    });
    store.insertApproval(approval('ap1', 't1', 'a', '2026-01-01T00:00:01.000Z'));
    store.insertApproval(approval('ap2', 't2', 'b', '2026-01-01T00:00:02.000Z'));
    assert.throws(() => store.insertApproval(approval('ap3', 't1', 'a', '2026-01-01T00:00:03.000Z')));

    assert.deepEqual(
      store.listApprovals().map((a) => a.id),
      ['ap2', 'ap1'],
    );
    assert.equal(store.listApprovals({ status: 'pending' }).length, 2);
    assert.equal(store.findApprovalByTaskId('t2')?.id, 'ap2');
    store.updateApproval('ap1', { status: 'approved', decidedAt: '2026-01-01T00:00:05.000Z', decidedBy: 'op', note: 'ok' });
    assert.equal(store.getApproval('ap1')?.status, 'approved');
    assert.equal(store.getApproval('ap1')?.note, 'ok');
    assert.deepEqual(
      store.listApprovals({ status: 'approved' }).map((a) => a.id),
      ['ap1'],
    );
    assert.equal(store.listApprovals({ runId: 'r1' }).length, 2);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('listApprovals caps at 1000 (default 100); run helpers list and bulk-cancel all pending', () => {
  const { dir, dbPath } = tempDb();
  const store = new Store(dbPath);
  try {
    const count = 520;
    const tasks: Task[] = [];
    for (let i = 0; i < count; i += 1) {
      tasks.push(makeTask('r1', `t${i}`, `task-${i}`));
    }
    const run = makeRun('r1');
    store.createRunWithTasks(run, tasks);
    store.transaction(() => {
      for (let i = 0; i < count; i += 1) {
        store.insertApproval({
          id: `ap${i}`,
          runId: 'r1',
          taskId: `t${i}`,
          taskKey: `task-${i}`,
          reason: `Task "task-${i}" requires approval before execution`,
          status: 'pending',
          requestedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
          decidedAt: null,
          decidedBy: null,
          note: null,
        });
      }
    });
    store.createRunWithTasks(makeRun('r2'), [makeTask('r2', 't-other', 'other')]);
    store.insertApproval({
      id: 'ap-other',
      runId: 'r2',
      taskId: 't-other',
      taskKey: 'other',
      reason: 'Task "other" requires approval before execution',
      status: 'pending',
      requestedAt: '2026-01-02T00:00:00.000Z',
      decidedAt: null,
      decidedBy: null,
      note: null,
    });

    assert.equal(store.listApprovals({ runId: 'r1' }).length, 100);
    assert.equal(store.listApprovals({ runId: 'r1', limit: 1000 }).length, 520);
    assert.equal(store.listApprovals({ runId: 'r1', limit: 5000 }).length, 520);
    assert.equal(store.listApprovals({ runId: 'r1', limit: 1000 })[0]?.id, 'ap519');

    const allForRun = store.listApprovalsForRun('r1');
    assert.equal(allForRun.length, 520);
    assert.equal(allForRun[0]?.id, 'ap519');
    assert.equal(allForRun[519]?.id, 'ap0');
    assert.ok(allForRun.every((a) => a.status === 'pending'));

    const cancelled = store.cancelPendingApprovalsForRun('r1', {
      at: '2026-02-01T00:00:00.000Z',
      by: 'operator:bulk',
      note: 'Run cancelled',
    });
    assert.equal(cancelled, 520);
    const afterCancel = store.listApprovalsForRun('r1');
    assert.equal(afterCancel.length, 520);
    assert.ok(
      afterCancel.every(
        (a) =>
          a.status === 'cancelled' &&
          a.decidedAt === '2026-02-01T00:00:00.000Z' &&
          a.decidedBy === 'operator:bulk' &&
          a.note === 'Run cancelled',
      ),
    );
    assert.equal(store.listApprovals({ runId: 'r1', status: 'pending', limit: 1000 }).length, 0);
    assert.equal(store.cancelPendingApprovalsForRun('r1'), 0);

    // Other run untouched; default opts work.
    assert.equal(store.listApprovals({ runId: 'r2', status: 'pending' }).length, 1);
    assert.equal(store.cancelPendingApprovalsForRun('r2'), 1);
    const other = store.getApproval('ap-other');
    assert.equal(other?.status, 'cancelled');
    assert.equal(other?.decidedBy, 'system');
    assert.ok(other?.decidedAt);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('listAudit supports beforeId cursor pagination and countAudit keeps total', () => {
  const store = new Store(':memory:');
  try {
    store.createRunWithTasks(makeRun('r1'), []);
    for (let i = 0; i < 12; i += 1) {
      store.appendAudit({
        actor: 'a',
        action: 'test.event',
        entityType: 'run',
        entityId: 'r1',
        detail: { i },
      });
    }
    assert.equal(store.countAudit(), 12);
    const page1 = store.listAudit({ limit: 5 });
    assert.deepEqual(
      page1.map((a) => a.id),
      [12, 11, 10, 9, 8],
    );
    const lastId = page1[page1.length - 1]?.id;
    assert.equal(typeof lastId, 'number');
    const page2 = store.listAudit({ limit: 5, beforeId: lastId });
    assert.deepEqual(
      page2.map((a) => a.id),
      [7, 6, 5, 4, 3],
    );
    const page3 = store.listAudit({ limit: 5, beforeId: 3 });
    assert.deepEqual(
      page3.map((a) => a.id),
      [2, 1],
    );
    assert.deepEqual(
      store.listAudit({ limit: 5, beforeId: 8, offset: 2 }).map((a) => a.id),
      [5, 4, 3, 2, 1],
    );
    assert.equal(store.listAudit({ beforeId: 1 }).length, 0);
    // New events appended after page1 do not shift cursor pages.
    store.appendAudit({ actor: 'a', action: 'test.event', entityType: 'run', entityId: 'r1' });
    assert.equal(store.countAudit(), 13);
    assert.deepEqual(
      store.listAudit({ limit: 5, beforeId: lastId }).map((a) => a.id),
      [7, 6, 5, 4, 3],
    );
    assert.equal(store.verifyAudit().valid, true);
  } finally {
    store.close();
  }
});

test('events: append, list afterSeq/limit, redaction, subscribe and onEvent isolation', () => {
  const { dir, dbPath } = tempDb();
  const received: RunEvent[] = [];
  const store = new Store(dbPath, {
    onEvent: () => {
      throw new Error('onEvent boom');
    },
  });
  try {
    store.createRunWithTasks(makeRun('r1'), [makeTask('r1', 't1', 'a')]);
    const unsub = store.subscribe((event) => {
      received.push(event);
    });
    store.subscribe(() => {
      throw new Error('subscriber boom');
    });

    const e1 = store.appendEvent('r1', 'run.created', { password: 'hunter2', token: 'Bearer abc123' });
    const e2 = store.appendEvent('r1', 'task.started', { taskKey: 'a', note: 'ok' });
    const e3 = store.appendEvent('r1', 'task.succeeded', { taskKey: 'a' });

    assert.equal(e1.seq, 1);
    assert.equal(e2.seq, 2);
    assert.equal(e3.seq, 3);
    assert.equal(received.length, 3);
    assert.equal(e1.payload.password, '[REDACTED]');
    assert.ok(!JSON.stringify(e1.payload).includes('abc123'));

    const all = store.listEvents('r1');
    assert.deepEqual(
      all.map((e) => e.seq),
      [1, 2, 3],
    );
    assert.deepEqual(
      store.listEvents('r1', 1).map((e) => e.seq),
      [2, 3],
    );
    assert.deepEqual(
      store.listEvents('r1', 0, 2).map((e) => e.seq),
      [1, 2],
    );
    // Events persist redacted payload.
    assert.equal(all[0]?.payload.password, '[REDACTED]');

    unsub();
    store.appendEvent('r1', 'run.completed', { status: 'succeeded' });
    assert.equal(received.length, 3);
    assert.equal(store.listEvents('r1').length, 4);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('audit chain is valid, redacted, ordered newest first and survives reopen', () => {
  const { dir, dbPath } = tempDb();
  let store = new Store(dbPath);
  const events = [];
  try {
    store.createRunWithTasks(makeRun('r1'), []);
    events.push(
      store.appendAudit({
        actor: 'key:1 (alice)',
        action: 'run.created',
        entityType: 'run',
        entityId: 'r1',
        detail: { name: 'test', password: 'hunter2' },
      }),
    );
    events.push(
      store.appendAudit({
        actor: 'operator',
        action: 'approval.approved',
        entityType: 'approval',
        entityId: 'ap1',
        detail: { token: 'Bearer secret-token' },
      }),
    );
    events.push(store.appendAudit({ actor: 'system', action: 'run.completed', entityType: 'run', entityId: 'r1' }));
  } finally {
    store.close();
  }
  store = new Store(dbPath);
  try {
    const audit = store.listAudit();
    assert.equal(audit.length, 3);
    assert.deepEqual(
      audit.map((a) => a.id),
      [3, 2, 1],
    );
    assert.equal(audit[2]?.prevHash, '0'.repeat(64));
    assert.equal(audit[2]?.hash, events[0]?.hash);
    assert.equal(audit[2]?.detail.password, '[REDACTED]');
    assert.ok(!JSON.stringify(audit[1]?.detail).includes('secret-token'));
    assert.deepEqual(store.verifyAudit(), { valid: true, count: 3 });
    assert.equal(store.countAudit(), 2 + 1);
    assert.equal(store.listAudit({ limit: 1 })[0]?.id, 3);
    assert.equal(store.listAudit({ limit: 1, offset: 1 })[0]?.id, 2);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyAudit detects tampering directly in SQLite and reports failing event id', () => {
  const { dir, dbPath } = tempDb();
  const store = new Store(dbPath);
  try {
    store.createRunWithTasks(makeRun('r1'), []);
    store.appendAudit({ actor: 'a', action: 'one', entityType: 'run', entityId: 'r1' });
    const second = store.appendAudit({ actor: 'a', action: 'two', entityType: 'run', entityId: 'r1' });
    store.appendAudit({ actor: 'a', action: 'three', entityType: 'run', entityId: 'r1' });
    assert.equal(store.verifyAudit().valid, true);

    const raw = new DatabaseSync(dbPath);
    try {
      raw.prepare('UPDATE audit SET detail_json = ? WHERE id = ?').run('{"evil":true}', second.id);
    } finally {
      raw.close();
    }
    const verification = store.verifyAudit();
    assert.equal(verification.valid, false);
    assert.equal(verification.brokenAt, second.id);
    assert.match(verification.reason ?? '', /hash mismatch/i);
    assert.equal(verification.count, 3);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('two Store instances on the same DB file keep a valid serialized audit chain', () => {
  const { dir, dbPath } = tempDb();
  const s1 = new Store(dbPath);
  const s2 = new Store(dbPath);
  try {
    s1.createRunWithTasks(makeRun('r1'), []);
    s1.appendAudit({ actor: 'a', action: 'one', entityType: 'run', entityId: 'r1' });
    s2.appendAudit({ actor: 'b', action: 'two', entityType: 'run', entityId: 'r1' });
    s1.appendAudit({ actor: 'a', action: 'three', entityType: 'run', entityId: 'r1' });
    s2.appendAudit({ actor: 'b', action: 'four', entityType: 'run', entityId: 'r1' });
    const verification = s1.verifyAudit();
    assert.equal(verification.valid, true);
    assert.equal(verification.count, 4);
    assert.equal(s2.verifyAudit().valid, true);
  } finally {
    s1.close();
    s2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getStats returns zero-filled statuses and counts', () => {
  const { dir, dbPath } = tempDb();
  const store = new Store(dbPath);
  try {
    let stats = store.getStats();
    assert.equal(stats.runsByStatus.running, 0);
    assert.equal(stats.runsByStatus.succeeded, 0);
    assert.equal(stats.tasksByStatus.pending, 0);
    assert.equal(stats.tasksByStatus.cancelled, 0);
    assert.equal(stats.attemptsTotal, 0);

    store.createRunWithTasks(makeRun('r1', { status: 'succeeded' }), [
      makeTask('r1', 't1', 'a', { status: 'succeeded' }),
      makeTask('r1', 't2', 'b', { status: 'running' }),
    ]);
    store.createRunWithTasks(makeRun('r2', { status: 'running' }), [
      makeTask('r2', 't3', 'c', { status: 'waiting_approval' }),
    ]);
    store.insertAttempt(makeAttempt('r1', 't1', 'a', 'a1', 1, '2026-01-01T00:00:00.000Z'));

    stats = store.getStats();
    assert.equal(stats.runsByStatus.succeeded, 1);
    assert.equal(stats.runsByStatus.running, 1);
    assert.equal(stats.tasksByStatus.succeeded, 1);
    assert.equal(stats.tasksByStatus.running, 1);
    assert.equal(stats.tasksByStatus.waiting_approval, 1);
    assert.equal(stats.attemptsTotal, 1);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
