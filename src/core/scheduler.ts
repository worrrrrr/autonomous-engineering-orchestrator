import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { TERMINAL_RUN_STATUSES } from '../shared/types.ts';
import type {
  Approval,
  Attempt,
  AttemptStatus,
  AuditInput,
  CreateRunInput,
  PipelineDefinition,
  Run,
  RunStatus,
  Task,
  TaskExecutionContext,
  TaskResult,
  TaskStatus,
  WorkerAdapter,
} from '../shared/types.ts';
import { ConflictError, NotFoundError, ValidationError } from './errors.ts';
import { redactObject, redactString } from './redact.ts';
import { validatePipeline } from './pipeline.ts';
import {
  DEFAULT_ALLOWED_BINARIES,
  ShellAdapter,
  buildSafeEnv,
  resolveWorkspaceDir,
} from './executor.ts';
import type { Store } from './store.ts';

export interface OrchestratorConfig {
  workspaceRoot: string;
  allowedBinaries: string[];
  leaseMs: number;
  heartbeatMs: number;
  pollMs: number;
  maxConcurrency: number;
  instanceId: string;
}

export interface OrchestratorLogger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  debug?(...args: unknown[]): void;
}

export interface OrchestratorOptions {
  store: Store;
  adapter?: WorkerAdapter;
  config?: Partial<OrchestratorConfig>;
  logger?: OrchestratorLogger;
}

interface PendingEvent {
  runId: string;
  type: string;
  payload: Record<string, unknown>;
}

type AbortReason = 'timeout' | 'cancel' | 'stop' | 'fail' | 'lease_lost';

interface ActiveExecution {
  taskId: string;
  runId: string;
  attemptId: string;
  attemptNo: number;
  controller: AbortController;
  done: Promise<void>;
  timeoutTimer: NodeJS.Timeout | null;
  heartbeatTimer: NodeJS.Timeout | null;
  timedOut: boolean;
  cancelRequested: boolean;
  stopRequested: boolean;
  abortReason: AbortReason | null;
  detached: boolean;
}

type ExecutionOutcome =
  | { kind: 'result'; result: TaskResult }
  | { kind: 'error'; error: unknown }
  | { kind: 'timeout'; error: Error };

const MAX_RETRY_DELAY_MS = 5 * 60 * 1000;

function isTerminalRun(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.includes(status);
}

function elapsedMs(startIso: string, endMs: number): number {
  const start = Date.parse(startIso);
  if (!Number.isFinite(start)) return 0;
  return Math.max(0, endMs - start);
}

function retryDelayMs(backoffMs: number, attemptNo: number): number {
  const base = Number.isFinite(backoffMs) ? Math.max(0, backoffMs) : 0;
  const exp = Math.max(0, attemptNo - 1);
  const delay = base * 2 ** exp;
  if (!Number.isFinite(delay)) return MAX_RETRY_DELAY_MS;
  return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, delay));
}

function wrapLogger(logger?: OrchestratorLogger): OrchestratorLogger {
  if (!logger) {
    const noop = (): void => {};
    return { info: noop, warn: noop, error: noop, debug: noop };
  }
  const redactArg = (arg: unknown): unknown => {
    if (typeof arg === 'string') return redactString(arg);
    if (arg instanceof Error) {
      const err = new Error(redactString(arg.message));
      err.name = arg.name;
      return err;
    }
    if (arg !== null && typeof arg === 'object') return redactObject(arg);
    return arg;
  };
  const call = (fn: (...args: unknown[]) => void, args: unknown[]): void => {
    try {
      fn(...args.map(redactArg));
    } catch {
      // logger failures must not break orchestration
    }
  };
  return {
    info: (...args: unknown[]) => call(logger.info.bind(logger), args),
    warn: (...args: unknown[]) => call(logger.warn.bind(logger), args),
    error: (...args: unknown[]) => call(logger.error.bind(logger), args),
    debug: (...args: unknown[]) => {
      if (logger.debug) call(logger.debug.bind(logger), args);
    },
  };
}

