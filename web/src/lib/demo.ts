import type { ApiClient, AuditQuery, ListApprovalsFilter, ListRunsFilter, StreamHandlers } from './client';
import { demoLogs, type DemoOutcome } from './demo-logs';
import { ApiError } from './errors';
import { computeAuditHash, GENESIS_HASH } from './hash';
import {
  computeTaskCounts,
  isTerminalRunStatus,
  isTerminalTaskStatus,
  type Approval,
  type ApprovalStatus,
  type Attempt,
  type AttemptStatus,
  type AuditEvent,
  type AuditVerification,
  type Budget,
  type Me,
  type PipelineDefinition,
  type Run,
  type RunDetail,
  type RunEvent,
  type RunStatus,
  type Task,
  type TaskStatus,
} from './types';
import { validatePipelineOrThrow } from './validate';

interface SeedAttemptSpec {
  status: AttemptStatus;
  startedMsAgo: number;
  finishedMsAgo?: number;
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  error?: string;
}

interface SeedTaskSpec {
  key: string;
  name?: string;
  description?: string;
  deps?: string[];
  status: TaskStatus;
  approvalRequired?: boolean;
  maxAttempts?: number;
  backoffMs?: number;
  timeoutMs?: number;
  attempts?: SeedAttemptSpec[];
  error?: string | null;
  exitCode?: number | null;
  approvedMsAgo?: number;
  args?: string[];
}

interface SeedApprovalSpec {
  id: string;
  taskKey: string;
  status: ApprovalStatus;
  requestedMsAgo: number;
  decidedMsAgo?: number;
  decidedBy?: string | null;
  note?: string | null;
  reason?: string;
}

interface SeedRunSpec {
  id: string;
  name: string;
  description?: string;
  status: RunStatus;
  concurrency?: number;
  budget?: Budget;
  metadata?: Record<string, unknown>;
  createdMsAgo: number;
  startedMsAgo?: number;
  finishedMsAgo?: number;
  error?: string | null;
  tasks: SeedTaskSpec[];
  approvals?: SeedApprovalSpec[];
  cancelledBy?: string;
  runningCompletions?: Array<{ taskKey: string; inMs: number }>;
}

interface RawAudit {
  ts: string;
  actor: string;
  action: string;
  entityType: string;
  entityId: string;
  detail: Record<string, unknown>;
}

interface RawEvent {
  ts: string;
  type: string;
  payload: Record<string, unknown>;
}

interface RawEventWithSeq extends RawEvent {
  order: number;
}

function randomHex(length: number): string {
  const bytes = new Uint8Array(Math.ceil(length / 2));
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, length);
}

function clone<T>(value: T): T {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      /* fall through to JSON clone (e.g. if value is a Svelte proxy) */
    }
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

function outcomeForStatus(status: AttemptStatus): DemoOutcome {
  switch (status) {
    case 'succeeded':
      return 'success';
    case 'failed':
    case 'lease_expired':
      return 'fail';
    case 'timed_out':
      return 'timeout';
    case 'cancelled':
      return 'cancelled';
    case 'running':
      return 'running';
    default:
      return 'success';
  }
}

function defaultAttemptError(status: AttemptStatus): string | null {
  switch (status) {
    case 'failed':
      return 'Process exited with code 1';
    case 'timed_out':
      return 'Attempt timed out';
    case 'lease_expired':
      return 'Worker lease expired';
    case 'cancelled':
      return 'Attempt cancelled';
    default:
      return null;
  }
}

function defaultAttemptExitCode(status: AttemptStatus, provided?: number | null): number | null {
  if (provided !== undefined) return provided;
  switch (status) {
    case 'succeeded':
      return 0;
    case 'failed':
      return 1;
    case 'timed_out':
      return 124;
    default:
      return null;
  }
}

/**
 * In-browser mock AEO backend used for demo mode. It never performs network calls; it simulates
 * runs, tasks, attempts, approvals, events and a real SHA-256 hash-chained audit log.
 */
export class DemoClient implements ApiClient {
  readonly mode = 'demo' as const;

  private readonly user: Me = { id: 'demo-operator', name: 'Demo Operator', role: 'admin' };
  private runs = new Map<string, Run>();
  private tasks = new Map<string, Task[]>();
  private attempts = new Map<string, Attempt[]>();
  private approvals = new Map<string, Approval>();
  private auditEvents: AuditEvent[] = [];
  private events = new Map<string, RunEvent[]>();
  private listeners = new Map<string, Set<(event: RunEvent) => void>>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private seqByRun = new Map<string, number>();
  private nextAuditId = 1;
  private idempotency = new Map<string, string>();
  private disposed = false;

  constructor() {
    this.seed();
  }

  /** Clear all simulated timers and listeners (call on unmount). */
  cleanup(): void {
    this.disposed = true;
    for (const handle of this.timers) clearTimeout(handle);
    this.timers.clear();
    this.listeners.clear();
  }

  private now(): number {
    return Date.now();
  }

  private iso(ms: number): string {
    return new Date(ms).toISOString();
  }

  private isoNow(): string {
    return new Date(this.now()).toISOString();
  }

  private isoAgo(msAgo: number): string {
    return new Date(this.now() - msAgo).toISOString();
  }

  private schedule(fn: () => void, delayMs: number): void {
    if (this.disposed) return;
    const handle = setTimeout(() => {
      this.timers.delete(handle);
      if (!this.disposed) fn();
    }, Math.max(0, delayMs));
    this.timers.add(handle);
  }

  // ---------------------------------------------------------------- seeding

