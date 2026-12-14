/**
 * Shared contracts for AEO — Autonomous Engineering Orchestrator.
 * This file is the single source of truth for domain and API shapes.
 * Only erasable TypeScript syntax is allowed (Node.js runs these files natively).
 */

export type Role = 'admin' | 'operator' | 'viewer';

export type RunStatus =
  | 'running'
  | 'waiting_approval'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export type TaskStatus =
  | 'pending'
  | 'running'
  | 'waiting_approval'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

export type AttemptStatus =
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'cancelled'
  | 'lease_expired';

export interface CommandSpec {
  /** Executable name or path. Spawned without a shell. */
  command: string;
  /** Argument vector. Defaults to []. */
  args?: string[];
  /** Working directory relative to the orchestrator workspace root. Defaults to ".". */
  cwd?: string;
  /** Extra environment variables for the child process. */
  env?: Record<string, string>;
}

export interface TaskDefinition {
  /** Unique key inside the pipeline. */
  key: string;
  name?: string;
  description?: string;
  command: CommandSpec;
  /** Keys of tasks that must succeed before this task becomes ready. */
  dependsOn?: string[];
  /** Total attempts including the first one. 1..10, default 1. */
  maxAttempts?: number;
  /** Initial retry backoff in ms. Default 250. */
  backoffMs?: number;
  /** Per-attempt timeout in ms. Default 60000. */
  timeoutMs?: number;
  /** When true, an operator must approve before the first attempt starts. */
  approvalRequired?: boolean;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
}

export interface Budget {
  /** Maximum wall-clock duration of the run in ms. */
  maxDurationMs?: number;
  /** Maximum total task attempts across the run. */
  maxTaskAttempts?: number;
  /** Maximum cumulative adapter-reported cost in USD. */
  maxCostUsd?: number;
}

export interface PipelineDefinition {
  name: string;
  version?: string;
  description?: string;
  /** Maximum tasks of this run executing at once. 1..32, default 2. */
  concurrency?: number;
  budget?: Budget;
  tasks: TaskDefinition[];
  metadata?: Record<string, unknown>;
}

export interface TaskStatusCounts {
  pending: number;
  running: number;
  waiting_approval: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  total: number;
}

export interface Run {
  id: string;
  name: string;
  description: string | null;
  status: RunStatus;
  concurrency: number;
  budget: Budget;
  metadata: Record<string, unknown>;
  error: string | null;
  idempotencyKey: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  taskCounts?: TaskStatusCounts;
}

export interface Task {
  id: string;
  runId: string;
  key: string;
  name: string;
  description: string | null;
  command: CommandSpec;
  dependsOn: string[];
  status: TaskStatus;
  attempt: number;
  maxAttempts: number;
  backoffMs: number;
  timeoutMs: number;
  approvalRequired: boolean;
  idempotencyKey: string | null;
  nextRunAt: string | null;
  workerId: string | null;
  leaseExpiresAt: string | null;
  exitCode: number | null;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  approvedAt: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface Attempt {
  id: string;
  runId: string;
  taskId: string;
  taskKey: string;
  attemptNo: number;
  status: AttemptStatus;
  workerId: string | null;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error: string | null;
  costUsd: number | null;
  tokens: number | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
}

export interface Approval {
  id: string;
  runId: string;
  taskId: string;
  taskKey: string;
  reason: string;
  status: ApprovalStatus;
  requestedAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  note: string | null;
}

export interface AuditEvent {
  id: number;
  ts: string;
  actor: string;
  action: string;
  entityType: string;
  entityId: string;
  detail: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

export interface AuditInput {
  actor: string;
  action: string;
  entityType: string;
  entityId: string;
  detail?: Record<string, unknown>;
}

export interface AuditVerification {
  valid: boolean;
  count: number;
  brokenAt?: number;
  reason?: string;
}

export interface RunEvent {
  seq: number;
  runId: string;
  type: string;
  payload: Record<string, unknown>;
  ts: string;
}

export interface TaskResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  costUsd?: number;
  tokens?: number;
}

export interface TaskExecutionContext {
  run: Run;
  task: Task;
  attemptId: string;
  /** Absolute, validated working directory. */
  cwd: string;
  /** Environment for the child process (safe base + task overrides). */
  env: Record<string, string>;
  timeoutMs: number;
  signal: AbortSignal;
}

export interface WorkerAdapter {
  readonly name: string;
  execute(context: TaskExecutionContext): Promise<TaskResult>;
}

export interface CreateRunInput {
  pipeline: unknown;
  idempotencyKey?: string | null;
  actor?: string;
}

export interface RunDetail {
  run: Run;
  tasks: Task[];
  approvals: Approval[];
  attempts: Attempt[];
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

/** Exact task ids currently considered terminal. */
export const TERMINAL_TASK_STATUSES: readonly TaskStatus[] = [
  'succeeded',
  'failed',
  'cancelled',
];

/** Exact run ids currently considered terminal. */
export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = [
  'succeeded',
  'failed',
  'cancelled',
];