function defaultConfig(partial?: Partial<OrchestratorConfig>): OrchestratorConfig {
  const leaseMs = partial?.leaseMs ?? 30_000;
  const heartbeatMs = partial?.heartbeatMs ?? Math.max(50, Math.floor(leaseMs / 3));
  const pollMs = partial?.pollMs ?? 100;
  const maxConcurrency = partial?.maxConcurrency ?? 8;
  return {
    workspaceRoot: path.resolve(partial?.workspaceRoot ?? process.cwd()),
    allowedBinaries: partial?.allowedBinaries ?? [...DEFAULT_ALLOWED_BINARIES],
    leaseMs,
    heartbeatMs,
    pollMs,
    maxConcurrency,
    instanceId:
      partial?.instanceId ??
      `${os.hostname()}-${process.pid}-${randomBytes(4).toString('hex')}`,
  };
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function extractAttachedOutput(error: unknown, field: 'stdout' | 'stderr'): string | undefined {
  if (error !== null && typeof error === 'object') {
    const value = (error as Record<string, unknown>)[field];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

export class Orchestrator {
  private readonly store: Store;
  private readonly adapter: WorkerAdapter;
  private readonly config: OrchestratorConfig;
  private readonly logger: OrchestratorLogger;
  private readonly active = new Map<string, ActiveExecution>();
  private started = false;
  private loopPromise: Promise<void> | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private pollWaitResolve: (() => void) | null = null;
  private currentTick: Promise<void> | null = null;

  constructor(options: OrchestratorOptions) {
    if (!options || !options.store) {
      throw new Error('Orchestrator requires a Store instance');
    }
    this.store = options.store;
    this.config = defaultConfig(options.config);
    this.adapter =
      options.adapter ?? new ShellAdapter({ allowedBinaries: this.config.allowedBinaries });
    this.logger = wrapLogger(options.logger);
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  start(): void {
    if (this.started) return;
    this.started = true;
    this.loopPromise = this.runLoop();
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    const wake = this.pollWaitResolve;
    this.pollWaitResolve = null;
    if (wake) wake();

    const waits: Promise<void>[] = [];
    for (const exec of this.active.values()) {
      exec.stopRequested = true;
      if (exec.abortReason === null) exec.abortReason = 'stop';
      if (!exec.controller.signal.aborted) {
        try {
          exec.controller.abort(new Error('Orchestrator stopping'));
        } catch {
          // ignore
        }
      }
      waits.push(exec.done);
    }
    await Promise.allSettled(waits);

    if (this.loopPromise) {
      const lp = this.loopPromise;
      this.loopPromise = null;
      await lp.catch(() => {});
    }
    if (this.currentTick) {
      await this.currentTick.catch(() => {});
    }
    if (this.active.size > 0) {
      const leftovers = [...this.active.values()].map((exec) => exec.done);
      await Promise.allSettled(leftovers);
    }
  }

  private async runLoop(): Promise<void> {
    while (this.started) {
      try {
        await this.tick();
      } catch (err) {
        this.logger.error('scheduler tick failed', err);
      }
      if (!this.started) break;
      await this.waitForPoll();
    }
  }

  private waitForPoll(): Promise<void> {
    if (!this.started) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.pollWaitResolve = () => {
        this.pollWaitResolve = null;
        resolve();
      };
      this.pollTimer = setTimeout(() => {
        this.pollTimer = null;
        const r = this.pollWaitResolve;
        this.pollWaitResolve = null;
        if (r) r();
      }, Math.max(0, this.config.pollMs));
    });
  }

  tick(): Promise<void> {
    if (this.currentTick) return this.currentTick;
    const p = this.runTick().finally(() => {
      if (this.currentTick === p) this.currentTick = null;
    });
    this.currentTick = p;
    return p;
  }

  private async runTick(): Promise<void> {
    const nowIso = new Date().toISOString();
    this.recoverExpiredLeases(nowIso);
    this.enforceBudgetsAndReconcile();
    this.dispatchReady();
  }

  // ---------------------------------------------------------------------------
  // Public run operations
  // ---------------------------------------------------------------------------

  async createRun(input: CreateRunInput): Promise<{ run: Run; created: boolean }> {
    const pipeline = validatePipeline(input?.pipeline);
    let idempotencyKey: string | null = null;
    if (input.idempotencyKey !== undefined && input.idempotencyKey !== null) {
      if (typeof input.idempotencyKey !== 'string') {
        throw new ValidationError('idempotencyKey must be a string or null');
      }
      const trimmed = input.idempotencyKey.trim();
      idempotencyKey = trimmed.length > 0 ? trimmed : null;
    }
    const actor =
      typeof input.actor === 'string' && input.actor.length > 0 ? input.actor : 'system';
    const now = new Date().toISOString();
    const runId = randomUUID();
    const run: Run = {
      id: runId,
      name: pipeline.name,
      description: pipeline.description ?? null,
      status: 'running',
      concurrency: pipeline.concurrency ?? 2,
      budget: pipeline.budget ?? {},
      metadata: pipeline.metadata ?? {},
      error: null,
      idempotencyKey,
      createdAt: now,
      startedAt: now,
      finishedAt: null,
    };
    const tasks: Task[] = pipeline.tasks.map((def) => ({
      id: randomUUID(),
      runId,
      key: def.key,
      name: def.name ?? def.key,
      description: def.description ?? null,
      command: {
        command: def.command.command,
        args: [...(def.command.args ?? [])],
        cwd: def.command.cwd ?? '.',
        env: { ...(def.command.env ?? {}) },
      },
      dependsOn: [...(def.dependsOn ?? [])],
      status: 'pending',
      attempt: 0,
      maxAttempts: def.maxAttempts ?? 1,
      backoffMs: def.backoffMs ?? 250,
      timeoutMs: def.timeoutMs ?? 60_000,
      approvalRequired: def.approvalRequired ?? false,
      idempotencyKey: def.idempotencyKey ?? null,
      nextRunAt: null,
      workerId: null,
      leaseExpiresAt: null,
      exitCode: null,
      error: null,
      startedAt: null,
      finishedAt: null,
      approvedAt: null,
      metadata: def.metadata ?? {},
      createdAt: now,
    }));

    const result = this.store.createRunWithTasks(run, tasks, pipeline);
    if (result.created) {
      this.store.appendEvent(result.run.id, 'run.created', {
        runId: result.run.id,
        name: result.run.name,
        status: result.run.status,
        taskCount: result.tasks.length,
        actor,
      });
      this.store.appendAudit({
        actor,
        action: 'run.created',
        entityType: 'run',
        entityId: result.run.id,
        detail: {
          name: result.run.name,
          taskCount: result.tasks.length,
          concurrency: result.run.concurrency,
          idempotencyKey,
        },
      });
    }
    return { run: result.run, created: result.created };
  }

  async cancelRun(runId: string, actor: string): Promise<Run> {
    const events: PendingEvent[] = [];
    const audits: AuditInput[] = [];
    let transitioned = false;

    const updated = this.store.transaction(() => {
      const run = this.store.getRun(runId);
      if (!run) {
        throw new NotFoundError(`Run not found: ${runId}`, { runId });
      }
      if (isTerminalRun(run.status)) {
        throw new ConflictError(`Run ${runId} is already ${run.status}`, {
          runId,
          status: run.status,
        });
      }
      const previousStatus = run.status;
      const now = new Date().toISOString();
      const tasks = this.store.getTasks(runId);
      let cancelledTasks = 0;
      for (const task of tasks) {
        if (task.status === 'pending' || task.status === 'waiting_approval') {
          this.store.updateTask(task.id, {
            status: 'cancelled',
            finishedAt: now,
            workerId: null,
            leaseExpiresAt: null,
            nextRunAt: null,
          });
          cancelledTasks += 1;
          events.push({
            runId,
            type: 'task.cancelled',
            payload: { runId, taskId: task.id, taskKey: task.key, status: 'cancelled' },
          });
        }
      }
      const pendingApprovals = this.store
        .listApprovalsForRun(runId)
        .filter((approval) => approval.status === 'pending');
      const cancelledApprovals = this.store.cancelPendingApprovalsForRun(runId, {
        at: now,
        by: actor,
        note: 'Run cancelled',
      });
      for (const approval of pendingApprovals) {
        events.push({
          runId,
          type: 'approval.decided',
          payload: {
            runId,
            approvalId: approval.id,
            taskId: approval.taskId,
            taskKey: approval.taskKey,
            status: 'cancelled',
            actor,
          },
        });
      }
      this.store.updateRun(runId, { status: 'cancelled', finishedAt: now });
      events.push({
        runId,
        type: 'run.cancelled',
        payload: { runId, status: 'cancelled', actor, previousStatus },
      });
      audits.push({
        actor,
        action: 'run.cancelled',
        entityType: 'run',
        entityId: runId,
        detail: {
          previousStatus,
          cancelledTasks,
          cancelledApprovals,
        },
      });
      transitioned = true;
      return this.store.getRun(runId);
    });

    this.emitEvents(events);
    this.emitAudits(audits);
    if (transitioned) this.abortRunExecutions(runId, 'cancel');
    if (!updated) throw new NotFoundError(`Run not found: ${runId}`, { runId });
    return updated;
  }

  async approve(
    approvalId: string,
    actor: string,
    note?: string,
  ): Promise<{ approval: Approval; run: Run }> {
    const events: PendingEvent[] = [];
    const audits: AuditInput[] = [];

    const result = this.store.transaction(() => {
      const approval = this.store.getApproval(approvalId);
      if (!approval) {
        throw new NotFoundError(`Approval not found: ${approvalId}`, { approvalId });
      }
      if (approval.status !== 'pending') {
        throw new ConflictError(`Approval ${approvalId} is already ${approval.status}`, {
          approvalId,
          status: approval.status,
        });
      }
      const task = this.store.getTask(approval.taskId);
      if (!task) {
        throw new NotFoundError(`Task not found for approval ${approvalId}`, {
          approvalId,
          taskId: approval.taskId,
        });
      }
      const run = this.store.getRun(approval.runId);
      if (!run) {
        throw new NotFoundError(`Run not found: ${approval.runId}`, { runId: approval.runId });
      }
      if (isTerminalRun(run.status)) {
        throw new ConflictError(`Run ${run.id} is already ${run.status}`, {
          runId: run.id,
          status: run.status,
        });
      }
      if (task.status !== 'waiting_approval') {
        throw new ConflictError(`Task "${task.key}" is not waiting for approval`, {
          taskId: task.id,
          status: task.status,
        });
      }

      const now = new Date().toISOString();
      const updatedApproval = this.store.updateApproval(approvalId, {
        status: 'approved',
        decidedAt: now,
        decidedBy: actor,
        note: note ?? null,
      });
      if (!updatedApproval) throw new Error(`Failed to update approval ${approvalId}`);
      this.store.updateTask(task.id, {
        status: 'pending',
        approvedAt: now,
        nextRunAt: null,
        finishedAt: null,
      });

      events.push({
        runId: run.id,
        type: 'approval.decided',
        payload: {
          runId: run.id,
          approvalId,
          taskId: task.id,
          taskKey: task.key,
          status: 'approved',
          actor,
          note: note ?? null,
        },
      });
      events.push({
        runId: run.id,
        type: 'task.queued',
        payload: { runId: run.id, taskId: task.id, taskKey: task.key, status: 'pending' },
      });
      audits.push({
        actor,
        action: 'approval.approved',
        entityType: 'approval',
        entityId: approvalId,
        detail: { runId: run.id, taskId: task.id, taskKey: task.key, note: note ?? null },
      });
      this.recomputeRunInTx(run.id, events, audits);
      const updatedRun = this.store.getRun(run.id);
      if (!updatedRun) throw new Error(`Failed to load run ${run.id}`);
      return { approval: updatedApproval, run: updatedRun };
    });

    this.emitEvents(events);
    this.emitAudits(audits);
    return result;
  }

  async reject(
    approvalId: string,
    actor: string,
    note?: string,
  ): Promise<{ approval: Approval; run: Run }> {
    const events: PendingEvent[] = [];
    const audits: AuditInput[] = [];

    const result = this.store.transaction(() => {
      const approval = this.store.getApproval(approvalId);
      if (!approval) {
        throw new NotFoundError(`Approval not found: ${approvalId}`, { approvalId });
      }
      if (approval.status !== 'pending') {
        throw new ConflictError(`Approval ${approvalId} is already ${approval.status}`, {
          approvalId,
          status: approval.status,
        });
      }
      const task = this.store.getTask(approval.taskId);
      if (!task) {
        throw new NotFoundError(`Task not found for approval ${approvalId}`, {
          approvalId,
          taskId: approval.taskId,
        });
      }
      const run = this.store.getRun(approval.runId);
      if (!run) {
        throw new NotFoundError(`Run not found: ${approval.runId}`, { runId: approval.runId });
      }
      if (isTerminalRun(run.status)) {
        throw new ConflictError(`Run ${run.id} is already ${run.status}`, {
          runId: run.id,
          status: run.status,
        });
      }

      const now = new Date().toISOString();
      const updatedApproval = this.store.updateApproval(approvalId, {
        status: 'rejected',
        decidedAt: now,
        decidedBy: actor,
        note: note ?? null,
      });
      if (!updatedApproval) throw new Error(`Failed to update approval ${approvalId}`);
      this.store.updateTask(task.id, {
        status: 'failed',
        error: 'Approval rejected',
        finishedAt: now,
        workerId: null,
        leaseExpiresAt: null,
        nextRunAt: null,
      });

      events.push({
        runId: run.id,
        type: 'approval.decided',
        payload: {
          runId: run.id,
          approvalId,
          taskId: task.id,
          taskKey: task.key,
          status: 'rejected',
          actor,
          note: note ?? null,
        },
      });
      events.push({
        runId: run.id,
        type: 'task.failed',
        payload: {
          runId: run.id,
          taskId: task.id,
          taskKey: task.key,
          status: 'failed',
          error: 'Approval rejected',
        },
      });
      audits.push({
        actor,
        action: 'approval.rejected',
        entityType: 'approval',
        entityId: approvalId,
        detail: { runId: run.id, taskId: task.id, taskKey: task.key, note: note ?? null },
      });

      const runError = `Approval rejected for task "${task.key}"`;
      this.cascadeFailInTx(run.id, runError, actor, now, events, audits, {
        failingTaskId: task.id,
      });
      const updatedRun = this.store.getRun(run.id);
      if (!updatedRun) throw new Error(`Failed to load run ${run.id}`);
      return { approval: updatedApproval, run: updatedRun };
    });

    this.emitEvents(events);
    this.emitAudits(audits);
    this.abortRunExecutions(result.run.id, 'fail');
    const run = this.store.getRun(result.run.id);
    if (!run) throw new NotFoundError(`Run not found: ${result.run.id}`, { runId: result.run.id });
    return { approval: result.approval, run };
  }

  // ---------------------------------------------------------------------------
  // Tick phases
  // ---------------------------------------------------------------------------

  private recoverExpiredLeases(nowIso: string): void {
    const expired = this.store.listExpiredRunningTasks(nowIso);
    for (const candidate of expired) {
      const events: PendingEvent[] = [];
      const audits: AuditInput[] = [];
      let abortRunId: string | null = null;
      let abortedRunFail = false;

      const changed = this.store.transaction(() => {
        const nowMs = Date.now();
        const now = new Date(nowMs).toISOString();
        const task = this.store.getTask(candidate.id);
        if (!task || task.status !== 'running') return false;
        if (task.leaseExpiresAt !== null && task.leaseExpiresAt > now) return false;
        const run = this.store.getRun(task.runId);
        if (!run) return false;
        const attempt = this.store.getRunningAttemptForTask(task.id);
        const worker = task.workerId ?? 'unknown';

        if (attempt) {
          if (isTerminalRun(run.status)) {
            this.store.updateAttempt(attempt.id, {
              status: 'cancelled',
              finishedAt: now,
              durationMs: elapsedMs(attempt.startedAt, nowMs),
              error: `Lease expired while run ${run.status}`,
            });
            this.store.updateTask(task.id, {
              status: 'cancelled',
              finishedAt: now,
              workerId: null,
              leaseExpiresAt: null,
              nextRunAt: null,
            });
            events.push({
              runId: run.id,
              type: 'task.cancelled',
              payload: { runId: run.id, taskId: task.id, taskKey: task.key, status: 'cancelled' },
            });
            return true;
          }

          const leaseError = `Lease expired for attempt ${attempt.attemptNo} (worker ${worker})`;
          this.store.updateAttempt(attempt.id, {
            status: 'lease_expired',
            finishedAt: now,
            durationMs: elapsedMs(attempt.startedAt, nowMs),
            error: leaseError,
          });
          const leaseBudgetError = this.checkRunBudgets(run, nowMs, {
            forceMaxAttempts: true,
          });

          if (task.attempt < task.maxAttempts && !leaseBudgetError) {
            const nextRunAt = new Date(nowMs + retryDelayMs(task.backoffMs, task.attempt)).toISOString();
            this.store.updateTask(task.id, {
              status: 'pending',
              workerId: null,
              leaseExpiresAt: null,
              nextRunAt,
              error: leaseError,
            });
            events.push({
              runId: run.id,
              type: 'task.retrying',
              payload: {
                runId: run.id,
                taskId: task.id,
                taskKey: task.key,
                status: 'pending',
                attempt: attempt.attemptNo,
                maxAttempts: task.maxAttempts,
                nextRunAt,
                error: leaseError,
                reason: 'lease_expired',
              },
            });
            this.recomputeRunInTx(run.id, events, audits);
            return true;
          }

          const baseTaskError = `Attempt ${task.attempt}/${task.maxAttempts} failed: ${leaseError}`;
          const taskError = leaseBudgetError ?? baseTaskError;
          this.store.updateTask(task.id, {
            status: 'failed',
            error: taskError,
            exitCode: null,
            finishedAt: now,
            workerId: null,
            leaseExpiresAt: null,
            nextRunAt: null,
          });
          events.push({
            runId: run.id,
            type: 'task.failed',
            payload: {
              runId: run.id,
              taskId: task.id,
              taskKey: task.key,
              status: 'failed',
              error: taskError,
              attempt: attempt.attemptNo,
            },
          });
          this.cascadeFailInTx(
            run.id,
            leaseBudgetError ?? `Task "${task.key}" failed: ${leaseError}`,
            'system',
            now,
            events,
            audits,
            {
              failingTaskId: task.id,
            },
          );
          abortRunId = run.id;
          abortedRunFail = true;
          return true;
        }

        // Running task without a running attempt row (corrupt state): requeue or fail.
        if (isTerminalRun(run.status)) {
          this.store.updateTask(task.id, {
            status: 'cancelled',
            finishedAt: now,
            workerId: null,
            leaseExpiresAt: null,
            nextRunAt: null,
          });
          events.push({
            runId: run.id,
            type: 'task.cancelled',
            payload: { runId: run.id, taskId: task.id, taskKey: task.key, status: 'cancelled' },
          });
          return true;
        }
        const orphanBudgetError = this.checkRunBudgets(run, nowMs, {
          forceMaxAttempts: true,
        });
        if (task.attempt < task.maxAttempts && !orphanBudgetError) {
          const nextRunAt = new Date(
            nowMs + retryDelayMs(task.backoffMs, Math.max(1, task.attempt)),
          ).toISOString();
          this.store.updateTask(task.id, {
            status: 'pending',
            workerId: null,
            leaseExpiresAt: null,
            nextRunAt,
            error: 'Lease expired',
          });
          events.push({
            runId: run.id,
            type: 'task.retrying',
            payload: {
              runId: run.id,
              taskId: task.id,
              taskKey: task.key,
              status: 'pending',
              attempt: task.attempt,
              maxAttempts: task.maxAttempts,
              nextRunAt,
              error: 'Lease expired',
              reason: 'lease_expired',
            },
          });
          this.recomputeRunInTx(run.id, events, audits);
          return true;
        }
        const taskError = orphanBudgetError ?? 'Lease expired';
        this.store.updateTask(task.id, {
          status: 'failed',
          error: taskError,
          exitCode: null,
          finishedAt: now,
          workerId: null,
          leaseExpiresAt: null,
          nextRunAt: null,
        });
        events.push({
          runId: run.id,
          type: 'task.failed',
          payload: {
            runId: run.id,
            taskId: task.id,
            taskKey: task.key,
            status: 'failed',
            error: taskError,
            attempt: task.attempt,
          },
        });
        this.cascadeFailInTx(
          run.id,
          orphanBudgetError ?? `Task "${task.key}" failed: ${taskError}`,
          'system',
          now,
          events,
          audits,
          {
            failingTaskId: task.id,
          },
        );
        abortRunId = run.id;
        abortedRunFail = true;
        return true;
      });

      if (changed) {
        this.emitEvents(events);
        this.emitAudits(audits);
        if (abortRunId && abortedRunFail) this.abortRunExecutions(abortRunId, 'fail');
        this.abortExecutionForTask(candidate.id, 'lease_lost');
      }
    }
  }

  private enforceBudgetsAndReconcile(): void {
    const activeRuns = this.store.listActiveRuns();
    for (const run of activeRuns) {
      const fresh = this.store.getRun(run.id);
      if (!fresh || isTerminalRun(fresh.status)) continue;
      const budgetError = this.checkRunBudgets(fresh);
      if (budgetError) {
        this.failRunBudget(fresh, budgetError);
        continue;
      }
      const events: PendingEvent[] = [];
      const audits: AuditInput[] = [];
      this.store.transaction(() => {
        this.recomputeRunInTx(fresh.id, events, audits);
      });
      this.emitEvents(events);
      this.emitAudits(audits);
    }
  }

  private dispatchReady(): void {
    const activeRuns = this.store.listActiveRuns();
    for (const run of activeRuns) {
      const freshRun = this.store.getRun(run.id);
      if (!freshRun || isTerminalRun(freshRun.status)) continue;
      this.dispatchRun(freshRun);
    }
  }

  private dispatchRun(run: Run): void {
    const tasks = this.store.getTasks(run.id);
    const statusByKey = new Map<string, TaskStatus>();
    for (const task of tasks) statusByKey.set(task.key, task.status);
    let runningForRun = this.store.countRunningTasks(run.id);

    for (const task of tasks) {
      const runNow = this.store.getRun(run.id);
      if (!runNow || isTerminalRun(runNow.status)) return;

      const fresh = this.store.getTask(task.id);
      if (!fresh) continue;
      statusByKey.set(fresh.key, fresh.status);
      if (fresh.status !== 'pending') continue;

      let depsOk = true;
      let depBlocked = false;
      for (const dep of fresh.dependsOn) {
        const st = statusByKey.get(dep);
        if (st === 'failed' || st === 'cancelled') {
          depBlocked = true;
          break;
        }
        if (st !== 'succeeded') {
          depsOk = false;
          break;
        }
      }
      if (depBlocked) {
        this.cancelBlockedTask(fresh);
        statusByKey.set(fresh.key, 'cancelled');
        continue;
      }
      if (!depsOk) continue;

      if (fresh.nextRunAt !== null) {
        const due = Date.parse(fresh.nextRunAt);
        if (Number.isFinite(due) && due > Date.now()) continue;
      }

      // Approval gate: before the first attempt, create exactly one approval.
      if (fresh.approvalRequired && fresh.approvedAt === null && fresh.attempt === 0) {
        const existing = this.store.findApprovalByTaskId(fresh.id);
        if (!existing) {
          this.requestApproval(fresh);
          statusByKey.set(fresh.key, 'waiting_approval');
          continue;
        }
        if (existing.status === 'pending') {
          if (fresh.status === 'pending') {
            this.store.updateTask(fresh.id, { status: 'waiting_approval' });
            statusByKey.set(fresh.key, 'waiting_approval');
          }
          continue;
        }
        if (existing.status === 'approved') {
          if (fresh.approvedAt === null) {
            this.store.updateTask(fresh.id, {
              approvedAt: existing.decidedAt ?? new Date().toISOString(),
            });
          }
        } else {
          continue;
        }
      }

      // Budget: max total attempts across the run, checked before dispatch.
      const totals = this.store.getRunAttemptTotals(run.id);
      const maxTaskAttempts = runNow.budget.maxTaskAttempts;
      if (maxTaskAttempts !== undefined && totals.count >= maxTaskAttempts) {
        this.failRunBudget(runNow, `Run budget exceeded: maxTaskAttempts (${maxTaskAttempts})`);
        return;
      }

      if (runningForRun >= runNow.concurrency) continue;
      if (this.store.countRunningTasks() >= this.config.maxConcurrency) continue;

      const claimed = this.claimTask(runNow, fresh);
      if (!claimed) continue;
      statusByKey.set(fresh.key, 'running');
      runningForRun += 1;
      this.emitEvents([
        {
          runId: run.id,
          type: 'task.started',
          payload: {
            runId: run.id,
            taskId: claimed.task.id,
            taskKey: claimed.task.key,
            attempt: claimed.attempt.attemptNo,
            attemptId: claimed.attempt.id,
            workerId: this.config.instanceId,
          },
        },
      ]);
      this.beginExecution(claimed.run, claimed.task, claimed.attempt, claimed.attempt.attemptNo);
    }

    const events: PendingEvent[] = [];
    const audits: AuditInput[] = [];
    this.store.transaction(() => {
      this.recomputeRunInTx(run.id, events, audits);
    });
    this.emitEvents(events);
    this.emitAudits(audits);
  }

  private requestApproval(task: Task): void {
    const events: PendingEvent[] = [];
    const audits: AuditInput[] = [];
    const created = this.store.transaction(() => {
      const fresh = this.store.getTask(task.id);
      if (!fresh || fresh.status !== 'pending') return false;
      if (this.store.findApprovalByTaskId(fresh.id)) return false;
      const now = new Date().toISOString();
      const reason = `Task "${fresh.key}" requires approval before execution`;
      const approval: Approval = {
        id: randomUUID(),
        runId: fresh.runId,
        taskId: fresh.id,
        taskKey: fresh.key,
        reason,
        status: 'pending',
        requestedAt: now,
        decidedAt: null,
        decidedBy: null,
        note: null,
      };
      this.store.insertApproval(approval);
      this.store.updateTask(fresh.id, { status: 'waiting_approval' });
      events.push({
        runId: fresh.runId,
        type: 'approval.requested',
        payload: {
          runId: fresh.runId,
          approvalId: approval.id,
          taskId: fresh.id,
          taskKey: fresh.key,
          reason,
        },
      });
      events.push({
        runId: fresh.runId,
        type: 'task.waiting_approval',
        payload: {
          runId: fresh.runId,
          taskId: fresh.id,
          taskKey: fresh.key,
          status: 'waiting_approval',
          approvalId: approval.id,
        },
      });
      this.recomputeRunInTx(fresh.runId, events, audits);
      return true;
    });
    if (created) {
      this.emitEvents(events);
      this.emitAudits(audits);
    }
  }

  private cancelBlockedTask(task: Task): void {
    const events: PendingEvent[] = [];
    const audits: AuditInput[] = [];
    const changed = this.store.transaction(() => {
      const fresh = this.store.getTask(task.id);
      if (!fresh || fresh.status !== 'pending') return false;
      const now = new Date().toISOString();
      this.store.updateTask(fresh.id, {
        status: 'cancelled',
        finishedAt: now,
        workerId: null,
        leaseExpiresAt: null,
        nextRunAt: null,
      });
      events.push({
        runId: fresh.runId,
        type: 'task.cancelled',
        payload: { runId: fresh.runId, taskId: fresh.id, taskKey: fresh.key, status: 'cancelled' },
      });
      return true;
    });
    if (changed) {
      this.emitEvents(events);
      this.emitAudits(audits);
    }
  }

  private claimTask(
    run: Run,
    candidate: Task,
  ): { run: Run; task: Task; attempt: Attempt } | null {
    return this.store.transaction(() => {
      const freshRun = this.store.getRun(run.id);
      if (!freshRun || isTerminalRun(freshRun.status)) return null;
      const freshTask = this.store.getTask(candidate.id);
      if (!freshTask || freshTask.status !== 'pending') return null;

      const tasks = this.store.getTasks(run.id);
      const statusByKey = new Map<string, TaskStatus>();
      for (const t of tasks) statusByKey.set(t.key, t.status);
      for (const dep of freshTask.dependsOn) {
        if (statusByKey.get(dep) !== 'succeeded') return null;
      }
      if (freshTask.nextRunAt !== null) {
        const due = Date.parse(freshTask.nextRunAt);
        if (Number.isFinite(due) && due > Date.now()) return null;
      }
      if (freshTask.approvalRequired && freshTask.approvedAt === null && freshTask.attempt === 0) {
        return null;
      }
      const maxTaskAttempts = freshRun.budget.maxTaskAttempts;
      if (maxTaskAttempts !== undefined) {
        const totals = this.store.getRunAttemptTotals(run.id);
        if (totals.count >= maxTaskAttempts) return null;
      }
      if (this.store.countRunningTasks(run.id) >= freshRun.concurrency) return null;
      if (this.store.countRunningTasks() >= this.config.maxConcurrency) return null;

      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      // Attempt row numbers are monotonic per task (MAX(attempt_no) + 1), while
      // task.attempt counts consumed retry budget. They are equal in normal runs,
      // and diverge only after a graceful stop leaves a cancelled attempt row.
      const attemptNo = this.store.getMaxAttemptNoForTask(freshTask.id) + 1;
      const consumedAttempt = freshTask.attempt + 1;
      const attempt: Attempt = {
        id: randomUUID(),
        runId: freshTask.runId,
        taskId: freshTask.id,
        taskKey: freshTask.key,
        attemptNo,
        status: 'running',
        workerId: this.config.instanceId,
        exitCode: null,
        stdout: '',
        stderr: '',
        error: null,
        costUsd: null,
        tokens: null,
        startedAt: now,
        finishedAt: null,
        durationMs: null,
      };
      this.store.insertAttempt(attempt);
      const updatedTask = this.store.updateTask(freshTask.id, {
        status: 'running',
        attempt: consumedAttempt,
        workerId: this.config.instanceId,
        leaseExpiresAt: new Date(nowMs + this.config.leaseMs).toISOString(),
        startedAt: freshTask.startedAt ?? now,
        nextRunAt: null,
        exitCode: null,
        error: null,
        finishedAt: null,
      });
      if (!updatedTask) return null;
      return { run: freshRun, task: updatedTask, attempt };
    });
  }

  // ---------------------------------------------------------------------------
  // Execution
  // ---------------------------------------------------------------------------

  private beginExecution(run: Run, task: Task, attempt: Attempt, attemptNo: number): void {
    const controller = new AbortController();
    const exec: ActiveExecution = {
      taskId: task.id,
      runId: run.id,
      attemptId: attempt.id,
      attemptNo,
      controller,
      done: Promise.resolve(),
      timeoutTimer: null,
      heartbeatTimer: null,
      timedOut: false,
      cancelRequested: false,
      stopRequested: false,
      abortReason: null,
      detached: false,
    };
    this.active.set(attempt.id, exec);

    let context: TaskExecutionContext;
    try {
      const cwd = resolveWorkspaceDir(this.config.workspaceRoot, task.command.cwd ?? '.');
      const env = buildSafeEnv(task.command.env ?? {});
      context = {
        run,
        task,
        attemptId: attempt.id,
        cwd,
        env,
        timeoutMs: task.timeoutMs,
        signal: controller.signal,
      };
    } catch (err) {
      exec.done = Promise.resolve()
        .then(() => this.finalizeOutcome(exec, { kind: 'error', error: err }))
        .catch((finalizeErr) => {
          this.logger.error('finalize outcome failed', finalizeErr);
        })
        .finally(() => {
          this.clearExecutionTimers(exec);
          this.active.delete(attempt.id);
        });
      return;
    }

    let timeoutReject: ((err: Error) => void) | null = null;
    let timeoutRejected = false;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeoutReject = reject;
    });
    timeoutPromise.catch(() => {
      // the race handles rejections; avoid unhandled rejections
    });

    if (Number.isFinite(task.timeoutMs) && task.timeoutMs > 0) {
      exec.timeoutTimer = setTimeout(() => {
        if (exec.detached) return;
        exec.timedOut = true;
        if (exec.abortReason === null) exec.abortReason = 'timeout';
        const err = new Error(`Task "${task.key}" timed out after ${task.timeoutMs}ms`);
        if (timeoutReject && !timeoutRejected) {
          timeoutRejected = true;
          timeoutReject(err);
        }
        try {
          controller.abort(err);
        } catch {
          // ignore
        }
      }, task.timeoutMs);
    }

    exec.heartbeatTimer = setInterval(
      () => {
        if (exec.detached) return;
        try {
          const leaseExpiresAt = new Date(Date.now() + this.config.leaseMs).toISOString();
          const ok = this.store.heartbeatLease(
            exec.taskId,
            exec.attemptId,
            this.config.instanceId,
            leaseExpiresAt,
          );
          if (!ok) {
            if (exec.abortReason === null) exec.abortReason = 'lease_lost';
            if (!controller.signal.aborted) {
              try {
                controller.abort(new Error('Lease lost'));
              } catch {
                // ignore
              }
            }
          }
        } catch (err) {
          this.logger.warn('heartbeat failed', err);
        }
      },
      Math.max(1, Math.floor(this.config.heartbeatMs)),
    );

    const adapterPromise = Promise.resolve().then(() => this.adapter.execute(context));
    adapterPromise.catch(() => {
      // late / timeout-abandoned adapter rejections are ignored
    });

    exec.done = (async () => {
      let outcome: ExecutionOutcome;
      try {
        const raced = await Promise.race([
          adapterPromise.then((result): ExecutionOutcome => ({ kind: 'result', result })),
          timeoutPromise,
        ]);
        outcome = raced;
      } catch (err) {
        if (exec.timedOut) {
          outcome = {
            kind: 'timeout',
            error: err instanceof Error ? err : new Error(String(err)),
          };
        } else {
          outcome = { kind: 'error', error: err };
        }
      }
      try {
        await this.finalizeOutcome(exec, outcome);
      } catch (err) {
        this.logger.error('finalize outcome failed', err);
      } finally {
        this.clearExecutionTimers(exec);
        this.active.delete(attempt.id);
      }
    })();
  }

  private clearExecutionTimers(exec: ActiveExecution): void {
    if (exec.timeoutTimer) {
      clearTimeout(exec.timeoutTimer);
      exec.timeoutTimer = null;
    }
    if (exec.heartbeatTimer) {
      clearInterval(exec.heartbeatTimer);
      exec.heartbeatTimer = null;
    }
  }

  private async finalizeOutcome(exec: ActiveExecution, outcome: ExecutionOutcome): Promise<void> {
    const events: PendingEvent[] = [];
    const audits: AuditInput[] = [];
    let abortRunId: string | null = null;

    this.store.transaction(() => {
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const run = this.store.getRun(exec.runId);
      const task = this.store.getTask(exec.taskId);
      const attempt = this.store.getAttempt(exec.attemptId);
      if (!run || !task || !attempt) return;

      const ours =
        task.workerId === this.config.instanceId && attempt.workerId === this.config.instanceId;

      // Terminal run states are immutable: late adapter results must never flip them.
      if (isTerminalRun(run.status)) {
        if (task.status === 'running' && ours) {
          this.store.updateAttempt(attempt.id, {
            status: 'cancelled',
            finishedAt: now,
            durationMs: elapsedMs(attempt.startedAt, nowMs),
            error: attempt.error ?? `Run ${run.status}`,
          });
          this.store.updateTask(task.id, {
            status: 'cancelled',
            finishedAt: now,
            workerId: null,
            leaseExpiresAt: null,
            nextRunAt: null,
          });
          events.push({
            runId: run.id,
            type: 'task.cancelled',
            payload: { runId: run.id, taskId: task.id, taskKey: task.key, status: 'cancelled' },
          });
        } else if (attempt.status === 'running' && ours) {
          this.store.updateAttempt(attempt.id, {
            status: 'cancelled',
            finishedAt: now,
            durationMs: elapsedMs(attempt.startedAt, nowMs),
            error: `Run ${run.status}`,
          });
        }
        return;
      }

      // Graceful orchestrator shutdown: requeue the task without consuming the attempt.
      if (exec.stopRequested && task.status === 'running' && ours) {
        const restoredAttempt = Math.max(0, task.attempt - 1);
        this.store.updateAttempt(attempt.id, {
          status: 'cancelled',
          finishedAt: now,
          durationMs: elapsedMs(attempt.startedAt, nowMs),
          error: 'Orchestrator stopped',
        });
        this.store.updateTask(task.id, {
          status: 'pending',
          attempt: restoredAttempt,
          workerId: null,
          leaseExpiresAt: null,
          nextRunAt: null,
          startedAt: restoredAttempt === 0 ? null : task.startedAt,
          error: null,
        });
        this.recomputeRunInTx(run.id, events, audits);
        return;
      }

      // Late result for a task that is no longer ours/running: ignore.
      if (task.status !== 'running' || !ours || attempt.status !== 'running') {
        return;
      }

      let kind: 'success' | 'failed' | 'timed_out' = 'failed';
      let exitCode: number | null = null;
      let stdout = '';
      let stderr = '';
      let costUsd: number | null = null;
      let tokens: number | null = null;
      let errorMsg = '';

      if (outcome.kind === 'result') {
        const result = outcome.result;
        const rawExit = Number(result?.exitCode ?? 0);
        exitCode = Number.isFinite(rawExit) ? Math.trunc(rawExit) : 0;
        stdout = typeof result?.stdout === 'string' ? result.stdout : '';
        stderr = typeof result?.stderr === 'string' ? result.stderr : '';
        if (typeof result?.costUsd === 'number' && Number.isFinite(result.costUsd)) {
          costUsd = result.costUsd;
        }
        if (typeof result?.tokens === 'number' && Number.isFinite(result.tokens)) {
          tokens = Math.trunc(result.tokens);
        }
        if (exec.timedOut) {
          kind = 'timed_out';
          errorMsg = `Task "${task.key}" timed out after ${task.timeoutMs}ms`;
        } else if (exitCode === 0) {
          kind = 'success';
        } else {
          kind = 'failed';
          errorMsg = `Command exited with code ${exitCode}`;
        }
      } else if (outcome.kind === 'timeout') {
        kind = 'timed_out';
        errorMsg = errorMessageOf(outcome.error);
        if (!/timed out/i.test(errorMsg)) {
          errorMsg = `Task "${task.key}" timed out after ${task.timeoutMs}ms`;
        }
        stdout = extractAttachedOutput(outcome.error, 'stdout') ?? '';
        stderr = extractAttachedOutput(outcome.error, 'stderr') ?? '';
      } else {
        const err = outcome.error;
        const rawMessage = errorMessageOf(err);
        stdout = extractAttachedOutput(err, 'stdout') ?? '';
        stderr = extractAttachedOutput(err, 'stderr') ?? '';
        if (exec.timedOut || exec.abortReason === 'timeout' || /timed out/i.test(rawMessage)) {
          kind = 'timed_out';
          errorMsg = /timed out/i.test(rawMessage)
            ? rawMessage
            : `Task "${task.key}" timed out after ${task.timeoutMs}ms`;
        } else {
          kind = 'failed';
          errorMsg = rawMessage;
        }
      }

      const safeError = kind === 'success' ? '' : redactString(errorMsg || 'Adapter failed');
      const attemptStatus: AttemptStatus =
        kind === 'success' ? 'succeeded' : kind === 'timed_out' ? 'timed_out' : 'failed';

      this.store.updateAttempt(attempt.id, {
        status: attemptStatus,
        exitCode: kind === 'success' ? exitCode : exitCode,
        stdout,
        stderr,
        error: kind === 'success' ? null : safeError,
        costUsd,
        tokens,
        finishedAt: now,
        durationMs: elapsedMs(attempt.startedAt, nowMs),
      });

      if (kind === 'success') {
        this.store.updateTask(task.id, {
          status: 'succeeded',
          exitCode,
          error: null,
          finishedAt: now,
          workerId: null,
          leaseExpiresAt: null,
          nextRunAt: null,
        });
        events.push({
          runId: run.id,
          type: 'task.succeeded',
          payload: {
            runId: run.id,
            taskId: task.id,
            taskKey: task.key,
            status: 'succeeded',
            exitCode,
            attempt: attempt.attemptNo,
          },
        });
      } else {
        const freshRunForFailure = this.store.getRun(run.id);
        const budgetErrorOnFailure =
          freshRunForFailure && !isTerminalRun(freshRunForFailure.status)
            ? this.checkRunBudgets(freshRunForFailure, nowMs, { forceMaxAttempts: true })
            : null;

        if (budgetErrorOnFailure) {
          // Budget exhausted (maxTaskAttempts/cost/duration): fail immediately,
          // do not schedule a retry or leave the task pending.
          this.store.updateTask(task.id, {
            status: 'failed',
            error: safeError,
            exitCode,
            finishedAt: now,
            workerId: null,
            leaseExpiresAt: null,
            nextRunAt: null,
          });
          events.push({
            runId: run.id,
            type: 'task.failed',
            payload: {
              runId: run.id,
              taskId: task.id,
              taskKey: task.key,
              status: 'failed',
              error: safeError,
              attempt: attempt.attemptNo,
              exitCode,
            },
          });
          this.cascadeFailInTx(run.id, budgetErrorOnFailure, 'system', now, events, audits, {
            failingTaskId: task.id,
          });
          abortRunId = run.id;
          return;
        }

        if (task.attempt < task.maxAttempts) {
          const delay = retryDelayMs(task.backoffMs, task.attempt);
          const nextRunAt = new Date(nowMs + delay).toISOString();
          this.store.updateTask(task.id, {
            status: 'pending',
            workerId: null,
            leaseExpiresAt: null,
            nextRunAt,
            error: safeError,
            exitCode,
          });
          events.push({
            runId: run.id,
            type: 'task.retrying',
            payload: {
              runId: run.id,
              taskId: task.id,
              taskKey: task.key,
              status: 'pending',
              attempt: attempt.attemptNo,
              maxAttempts: task.maxAttempts,
              nextRunAt,
              error: safeError,
            },
          });
        } else {
          this.store.updateTask(task.id, {
            status: 'failed',
            error: safeError,
            exitCode,
            finishedAt: now,
            workerId: null,
            leaseExpiresAt: null,
            nextRunAt: null,
          });
          events.push({
            runId: run.id,
            type: 'task.failed',
            payload: {
              runId: run.id,
              taskId: task.id,
              taskKey: task.key,
              status: 'failed',
              error: safeError,
              attempt: attempt.attemptNo,
              exitCode,
            },
          });
          const runError = `Task "${task.key}" failed: ${safeError}`;
          this.cascadeFailInTx(run.id, runError, 'system', now, events, audits, {
            failingTaskId: task.id,
          });
          abortRunId = run.id;
          return;
        }
      }

      const freshRun = this.store.getRun(run.id);
      if (freshRun && !isTerminalRun(freshRun.status)) {
        const budgetError = this.checkRunBudgets(freshRun, nowMs);
        if (budgetError) {
          this.cascadeFailInTx(freshRun.id, budgetError, 'system', now, events, audits, {});
          abortRunId = freshRun.id;
          return;
        }
        this.recomputeRunInTx(freshRun.id, events, audits);
      }
    });

    this.emitEvents(events);
    this.emitAudits(audits);
    if (abortRunId) this.abortRunExecutions(abortRunId, 'fail', exec.attemptId);
  }

  // ---------------------------------------------------------------------------
  // State transition helpers
  // ---------------------------------------------------------------------------

  private checkRunBudgets(
    run: Run,
    nowMs: number = Date.now(),
    opts: { forceMaxAttempts?: boolean } = {},
  ): string | null {
    const budget = run.budget ?? {};
    if (budget.maxDurationMs !== undefined) {
      const startedMs = Date.parse(run.startedAt ?? run.createdAt);
      if (Number.isFinite(startedMs) && nowMs - startedMs > budget.maxDurationMs) {
        return `Run budget exceeded: maxDurationMs (${budget.maxDurationMs}ms)`;
      }
    }
    if (budget.maxTaskAttempts !== undefined) {
      const tasks = this.store.getTasks(run.id);
      const allSucceeded = tasks.length > 0 && tasks.every((t) => t.status === 'succeeded');
      if (!allSucceeded) {
        // While attempts are only in flight and no other task is waiting for a
        // future attempt, let the final in-flight attempt finish so a run can
        // still succeed exactly at the budget limit (success precedence).
        const needsWork =
          opts.forceMaxAttempts === true ||
          tasks.some(
            (t) =>
              t.status === 'pending' ||
              t.status === 'waiting_approval' ||
              t.status === 'failed' ||
              t.status === 'cancelled',
          );
        if (needsWork) {
          const totals = this.store.getRunAttemptTotals(run.id);
          if (totals.count >= budget.maxTaskAttempts) {
            return `Run budget exceeded: maxTaskAttempts (${budget.maxTaskAttempts})`;
          }
        }
      }
    }
    if (budget.maxCostUsd !== undefined) {
      const totals = this.store.getRunAttemptTotals(run.id);
      if (totals.costUsd >= budget.maxCostUsd) {
        return `Run budget exceeded: maxCostUsd ($${budget.maxCostUsd})`;
      }
    }
    return null;
  }

  private failRunBudget(run: Run, error: string): void {
    const events: PendingEvent[] = [];
    const audits: AuditInput[] = [];
    let changed = false;
    const result = this.store.transaction(() => {
      const fresh = this.store.getRun(run.id);
      if (!fresh || isTerminalRun(fresh.status)) return null;
      const now = new Date().toISOString();
      this.cascadeFailInTx(fresh.id, error, 'system', now, events, audits, {});
      changed = true;
      return this.store.getRun(fresh.id);
    });
    if (changed) {
      this.emitEvents(events);
      this.emitAudits(audits);
      this.abortRunExecutions(run.id, 'fail');
    }
    void result;
  }

  private recomputeRunInTx(runId: string, events: PendingEvent[], audits: AuditInput[]): void {
    const run = this.store.getRun(runId);
    if (!run || isTerminalRun(run.status)) return;
    const tasks = this.store.getTasks(runId);
    const now = new Date().toISOString();

    const allSucceeded = tasks.length > 0 && tasks.every((t) => t.status === 'succeeded');
    if (allSucceeded) {
      this.store.updateRun(runId, { status: 'succeeded', finishedAt: now, error: null });
      events.push({
        runId,
        type: 'run.completed',
        payload: { runId, status: 'succeeded' },
      });
      audits.push({
        actor: 'system',
        action: 'run.completed',
        entityType: 'run',
        entityId: runId,
        detail: { status: 'succeeded', taskCount: tasks.length },
      });
      return;
    }

    const allTerminal =
      tasks.length > 0 &&
      tasks.every(
        (t) => t.status === 'succeeded' || t.status === 'failed' || t.status === 'cancelled',
      );
    if (allTerminal) {
      const failedTask = tasks.find((t) => t.status === 'failed');
      const error = failedTask
        ? `Task "${failedTask.key}" failed: ${failedTask.error ?? 'unknown error'}`
        : 'All tasks ended without succeeding';
      this.store.updateRun(runId, { status: 'failed', error, finishedAt: now });
      events.push({
        runId,
        type: 'run.completed',
        payload: { runId, status: 'failed', error },
      });
      audits.push({
        actor: 'system',
        action: 'run.completed',
        entityType: 'run',
        entityId: runId,
        detail: { status: 'failed', error },
      });
      return;
    }

    const hasRunning = tasks.some((t) => t.status === 'running');
    const hasWaiting = tasks.some((t) => t.status === 'waiting_approval');
    const newStatus: RunStatus = hasRunning ? 'running' : hasWaiting ? 'waiting_approval' : 'running';
    if (run.status !== newStatus) {
      this.store.updateRun(runId, { status: newStatus });
      events.push({
        runId,
        type: 'run.status',
        payload: { runId, status: newStatus, previousStatus: run.status },
      });
    }
  }

  private cascadeFailInTx(
    runId: string,
    rawError: string,
    actor: string,
    now: string,
    events: PendingEvent[],
    audits: AuditInput[],
    opts: { failingTaskId?: string },
  ): void {
    const run = this.store.getRun(runId);
    if (!run || isTerminalRun(run.status)) return;
    const error = redactString(rawError);
    const nowMs = Date.parse(now);
    const tasks = this.store.getTasks(runId);

    for (const task of tasks) {
      if (task.id === opts.failingTaskId) continue;
      if (
        task.status === 'pending' ||
        task.status === 'waiting_approval' ||
        task.status === 'running'
      ) {
        this.store.updateTask(task.id, {
          status: 'cancelled',
          finishedAt: now,
          workerId: null,
          leaseExpiresAt: null,
          nextRunAt: null,
        });
        if (task.status === 'running') {
          const runningAttempt = this.store.getRunningAttemptForTask(task.id);
          if (runningAttempt) {
            this.store.updateAttempt(runningAttempt.id, {
              status: 'cancelled',
              finishedAt: now,
              durationMs: elapsedMs(runningAttempt.startedAt, nowMs),
              error: 'Run failed',
            });
          }
        }
        events.push({
          runId,
          type: 'task.cancelled',
          payload: { runId, taskId: task.id, taskKey: task.key, status: 'cancelled' },
        });
      }
    }

    const pendingApprovals = this.store
      .listApprovalsForRun(runId)
      .filter((approval) => approval.status === 'pending');
    this.store.cancelPendingApprovalsForRun(runId, {
      at: now,
      by: actor,
      note: 'Run failed',
    });
    for (const approval of pendingApprovals) {
      events.push({
        runId,
        type: 'approval.decided',
        payload: {
          runId,
          approvalId: approval.id,
          taskId: approval.taskId,
          taskKey: approval.taskKey,
          status: 'cancelled',
          actor,
        },
      });
    }

    this.store.updateRun(runId, { status: 'failed', error, finishedAt: now });
    events.push({
      runId,
      type: 'run.completed',
      payload: { runId, status: 'failed', error },
    });
    audits.push({
      actor,
      action: 'run.completed',
      entityType: 'run',
      entityId: runId,
      detail: { status: 'failed', error },
    });
  }

  private emitEvents(events: PendingEvent[]): void {
    for (const ev of events) {
      try {
        this.store.appendEvent(ev.runId, ev.type, ev.payload);
      } catch (err) {
        this.logger.error('appendEvent failed', err);
      }
    }
  }

  private emitAudits(audits: AuditInput[]): void {
    for (const audit of audits) {
      try {
        this.store.appendAudit(audit);
      } catch (err) {
        this.logger.error('appendAudit failed', err);
      }
    }
  }

  private abortRunExecutions(
    runId: string,
    reason: 'cancel' | 'fail',
    excludeAttemptId?: string,
  ): void {
    for (const exec of [...this.active.values()]) {
      if (exec.runId !== runId) continue;
      if (excludeAttemptId && exec.attemptId === excludeAttemptId) continue;
      if (reason === 'cancel') {
        exec.cancelRequested = true;
        if (exec.abortReason === null) exec.abortReason = 'cancel';
        if (!exec.controller.signal.aborted) {
          try {
            exec.controller.abort(new Error('Run cancelled'));
          } catch {
            // ignore
          }
        }
      } else {
        if (exec.abortReason === null) exec.abortReason = 'fail';
        exec.detached = true;
        this.clearExecutionTimers(exec);
        this.active.delete(exec.attemptId);
        if (!exec.controller.signal.aborted) {
          try {
            exec.controller.abort(new Error('Run failed'));
          } catch {
            // ignore
          }
        }
      }
    }
  }

  private abortExecutionForTask(taskId: string, reason: AbortReason): void {
    for (const exec of [...this.active.values()]) {
      if (exec.taskId !== taskId) continue;
      if (exec.abortReason === null) exec.abortReason = reason;
      if (!exec.controller.signal.aborted) {
        try {
          exec.controller.abort(new Error(`Aborted: ${reason}`));
        } catch {
          // ignore
        }
      }
    }
  }
}