  private seed(): void {
    const auditQueue: RawAudit[] = [];

    this.seedRun(
      {
        id: 'run_7f3a9c21',
        name: 'engineering-pipeline',
        description:
          'Plan, implement, test, document, and review a change, with a human approval gate before the final review.',
        status: 'waiting_approval',
        concurrency: 2,
        budget: { maxDurationMs: 300000, maxTaskAttempts: 12 },
        metadata: { source: 'examples/engineering-pipeline.json' },
        createdMsAgo: 110_000,
        startedMsAgo: 110_000,
        tasks: [
          {
            key: 'plan',
            name: 'Planning',
            description: 'Break the goal into a concrete implementation plan.',
            status: 'succeeded',
            attempts: [{ status: 'succeeded', startedMsAgo: 109_500, finishedMsAgo: 107_800 }],
          },
          {
            key: 'implement',
            name: 'Implementation',
            description: 'Write the code changes described by the plan.',
            deps: ['plan'],
            status: 'succeeded',
            maxAttempts: 2,
            backoffMs: 500,
            attempts: [{ status: 'succeeded', startedMsAgo: 107_600, finishedMsAgo: 103_900 }],
          },
          {
            key: 'test',
            name: 'Tests',
            description: 'Run the test suite and report results.',
            deps: ['implement'],
            status: 'succeeded',
            maxAttempts: 2,
            backoffMs: 500,
            attempts: [{ status: 'succeeded', startedMsAgo: 103_700, finishedMsAgo: 99_800 }],
          },
          {
            key: 'docs',
            name: 'Documentation',
            description: 'Update README and docs for the change.',
            deps: ['implement'],
            status: 'succeeded',
            attempts: [{ status: 'succeeded', startedMsAgo: 103_600, finishedMsAgo: 100_900 }],
          },
          {
            key: 'review',
            name: 'Release review',
            description: 'Human approval gate before publishing the change.',
            deps: ['test', 'docs'],
            status: 'waiting_approval',
            approvalRequired: true,
          },
        ],
        approvals: [
          {
            id: 'apr_4c81e2',
            taskKey: 'review',
            status: 'pending',
            requestedMsAgo: 99_500,
          },
        ],
      },
      auditQueue,
    );

    this.seedRun(
      {
        id: 'run_c2b8e410',
        name: 'hotfix-telemetry',
        description: 'Patch the telemetry exporter and run verification.',
        status: 'running',
        concurrency: 2,
        metadata: { branch: 'hotfix/telemetry' },
        createdMsAgo: 24_000,
        startedMsAgo: 24_000,
        tasks: [
          {
            key: 'plan',
            name: 'Scope the hotfix',
            status: 'succeeded',
            attempts: [{ status: 'succeeded', startedMsAgo: 23_700, finishedMsAgo: 22_100 }],
          },
          {
            key: 'implement',
            name: 'Patch exporter',
            deps: ['plan'],
            status: 'succeeded',
            maxAttempts: 2,
            attempts: [{ status: 'succeeded', startedMsAgo: 21_900, finishedMsAgo: 18_200 }],
          },
          {
            key: 'test',
            name: 'Verify exporter tests',
            deps: ['implement'],
            status: 'running',
            maxAttempts: 2,
            attempts: [{ status: 'running', startedMsAgo: 17_900 }],
          },
          {
            key: 'docs',
            name: 'Update telemetry runbook',
            deps: ['implement'],
            status: 'running',
            attempts: [{ status: 'running', startedMsAgo: 17_800 }],
          },
        ],
        runningCompletions: [
          { taskKey: 'docs', inMs: 8_000 },
          { taskKey: 'test', inMs: 15_000 },
        ],
      },
      auditQueue,
    );

    this.seedRun(
      {
        id: 'run_9a41d7c3',
        name: 'nightly-regression',
        description: 'Full regression sweep across scheduler, storage, and API suites.',
        status: 'succeeded',
        concurrency: 2,
        budget: { maxDurationMs: 600000 },
        createdMsAgo: 2_280_000,
        startedMsAgo: 2_280_000,
        finishedMsAgo: 2_251_800,
        tasks: [
          {
            key: 'prepare',
            name: 'Prepare workspace',
            status: 'succeeded',
            attempts: [{ status: 'succeeded', startedMsAgo: 2_279_000, finishedMsAgo: 2_277_600 }],
          },
          {
            key: 'unit',
            name: 'Unit tests',
            deps: ['prepare'],
            status: 'succeeded',
            maxAttempts: 2,
            attempts: [{ status: 'succeeded', startedMsAgo: 2_277_400, finishedMsAgo: 2_262_400 }],
          },
          {
            key: 'integration',
            name: 'Integration tests',
            deps: ['prepare'],
            status: 'succeeded',
            maxAttempts: 2,
            attempts: [{ status: 'succeeded', startedMsAgo: 2_277_300, finishedMsAgo: 2_254_600 }],
          },
          {
            key: 'report',
            name: 'Aggregate report',
            deps: ['unit', 'integration'],
            status: 'succeeded',
            attempts: [{ status: 'succeeded', startedMsAgo: 2_254_400, finishedMsAgo: 2_251_900 }],
          },
        ],
      },
      auditQueue,
    );

    this.seedRun(
      {
        id: 'run_5e0b1f92',
        name: 'release-package',
        description: 'Build, test, and publish the v0.1.0 release bundle.',
        status: 'failed',
        concurrency: 2,
        error: 'Task "test" failed after 2 attempts (exit code 1)',
        createdMsAgo: 10_800_000,
        startedMsAgo: 10_800_000,
        finishedMsAgo: 10_750_000,
        tasks: [
          {
            key: 'build',
            name: 'Build release bundle',
            status: 'succeeded',
            attempts: [{ status: 'succeeded', startedMsAgo: 10_799_000, finishedMsAgo: 10_781_000 }],
          },
          {
            key: 'test',
            name: 'Run release tests',
            deps: ['build'],
            status: 'failed',
            maxAttempts: 2,
            backoffMs: 1000,
            error: 'Task "test" failed after 2 attempts (exit code 1)',
            attempts: [
              { status: 'failed', startedMsAgo: 10_780_000, finishedMsAgo: 10_767_000 },
              { status: 'failed', startedMsAgo: 10_766_000, finishedMsAgo: 10_750_000 },
            ],
          },
          {
            key: 'publish',
            name: 'Publish bundle',
            deps: ['test'],
            status: 'cancelled',
            error: 'Upstream task failed',
          },
        ],
      },
      auditQueue,
    );

    this.seedRun(
      {
        id: 'run_d3c7a805',
        name: 'large-refactor',
        description: 'Split the monolithic store into modules.',
        status: 'cancelled',
        concurrency: 2,
        createdMsAgo: 90_000_000,
        startedMsAgo: 90_000_000,
        finishedMsAgo: 89_966_000,
        cancelledBy: 'demo:operator',
        tasks: [
          {
            key: 'plan',
            name: 'Refactor plan',
            status: 'succeeded',
            attempts: [{ status: 'succeeded', startedMsAgo: 89_999_000, finishedMsAgo: 89_997_000 }],
          },
          {
            key: 'implement',
            name: 'Split store module',
            deps: ['plan'],
            status: 'cancelled',
            attempts: [{ status: 'cancelled', startedMsAgo: 89_996_500, finishedMsAgo: 89_966_200 }],
          },
          {
            key: 'test',
            name: 'Run tests',
            deps: ['implement'],
            status: 'cancelled',
          },
          {
            key: 'docs',
            name: 'Update docs',
            deps: ['implement'],
            status: 'cancelled',
          },
        ],
      },
      auditQueue,
    );

    this.seedRun(
      {
        id: 'run_b81f6e44',
        name: 'database-migration',
        description: 'Apply schema migration 0042 with a manual approval gate.',
        status: 'waiting_approval',
        concurrency: 1,
        metadata: { migration: '0042_add_run_budgets' },
        createdMsAgo: 720_000,
        startedMsAgo: 720_000,
        tasks: [
          {
            key: 'backup',
            name: 'Backup database',
            status: 'succeeded',
            attempts: [{ status: 'succeeded', startedMsAgo: 719_000, finishedMsAgo: 715_600 }],
          },
          {
            key: 'migrate',
            name: 'Apply migration 0042',
            deps: ['backup'],
            status: 'waiting_approval',
            approvalRequired: true,
          },
          {
            key: 'verify',
            name: 'Verify migrated data',
            deps: ['migrate'],
            status: 'pending',
          },
        ],
        approvals: [
          {
            id: 'apr_9d2f7a',
            taskKey: 'migrate',
            status: 'pending',
            requestedMsAgo: 715_200,
          },
        ],
      },
      auditQueue,
    );

    this.seedRun(
      {
        id: 'run_f6a2c918',
        name: 'docs-site-build',
        description: 'Build the static documentation site and deploy after approval.',
        status: 'succeeded',
        concurrency: 2,
        createdMsAgo: 172_800_000,
        startedMsAgo: 172_800_000,
        finishedMsAgo: 172_786_100,
        tasks: [
          {
            key: 'build',
            name: 'Build docs site',
            status: 'succeeded',
            attempts: [{ status: 'succeeded', startedMsAgo: 172_799_000, finishedMsAgo: 172_793_500 }],
          },
          {
            key: 'link-check',
            name: 'Check links',
            deps: ['build'],
            status: 'succeeded',
            attempts: [{ status: 'succeeded', startedMsAgo: 172_793_200, finishedMsAgo: 172_790_400 }],
          },
          {
            key: 'deploy',
            name: 'Deploy docs',
            deps: ['link-check'],
            status: 'succeeded',
            approvalRequired: true,
            approvedMsAgo: 172_788_800,
            attempts: [{ status: 'succeeded', startedMsAgo: 172_788_400, finishedMsAgo: 172_786_200 }],
          },
        ],
        approvals: [
          {
            id: 'apr_7e51bb',
            taskKey: 'deploy',
            status: 'approved',
            requestedMsAgo: 172_790_100,
            decidedMsAgo: 172_788_800,
            decidedBy: 'demo:operator',
            note: 'Looks good — ship it.',
          },
        ],
      },
      auditQueue,
    );

    this.seedRun(
      {
        id: 'run_a40e9b17',
        name: 'production-deploy',
        description: 'Deploy release to production after manual review.',
        status: 'failed',
        concurrency: 1,
        error: 'Approval rejected',
        createdMsAgo: 18_000_000,
        startedMsAgo: 18_000_000,
        finishedMsAgo: 17_870_000,
        tasks: [
          {
            key: 'build',
            name: 'Build production artifact',
            status: 'succeeded',
            attempts: [{ status: 'succeeded', startedMsAgo: 17_999_000, finishedMsAgo: 17_982_000 }],
          },
          {
            key: 'deploy',
            name: 'Deploy to production',
            deps: ['build'],
            status: 'failed',
            approvalRequired: true,
            error: 'Approval rejected',
          },
          {
            key: 'smoke',
            name: 'Post-deploy smoke tests',
            deps: ['deploy'],
            status: 'cancelled',
            error: 'Upstream task failed',
          },
        ],
        approvals: [
          {
            id: 'apr_3b6f10',
            taskKey: 'deploy',
            status: 'rejected',
            requestedMsAgo: 17_980_000,
            decidedMsAgo: 17_870_000,
            decidedBy: 'demo:operator',
            note: 'Holding release: migration 0042 has not been verified.',
          },
        ],
      },
      auditQueue,
    );

    this.seedRun(
      {
        id: 'run_1d0e5a77',
        name: 'smoke-check',
        description: 'A single task that prints a greeting and exits.',
        status: 'succeeded',
        concurrency: 1,
        createdMsAgo: 5_400_000,
        startedMsAgo: 5_400_000,
        finishedMsAgo: 5_397_200,
        tasks: [
          {
            key: 'hello',
            name: 'Say hello',
            status: 'succeeded',
            attempts: [{ status: 'succeeded', startedMsAgo: 5_399_500, finishedMsAgo: 5_397_200 }],
          },
        ],
      },
      auditQueue,
    );

    // Build the audit hash chain in chronological order.
    auditQueue.sort((a, b) => a.ts.localeCompare(b.ts));
    for (const entry of auditQueue) {
      this.pushAudit(entry.ts, entry.actor, entry.action, entry.entityType, entry.entityId, entry.detail);
    }
  }

