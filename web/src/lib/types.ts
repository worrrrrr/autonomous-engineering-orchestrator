/**
 * Client-side domain types for the AEO dashboard.
 * Kept structurally compatible with src/shared/types.ts so the web build stays self-contained.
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
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface TaskDefinition {
  key: string;
  name?: string;
  description?: string;
  command: CommandSpec;
  dependsOn?: string[];
  maxAttempts?: number;
  backoffMs?: number;
  timeoutMs?: number;
  approvalRequired?: boolean;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
}

export interface Budget {
  maxDurationMs?: number;
  maxTaskAttempts?: number;
  maxCostUsd?: number;
}

export interface PipelineDefinition {
  name: string;
  version?: string;
  description?: string;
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

export interface RunDetail {
  run: Run;
  tasks: Task[];
  approvals: Approval[];
  attempts: Attempt[];
}

export interface Me {
  id: string;
  name: string;
  role: Role;
}

export type ToastKind = 'success' | 'error' | 'info';

export interface Toast {
  id: number;
  kind: ToastKind;
  message: string;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = ['succeeded', 'failed', 'cancelled'];
export const TERMINAL_TASK_STATUSES: readonly TaskStatus[] = ['succeeded', 'failed', 'cancelled'];

export function isTerminalRunStatus(status: RunStatus): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled';
}

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled';
}

export function computeTaskCounts(tasks: Task[]): TaskStatusCounts {
  const counts: TaskStatusCounts = {
    pending: 0,
    running: 0,
    waiting_approval: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    total: tasks.length,
  };
  for (const task of tasks) {
    counts[task.status] += 1;
  }
  return counts;
}