  private seedRun(spec: SeedRunSpec, auditQueue: RawAudit[]): void {
    const nowMs = this.now();
    const createdAt = this.iso(nowMs - spec.createdMsAgo);
    const startedAt = spec.startedMsAgo !== undefined ? this.iso(nowMs - spec.startedMsAgo) : null;
    const finishedAt = spec.finishedMsAgo !== undefined ? this.iso(nowMs - spec.finishedMsAgo) : null;
    const runId = spec.id;

    const tasks: Task[] = [];
    const attempts: Attempt[] = [];
    const rawEvents: RawEvent[] = [];
    const handledRejectedTasks = new Set<string>();

    const addEvent = (ts: string, type: string, payload: Record<string, unknown>) => {
      rawEvents.push({ ts, type, payload });
    };

    spec.tasks.forEach((tSpec) => {
      const taskId = `${runId}__${tSpec.key}`;
      const maxAttempts = tSpec.maxAttempts ?? 1;
      const taskAttempts: Attempt[] = [];
      let firstStartedMsAgo: number | undefined;
      let lastFinishedMsAgo: number | undefined;
      let lastAttempt: Attempt | null = null;

      (tSpec.attempts ?? []).forEach((aSpec, index) => {
        const n = index + 1;
        const outcome = outcomeForStatus(aSpec.status);
        const auto = demoLogs(tSpec.key, n, outcome);
        const startedAtIso = this.iso(nowMs - aSpec.startedMsAgo);
        const finishedAtIso = aSpec.finishedMsAgo !== undefined ? this.iso(nowMs - aSpec.finishedMsAgo) : null;
        const attempt: Attempt = {
          id: `${taskId}__a${n}`,
          runId,
          taskId,
          taskKey: tSpec.key,
          attemptNo: n,
          status: aSpec.status,
          workerId: 'demo-worker-1',
          exitCode: defaultAttemptExitCode(aSpec.status, aSpec.exitCode),
          stdout: aSpec.stdout ?? auto.stdout,
          stderr: aSpec.stderr ?? auto.stderr,
          error: aSpec.error ?? defaultAttemptError(aSpec.status),
          costUsd: null,
          tokens: null,
          startedAt: startedAtIso,
          finishedAt: finishedAtIso,
          durationMs:
            aSpec.finishedMsAgo !== undefined
              ? Math.max(0, Math.round(aSpec.startedMsAgo - aSpec.finishedMsAgo))
              : null,
        };
        taskAttempts.push(attempt);
        attempts.push(attempt);
        lastAttempt = attempt;
        if (firstStartedMsAgo === undefined) firstStartedMsAgo = aSpec.startedMsAgo;
        if (aSpec.finishedMsAgo !== undefined) lastFinishedMsAgo = aSpec.finishedMsAgo;
      });

      const firstAttempt = taskAttempts[0];
      const lastFinishedAttemptMsAgo = lastFinishedMsAgo;
      let taskFinishedAt: string | null = null;
      if (isTerminalTaskStatus(tSpec.status)) {
        if (lastFinishedAttemptMsAgo !== undefined) taskFinishedAt = this.iso(nowMs - lastFinishedAttemptMsAgo);
        else if (spec.finishedMsAgo !== undefined) taskFinishedAt = this.iso(nowMs - spec.finishedMsAgo);
      }

      const lastA = lastAttempt as Attempt | null;
      const exitCode =
        tSpec.exitCode !== undefined
          ? tSpec.exitCode
          : tSpec.status === 'succeeded'
            ? (lastA?.exitCode ?? 0)
            : tSpec.status === 'failed'
              ? (lastA?.exitCode ?? 1)
              : null;

      const task: Task = {
        id: taskId,
        runId,
        key: tSpec.key,
        name: tSpec.name ?? tSpec.key,
        description: tSpec.description ?? null,
        command: {
          command: 'node',
          args: tSpec.args ?? ['examples/demo-agent.mjs', tSpec.key],
          cwd: '.',
          env: {},
        },
        dependsOn: tSpec.deps ?? [],
        status: tSpec.status,
        attempt: taskAttempts.length,
        maxAttempts,
        backoffMs: tSpec.backoffMs ?? 250,
        timeoutMs: tSpec.timeoutMs ?? 60_000,
        approvalRequired: tSpec.approvalRequired ?? false,
        idempotencyKey: null,
        nextRunAt: null,
        workerId: tSpec.status === 'running' ? 'demo-worker-1' : null,
        leaseExpiresAt:
          tSpec.status === 'running' ? this.iso(nowMs + 30_000) : null,
        exitCode,
        error: tSpec.error ?? (tSpec.status === 'failed' && lastA?.error ? lastA.error : null),
        startedAt: firstStartedMsAgo !== undefined ? this.iso(nowMs - firstStartedMsAgo) : null,
        finishedAt: taskFinishedAt,
        approvedAt: tSpec.approvedMsAgo !== undefined ? this.iso(nowMs - tSpec.approvedMsAgo) : null,
        metadata: {},
        createdAt,
      };
      tasks.push(task);

      // Event synthesis from attempts.
      taskAttempts.forEach((attempt, index) => {
        const n = index + 1;
        addEvent(attempt.startedAt, 'task.started', { taskId, taskKey: task.key, attempt: n });
        if (attempt.finishedAt) {
          if (attempt.status === 'succeeded') {
            addEvent(attempt.finishedAt, 'task.succeeded', { taskId, taskKey: task.key, exitCode: 0 });
          } else if (attempt.status === 'cancelled') {
            addEvent(attempt.finishedAt, 'task.cancelled', { taskId, taskKey: task.key });
          } else if (attempt.status === 'failed' || attempt.status === 'timed_out' || attempt.status === 'lease_expired') {
            if (n < taskAttempts.length) {
              addEvent(attempt.finishedAt, 'task.retrying', { taskId, taskKey: task.key, attempt: n });
            } else {
              addEvent(attempt.finishedAt, 'task.failed', {
                taskId,
                taskKey: task.key,
                error: attempt.error ?? task.error ?? 'Attempt failed',
              });
            }
          }
        }
      });
      void firstAttempt;
    });

    const taskByKey = new Map(tasks.map((t) => [t.key, t]));

    // Approvals + related events.
    for (const aSpec of spec.approvals ?? []) {
      const task = taskByKey.get(aSpec.taskKey);
      const taskId = task?.id ?? `${runId}__${aSpec.taskKey}`;
      const reason = aSpec.reason ?? `Task "${aSpec.taskKey}" requires approval before execution`;
      const requestedAt = this.iso(nowMs - aSpec.requestedMsAgo);
      const decidedAt = aSpec.decidedMsAgo !== undefined ? this.iso(nowMs - aSpec.decidedMsAgo) : null;
      const approval: Approval = {
        id: aSpec.id,
        runId,
        taskId,
        taskKey: aSpec.taskKey,
        reason,
        status: aSpec.status,
        requestedAt,
        decidedAt,
        decidedBy: aSpec.decidedBy ?? null,
        note: aSpec.note ?? null,
      };
      this.approvals.set(approval.id, approval);

      addEvent(requestedAt, 'approval.requested', { approvalId: approval.id, taskId, taskKey: aSpec.taskKey, reason });
      addEvent(requestedAt, 'task.waiting_approval', { taskId, taskKey: aSpec.taskKey });
      auditQueue.push({
        ts: requestedAt,
        actor: 'system',
        action: 'approval.requested',
        entityType: 'approval',
        entityId: approval.id,
        detail: { runId, taskKey: aSpec.taskKey, reason },
      });

      if (decidedAt) {
        addEvent(decidedAt, 'approval.decided', {
          approvalId: approval.id,
          taskId,
          taskKey: aSpec.taskKey,
          status: aSpec.status,
          note: approval.note,
        });
        auditQueue.push({
          ts: decidedAt,
          actor: aSpec.decidedBy ?? 'demo:operator',
          action:
            aSpec.status === 'approved'
              ? 'approval.approved'
              : aSpec.status === 'rejected'
                ? 'approval.rejected'
                : 'approval.cancelled',
          entityType: 'approval',
          entityId: approval.id,
          detail: { runId, taskKey: aSpec.taskKey, status: aSpec.status, ...(approval.note ? { note: approval.note } : {}) },
        });
        if (aSpec.status === 'approved') {
          addEvent(decidedAt, 'task.queued', { taskId, taskKey: aSpec.taskKey });
        } else if (aSpec.status === 'rejected') {
          handledRejectedTasks.add(taskId);
          addEvent(decidedAt, 'task.failed', { taskId, taskKey: aSpec.taskKey, error: 'Approval rejected' });
        }
      }
    }

    // Cancelled/failed tasks without attempts that were not already covered.
    for (const task of tasks) {
      if (task.attempt > 0) continue;
      if (handledRejectedTasks.has(task.id)) continue;
      if (task.status === 'cancelled') {
        const ts = task.finishedAt ?? finishedAt ?? createdAt;
        addEvent(ts, 'task.cancelled', { taskId: task.id, taskKey: task.key });
      } else if (task.status === 'failed') {
        const ts = task.finishedAt ?? finishedAt ?? createdAt;
        addEvent(ts, 'task.failed', { taskId: task.id, taskKey: task.key, error: task.error ?? 'Task failed' });
      }
    }

    // Terminal run events + audit.
    if (spec.status === 'cancelled' && finishedAt) {
      addEvent(finishedAt, 'run.cancelled', { runId, status: 'cancelled' });
    } else if ((spec.status === 'succeeded' || spec.status === 'failed') && finishedAt) {
      addEvent(finishedAt, 'run.completed', {
        runId,
        status: spec.status,
        ...(spec.error ? { error: spec.error } : {}),
      });
    }

    // Run created event/audit.
    addEvent(createdAt, 'run.created', { runId, name: spec.name, taskCount: tasks.length });
    auditQueue.push({
      ts: createdAt,
      actor: 'demo:operator',
      action: 'run.created',
      entityType: 'run',
      entityId: runId,
      detail: { name: spec.name, taskCount: tasks.length },
    });

    if (isTerminalRunStatus(spec.status) && finishedAt) {
      auditQueue.push({
        ts: finishedAt,
        actor: spec.status === 'cancelled' ? (spec.cancelledBy ?? 'demo:operator') : 'system',
        action: spec.status === 'cancelled' ? 'run.cancelled' : 'run.completed',
        entityType: 'run',
        entityId: runId,
        detail: { status: spec.status, ...(spec.error ? { error: spec.error } : {}) },
      });
    }

    // Sort events chronologically (stable) and assign sequence numbers.
    const withSeq: RawEventWithSeq[] = rawEvents.map((ev, order) => ({ ...ev, order }));
    withSeq.sort((a, b) => {
      const cmp = a.ts.localeCompare(b.ts);
      return cmp !== 0 ? cmp : a.order - b.order;
    });
    const seqEvents: RunEvent[] = withSeq.map((ev, index) => ({
      seq: index + 1,
      runId,
      type: ev.type,
      payload: ev.payload,
      ts: ev.ts,
    }));

    const run: Run = {
      id: runId,
      name: spec.name,
      description: spec.description ?? null,
      status: spec.status,
      concurrency: spec.concurrency ?? 2,
      budget: spec.budget ?? {},
      metadata: spec.metadata ?? {},
      error: spec.error ?? null,
      idempotencyKey: null,
      createdAt,
      startedAt,
      finishedAt,
    };

    this.runs.set(runId, run);
    this.tasks.set(runId, tasks);
    this.attempts.set(runId, attempts);
    this.events.set(runId, seqEvents);
    this.seqByRun.set(runId, seqEvents.length);

    for (const rc of spec.runningCompletions ?? []) {
      this.schedule(() => this.completeRunningSeedTask(runId, rc.taskKey), rc.inMs);
    }
  }

  // --------------------------------------------------------------- internals

  private runView(run: Run): Run {
    const tasks = this.tasks.get(run.id) ?? [];
    return clone({ ...run, taskCounts: computeTaskCounts(tasks) });
  }

  private pushAudit(
    ts: string,
    actor: string,
    action: string,
    entityType: string,
    entityId: string,
    detail: Record<string, unknown>,
  ): AuditEvent {
    const prevHash = this.auditEvents.length
      ? this.auditEvents[this.auditEvents.length - 1]!.hash
      : GENESIS_HASH;
    const hash = computeAuditHash(prevHash, { ts, actor, action, entityType, entityId, detail });
    const event: AuditEvent = {
      id: this.nextAuditId,
      ts,
      actor,
      action,
      entityType,
      entityId,
      detail,
      prevHash,
      hash,
    };
    this.nextAuditId += 1;
    this.auditEvents.push(event);
    return event;
  }

  private appendEvent(runId: string, type: string, payload: Record<string, unknown>): RunEvent {
    const list = this.events.get(runId) ?? [];
    const seq = (this.seqByRun.get(runId) ?? 0) + 1;
    this.seqByRun.set(runId, seq);
    const event: RunEvent = { seq, runId, type, payload, ts: this.isoNow() };
    list.push(event);
    this.events.set(runId, list);
    const listeners = this.listeners.get(runId);
    if (listeners) {
      for (const listener of [...listeners]) {
        try {
          listener(clone(event));
        } catch {
          /* listener errors are swallowed */
        }
      }
    }
    return event;
  }

  private simulatedDuration(task: Task): number {
    const key = task.key.toLowerCase();
    if (key === 'plan' || key.includes('hello')) return 900;
    if (key.includes('test') || key.includes('integration')) return 2600;
    if (key.includes('review')) return 1500;
    let hash = 0;
    for (let i = 0; i < key.length; i += 1) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
    return 1200 + (hash % 1400);
  }

  private completeRunningSeedTask(runId: string, taskKey: string): void {
    const tasks = this.tasks.get(runId);
    const attempts = this.attempts.get(runId);
    if (!tasks || !attempts) return;
    const task = tasks.find((t) => t.key === taskKey);
    if (!task || task.status !== 'running') return;
    const attempt = attempts.find((a) => a.taskId === task.id && a.status === 'running');
    if (!attempt) return;
    this.completeTask(runId, task.id, attempt.id);
  }

  private tickRun(runId: string): void {
    if (this.disposed) return;
    const run = this.runs.get(runId);
    const tasks = this.tasks.get(runId);
    if (!run || !tasks || isTerminalRunStatus(run.status)) return;
    const nowMs = this.now();
    const now = this.iso(nowMs);
    const byKey = new Map(tasks.map((t) => [t.key, t]));
    const limit = Math.max(1, run.concurrency);

    // Dispatch loop mirrors the server scheduler order:
    // ready (deps succeeded) -> retry backoff due -> approval gate -> concurrency slot.
    // Approval is requested only once a task is ready; a pending approval keeps the task in
    // waiting_approval (blocking dependents) until an operator decides.
    for (const task of tasks) {
      if (task.status !== 'pending') continue;
      const depsOk = task.dependsOn.every((dep) => byKey.get(dep)?.status === 'succeeded');
      if (!depsOk) continue;
      if (task.nextRunAt) {
        const next = Date.parse(task.nextRunAt);
        if (!Number.isNaN(next) && next > nowMs) {
          this.schedule(() => this.tickRun(runId), next - nowMs + 30);
          continue;
        }
      }

      if (task.approvalRequired && task.approvedAt === null && task.attempt === 0) {
        const existing = [...this.approvals.values()].find((a) => a.taskId === task.id);
        if (!existing) {
          task.status = 'waiting_approval';
          const approval: Approval = {
            id: `apr_${randomHex(8)}`,
            runId,
            taskId: task.id,
            taskKey: task.key,
            reason: `Task "${task.key}" requires approval before execution`,
            status: 'pending',
            requestedAt: now,
            decidedAt: null,
            decidedBy: null,
            note: null,
          };
          this.approvals.set(approval.id, approval);
          this.appendEvent(runId, 'approval.requested', {
            approvalId: approval.id,
            taskId: task.id,
            taskKey: task.key,
            reason: approval.reason,
          });
          this.appendEvent(runId, 'task.waiting_approval', { taskId: task.id, taskKey: task.key });
          this.pushAudit(now, 'system', 'approval.requested', 'approval', approval.id, {
            runId,
            taskKey: task.key,
            reason: approval.reason,
          });
          continue;
        }
        if (existing.status === 'pending') {
          task.status = 'waiting_approval';
          continue;
        }
        if (existing.status === 'approved') {
          task.approvedAt = existing.decidedAt ?? now;
        } else {
          continue;
        }
      }

      if (tasks.filter((t) => t.status === 'running').length >= limit) continue;
      this.dispatchTask(run, task);
    }

    this.recomputeRunStatus(runId);
  }

  private dispatchTask(run: Run, task: Task): void {
    const nowMs = this.now();
    const now = this.iso(nowMs);
    task.attempt += 1;
    const attemptNo = task.attempt;
    task.status = 'running';
    task.workerId = 'demo-worker-1';
    task.leaseExpiresAt = this.iso(nowMs + 30_000);
    task.nextRunAt = null;
    task.error = null;
    if (!task.startedAt) task.startedAt = now;

    const logs = demoLogs(task.key, attemptNo, 'running');
    const attempt: Attempt = {
      id: `att_${randomHex(10)}`,
      runId: task.runId,
      taskId: task.id,
      taskKey: task.key,
      attemptNo,
      status: 'running',
      workerId: 'demo-worker-1',
      exitCode: null,
      stdout: logs.stdout,
      stderr: '',
      error: null,
      costUsd: null,
      tokens: null,
      startedAt: now,
      finishedAt: null,
      durationMs: null,
    };
    const attempts = this.attempts.get(run.id);
    if (attempts) attempts.push(attempt);
    this.appendEvent(run.id, 'task.started', { taskId: task.id, taskKey: task.key, attempt: attemptNo });
    const duration = this.simulatedDuration(task);
    this.schedule(() => this.completeTask(run.id, task.id, attempt.id), duration);
  }

  private completeTask(runId: string, taskId: string, attemptId: string): void {
    const run = this.runs.get(runId);
    const tasks = this.tasks.get(runId);
    const attempts = this.attempts.get(runId);
    if (!run || !tasks || !attempts || isTerminalRunStatus(run.status)) return;
    const task = tasks.find((t) => t.id === taskId);
    const attempt = attempts.find((a) => a.id === attemptId);
    if (!task || !attempt || task.status !== 'running' || attempt.status !== 'running') return;

    const nowMs = this.now();
    const now = this.iso(nowMs);
    const startedMs = Date.parse(attempt.startedAt);
    const durationMs = Number.isNaN(startedMs) ? 0 : Math.max(0, nowMs - startedMs);
    const keyLower = task.key.toLowerCase();
    const argsText = (task.command.args ?? []).join(' ');
    const isFlaky = keyLower.includes('flaky');
    const shouldFail = isFlaky
      ? attempt.attemptNo === 1
      : keyLower.includes('fail') || argsText.includes('process.exit(1)');

    attempt.finishedAt = now;
    attempt.durationMs = durationMs;

    if (shouldFail) {
      const logs = demoLogs(task.key, attempt.attemptNo, 'fail');
      attempt.status = 'failed';
      attempt.exitCode = 1;
      attempt.stdout = logs.stdout;
      attempt.stderr = logs.stderr;
      attempt.error = 'Process exited with code 1';
      if (task.attempt < task.maxAttempts) {
        const delay = Math.min(task.backoffMs * 2 ** (task.attempt - 1), 1500);
        task.status = 'pending';
        task.nextRunAt = this.iso(nowMs + delay);
        task.workerId = null;
        task.leaseExpiresAt = null;
        task.error = null;
        this.appendEvent(runId, 'task.retrying', {
          taskId: task.id,
          taskKey: task.key,
          attempt: attempt.attemptNo,
          nextRunAt: task.nextRunAt,
        });
        this.schedule(() => this.tickRun(runId), delay + 40);
      } else {
        task.status = 'failed';
        task.exitCode = 1;
        task.error = `Task "${task.key}" failed after ${task.maxAttempts} attempt${task.maxAttempts === 1 ? '' : 's'} (exit code 1)`;
        task.finishedAt = now;
        task.workerId = null;
        task.leaseExpiresAt = null;
        this.appendEvent(runId, 'task.failed', { taskId: task.id, taskKey: task.key, error: task.error });
        this.failRun(runId, task.error);
      }
      return;
    }

    const logs = demoLogs(task.key, attempt.attemptNo, 'success');
    attempt.status = 'succeeded';
    attempt.exitCode = 0;
    attempt.stdout = logs.stdout;
    attempt.stderr = logs.stderr;
    attempt.error = null;
    task.status = 'succeeded';
    task.exitCode = 0;
    task.error = null;
    task.finishedAt = now;
    task.workerId = null;
    task.leaseExpiresAt = null;
    task.nextRunAt = null;
    this.appendEvent(runId, 'task.succeeded', { taskId: task.id, taskKey: task.key, exitCode: 0 });
    this.tickRun(runId);
  }

  private cancelRunningAttempts(runId: string, reason: string): void {
    const attempts = this.attempts.get(runId);
    if (!attempts) return;
    const nowMs = this.now();
    const now = this.iso(nowMs);
    for (const attempt of attempts) {
      if (attempt.status !== 'running') continue;
      attempt.status = 'cancelled';
      attempt.finishedAt = now;
      const started = Date.parse(attempt.startedAt);
      attempt.durationMs = Number.isNaN(started) ? 0 : Math.max(0, nowMs - started);
      attempt.exitCode = null;
      attempt.error = reason;
      attempt.stderr = attempt.stderr ? `${attempt.stderr}\n${reason}` : reason;
    }
  }

  private failRun(runId: string, error: string): void {
    const run = this.runs.get(runId);
    const tasks = this.tasks.get(runId);
    if (!run || !tasks || isTerminalRunStatus(run.status)) return;
    const now = this.isoNow();
    this.cancelRunningAttempts(runId, 'Cancelled: run failed');
    for (const task of tasks) {
      if (isTerminalTaskStatus(task.status)) continue;
      const wasRunning = task.status === 'running';
      task.status = 'cancelled';
      task.finishedAt = now;
      task.workerId = null;
      task.leaseExpiresAt = null;
      task.nextRunAt = null;
      task.error = wasRunning ? 'Run failed' : 'Upstream task failed';
      this.appendEvent(runId, 'task.cancelled', { taskId: task.id, taskKey: task.key });
    }
    for (const approval of this.approvals.values()) {
      if (approval.runId === runId && approval.status === 'pending') {
        approval.status = 'cancelled';
        approval.decidedAt = now;
        approval.decidedBy = null;
      }
    }
    this.finishRun(runId, 'failed', error, 'system');
  }

  private finishRun(runId: string, status: RunStatus, error: string | null, actor: string): void {
    const run = this.runs.get(runId);
    if (!run || isTerminalRunStatus(run.status)) return;
    const now = this.isoNow();
    run.status = status;
    run.finishedAt = now;
    run.error = error;
    for (const task of this.tasks.get(runId) ?? []) {
      if (isTerminalTaskStatus(task.status)) {
        task.workerId = null;
        task.leaseExpiresAt = null;
      }
    }
    this.appendEvent(runId, status === 'cancelled' ? 'run.cancelled' : 'run.completed', {
      runId,
      status,
      ...(error ? { error } : {}),
    });
    this.pushAudit(now, actor, status === 'cancelled' ? 'run.cancelled' : 'run.completed', 'run', runId, {
      status,
      ...(error ? { error } : {}),
    });
  }

  private recomputeRunStatus(runId: string): void {
    const run = this.runs.get(runId);
    const tasks = this.tasks.get(runId);
    if (!run || !tasks || isTerminalRunStatus(run.status)) return;
    if (tasks.some((t) => t.status === 'running')) {
      this.setRunStatus(runId, 'running');
      return;
    }
    if (tasks.some((t) => t.status === 'waiting_approval')) {
      this.setRunStatus(runId, 'waiting_approval');
      return;
    }
    if (tasks.length > 0 && tasks.every((t) => t.status === 'succeeded')) {
      this.finishRun(runId, 'succeeded', null, 'system');
      return;
    }
    if (tasks.every((t) => isTerminalTaskStatus(t.status))) {
      const failedTask = tasks.find((t) => t.status === 'failed');
      if (failedTask) {
        this.finishRun(runId, 'failed', failedTask.error ?? `Task "${failedTask.key}" failed`, 'system');
      } else {
        this.finishRun(runId, 'cancelled', null, 'system');
      }
      return;
    }
    this.setRunStatus(runId, 'running');
  }

  private setRunStatus(runId: string, status: RunStatus): void {
    const run = this.runs.get(runId);
    if (!run || isTerminalRunStatus(run.status) || run.status === status) return;
    run.status = status;
    this.appendEvent(runId, 'run.status', { status });
  }

  // ------------------------------------------------------------- ApiClient

  async getMe(): Promise<Me> {
    return { ...this.user };
  }

  async listRuns(filter: ListRunsFilter = {}): Promise<Run[]> {
    let runs = [...this.runs.values()];
    if (filter.status) runs = runs.filter((r) => r.status === filter.status);
    runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const offset = filter.offset ?? 0;
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 500);
    return runs.slice(offset, offset + limit).map((r) => this.runView(r));
  }

  async getRun(id: string): Promise<RunDetail> {
    const run = this.runs.get(id);
    if (!run) throw new ApiError(404, 'NOT_FOUND', `Run "${id}" was not found.`);
    const tasks = this.tasks.get(id) ?? [];
    const attempts = this.attempts.get(id) ?? [];
    const approvals = [...this.approvals.values()]
      .filter((a) => a.runId === id)
      .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
    return {
      run: this.runView(run),
      tasks: clone(tasks),
      approvals: clone(approvals),
      attempts: clone(attempts),
    };
  }

  async getAttempts(runId: string, taskId: string): Promise<Attempt[]> {
    const run = this.runs.get(runId);
    if (!run) throw new ApiError(404, 'NOT_FOUND', `Run "${runId}" was not found.`);
    const task = (this.tasks.get(runId) ?? []).find((t) => t.id === taskId);
    if (!task) throw new ApiError(404, 'NOT_FOUND', `Task "${taskId}" was not found in run "${runId}".`);
    const list = (this.attempts.get(runId) ?? []).filter((a) => a.taskId === taskId);
    return clone(list);
  }

  async listApprovals(filter: ListApprovalsFilter = {}): Promise<Approval[]> {
    let list = [...this.approvals.values()];
    if (filter.status) list = list.filter((a) => a.status === filter.status);
    if (filter.runId) list = list.filter((a) => a.runId === filter.runId);
    list.sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 1000);
    return clone(list.slice(0, limit));
  }

  async approve(id: string, note?: string): Promise<{ approval: Approval; run: Run }> {
    const approval = this.approvals.get(id);
    if (!approval) throw new ApiError(404, 'NOT_FOUND', 'Approval not found.');
    if (approval.status !== 'pending') throw new ApiError(409, 'CONFLICT', 'Approval has already been decided.');
    const run = this.runs.get(approval.runId);
    const tasks = this.tasks.get(approval.runId);
    if (!run || !tasks) throw new ApiError(404, 'NOT_FOUND', 'Run not found.');
    if (isTerminalRunStatus(run.status)) throw new ApiError(409, 'CONFLICT', 'Run is already terminal.');

    const now = this.isoNow();
    const trimmedNote = note && note.trim() ? note.trim() : null;
    approval.status = 'approved';
    approval.decidedAt = now;
    approval.decidedBy = 'demo:operator';
    approval.note = trimmedNote;

    const task = tasks.find((t) => t.id === approval.taskId);
    if (task) {
      task.status = 'pending';
      task.approvedAt = now;
      task.error = null;
      task.nextRunAt = now;
    }
    this.appendEvent(run.id, 'approval.decided', {
      approvalId: approval.id,
      taskId: approval.taskId,
      taskKey: approval.taskKey,
      status: 'approved',
      note: trimmedNote,
    });
    if (task) this.appendEvent(run.id, 'task.queued', { taskId: task.id, taskKey: task.key });
    this.pushAudit(now, 'demo:operator', 'approval.approved', 'approval', approval.id, {
      runId: run.id,
      taskId: approval.taskId,
      taskKey: approval.taskKey,
      ...(trimmedNote ? { note: trimmedNote } : {}),
    });
    this.setRunStatus(run.id, 'running');
    this.schedule(() => this.tickRun(run.id), 800);
    return { approval: clone(approval), run: this.runView(run) };
  }

  async reject(id: string, note?: string): Promise<{ approval: Approval; run: Run }> {
    const approval = this.approvals.get(id);
    if (!approval) throw new ApiError(404, 'NOT_FOUND', 'Approval not found.');
    if (approval.status !== 'pending') throw new ApiError(409, 'CONFLICT', 'Approval has already been decided.');
    const run = this.runs.get(approval.runId);
    const tasks = this.tasks.get(approval.runId);
    if (!run || !tasks) throw new ApiError(404, 'NOT_FOUND', 'Run not found.');
    if (isTerminalRunStatus(run.status)) throw new ApiError(409, 'CONFLICT', 'Run is already terminal.');

    const now = this.isoNow();
    const trimmedNote = note && note.trim() ? note.trim() : null;
    approval.status = 'rejected';
    approval.decidedAt = now;
    approval.decidedBy = 'demo:operator';
    approval.note = trimmedNote;

    const task = tasks.find((t) => t.id === approval.taskId);
    if (task) {
      task.status = 'failed';
      task.error = 'Approval rejected';
      task.finishedAt = now;
      task.workerId = null;
      task.leaseExpiresAt = null;
    }
    this.appendEvent(run.id, 'approval.decided', {
      approvalId: approval.id,
      taskId: approval.taskId,
      taskKey: approval.taskKey,
      status: 'rejected',
      note: trimmedNote,
    });
    if (task) {
      this.appendEvent(run.id, 'task.failed', { taskId: task.id, taskKey: task.key, error: 'Approval rejected' });
    }
    this.pushAudit(now, 'demo:operator', 'approval.rejected', 'approval', approval.id, {
      runId: run.id,
      taskId: approval.taskId,
      taskKey: approval.taskKey,
      ...(trimmedNote ? { note: trimmedNote } : {}),
    });

    this.cancelRunningAttempts(run.id, 'Approval rejected');
    for (const other of tasks) {
      if (isTerminalTaskStatus(other.status)) continue;
      other.status = 'cancelled';
      other.finishedAt = now;
      other.workerId = null;
      other.leaseExpiresAt = null;
      other.nextRunAt = null;
      other.error = 'Approval rejected';
      this.appendEvent(run.id, 'task.cancelled', { taskId: other.id, taskKey: other.key });
    }
    for (const other of this.approvals.values()) {
      if (other.runId === run.id && other.status === 'pending') {
        other.status = 'cancelled';
        other.decidedAt = now;
        other.decidedBy = null;
      }
    }
    this.finishRun(run.id, 'failed', 'Approval rejected', 'system');
    return { approval: clone(approval), run: this.runView(run) };
  }

  async createRun(pipeline: PipelineDefinition, idempotencyKey?: string): Promise<{ run: Run; replayed: boolean }> {
    const normalized = validatePipelineOrThrow(pipeline);
    if (idempotencyKey) {
      const existingId = this.idempotency.get(idempotencyKey);
      if (existingId) {
        const existing = this.runs.get(existingId);
        if (existing) return { run: this.runView(existing), replayed: true };
      }
    }

    const nowMs = this.now();
    const now = this.iso(nowMs);
    const runId = `run_${randomHex(10)}`;
    const run: Run = {
      id: runId,
      name: normalized.name,
      description: normalized.description ?? null,
      status: 'running',
      concurrency: normalized.concurrency ?? 2,
      budget: normalized.budget ?? {},
      metadata: normalized.metadata ?? {},
      error: null,
      idempotencyKey: idempotencyKey ?? null,
      createdAt: now,
      startedAt: now,
      finishedAt: null,
    };
    const tasks: Task[] = normalized.tasks.map((td) => ({
      id: `tsk_${randomHex(10)}`,
      runId,
      key: td.key,
      name: td.name ?? td.key,
      description: td.description ?? null,
      command: {
        command: td.command.command,
        args: td.command.args ?? [],
        cwd: td.command.cwd ?? '.',
        env: td.command.env ?? {},
      },
      dependsOn: td.dependsOn ?? [],
      status: 'pending',
      attempt: 0,
      maxAttempts: td.maxAttempts ?? 1,
      backoffMs: td.backoffMs ?? 250,
      timeoutMs: td.timeoutMs ?? 60_000,
      approvalRequired: td.approvalRequired ?? false,
      idempotencyKey: td.idempotencyKey ?? null,
      nextRunAt: null,
      workerId: null,
      leaseExpiresAt: null,
      exitCode: null,
      error: null,
      startedAt: null,
      finishedAt: null,
      approvedAt: null,
      metadata: td.metadata ?? {},
      createdAt: now,
    }));

    this.runs.set(runId, run);
    this.tasks.set(runId, tasks);
    this.attempts.set(runId, []);
    this.events.set(runId, []);
    this.seqByRun.set(runId, 0);
    if (idempotencyKey) this.idempotency.set(idempotencyKey, runId);

    this.appendEvent(runId, 'run.created', { runId, name: run.name, taskCount: tasks.length });
    this.pushAudit(now, 'demo:operator', 'run.created', 'run', runId, {
      name: run.name,
      taskCount: tasks.length,
    });
    this.schedule(() => this.tickRun(runId), 350);
    return { run: this.runView(run), replayed: false };
  }

  async cancelRun(id: string): Promise<Run> {
    const run = this.runs.get(id);
    if (!run) throw new ApiError(404, 'NOT_FOUND', `Run "${id}" was not found.`);
    if (isTerminalRunStatus(run.status)) throw new ApiError(409, 'CONFLICT', 'Run is already terminal.');
    const tasks = this.tasks.get(id) ?? [];
    const now = this.isoNow();
    this.cancelRunningAttempts(id, 'Run cancelled');
    for (const task of tasks) {
      if (isTerminalTaskStatus(task.status)) continue;
      task.status = 'cancelled';
      task.finishedAt = now;
      task.workerId = null;
      task.leaseExpiresAt = null;
      task.nextRunAt = null;
      task.error = null;
      this.appendEvent(id, 'task.cancelled', { taskId: task.id, taskKey: task.key });
    }
    for (const approval of this.approvals.values()) {
      if (approval.runId === id && approval.status === 'pending') {
        approval.status = 'cancelled';
        approval.decidedAt = now;
        approval.decidedBy = null;
      }
    }
    this.finishRun(id, 'cancelled', null, 'demo:operator');
    return this.runView(run);
  }

  async listAudit(query: AuditQuery = {}): Promise<{ events: AuditEvent[]; total: number }> {
    let sorted = [...this.auditEvents].sort((a, b) => b.id - a.id);
    if (query.beforeId !== undefined && Number.isFinite(query.beforeId)) {
      const beforeId = Math.floor(query.beforeId);
      sorted = sorted.filter((event) => event.id < beforeId);
    }
    const offset = Math.max(0, query.offset ?? 0);
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 1000);
    return {
      events: clone(sorted.slice(offset, offset + limit)),
      total: this.auditEvents.length,
    };
  }

  async verifyAudit(): Promise<AuditVerification> {
    const events = this.auditEvents;
    let expectedPrev = GENESIS_HASH;
    for (const event of events) {
      if (event.prevHash !== expectedPrev) {
        return {
          valid: false,
          count: events.length,
          brokenAt: event.id,
          reason: `Previous hash mismatch at event #${event.id}.`,
        };
      }
      const recomputed = computeAuditHash(event.prevHash, {
        ts: event.ts,
        actor: event.actor,
        action: event.action,
        entityType: event.entityType,
        entityId: event.entityId,
        detail: event.detail,
      });
      if (recomputed !== event.hash) {
        return {
          valid: false,
          count: events.length,
          brokenAt: event.id,
          reason: `Hash mismatch at event #${event.id}: entry content was modified.`,
        };
      }
      expectedPrev = event.hash;
    }
    return { valid: true, count: events.length };
  }

  async getEvents(runId: string, after = 0): Promise<RunEvent[]> {
    if (!this.runs.has(runId)) throw new ApiError(404, 'NOT_FOUND', `Run "${runId}" was not found.`);
    const list = this.events.get(runId) ?? [];
    return clone(list.filter((ev) => ev.seq > after));
  }

  streamRun(runId: string, after: number, handlers: StreamHandlers): () => void {
    const run = this.runs.get(runId);
    if (!run) {
      const error = new ApiError(404, 'NOT_FOUND', `Run "${runId}" was not found.`);
      try {
        handlers.onError?.(error);
        handlers.onStatus?.('closed');
      } catch {
        /* ignore */
      }
      return () => {};
    }

    try {
      handlers.onStatus?.('connecting');
    } catch {
      /* ignore */
    }

    const replay = (this.events.get(runId) ?? []).filter((ev) => ev.seq > after);
    for (const event of replay) {
      try {
        handlers.onEvent(clone(event));
      } catch {
        /* ignore */
      }
    }

    let set = this.listeners.get(runId);
    if (!set) {
      set = new Set();
      this.listeners.set(runId, set);
    }
    const listener = (event: RunEvent) => {
      try {
        handlers.onEvent(clone(event));
      } catch {
        /* ignore */
      }
    };
    set.add(listener);
    const targetSet = set;
    const terminal = isTerminalRunStatus(run.status) || replay.some((ev) => ev.type === 'run.completed' || ev.type === 'run.cancelled');
    try {
      handlers.onStatus?.(terminal ? 'closed' : 'open');
    } catch {
      /* ignore */
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      targetSet.delete(listener);
    };
  }
}
