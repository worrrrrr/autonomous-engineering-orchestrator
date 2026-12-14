import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  Approval,
  ApprovalStatus,
  Attempt,
  AuditEvent,
  AuditInput,
  Budget,
  CommandSpec,
  PipelineDefinition,
  Run,
  RunEvent,
  RunStatus,
  Task,
  TaskStatus,
  TaskStatusCounts,
} from '../shared/types.ts';
import { GENESIS_HASH, computeAuditHash, verifyAuditChain } from './audit.ts';
import { redactObject, redactString } from './redact.ts';

export interface StoreOptions {
  onEvent?: (event: RunEvent) => void;
}

type SqlValue = string | number | null;

const RUN_COLUMNS: Record<string, string> = {
  name: 'name',
  description: 'description',
  status: 'status',
  concurrency: 'concurrency',
  budget: 'budget_json',
  metadata: 'metadata_json',
  error: 'error',
  idempotencyKey: 'idempotency_key',
  createdAt: 'created_at',
  startedAt: 'started_at',
  finishedAt: 'finished_at',
};

const TASK_COLUMNS: Record<string, string> = {
  key: 'key',
  name: 'name',
  description: 'description',
  command: 'command_json',
  dependsOn: 'depends_on_json',
  status: 'status',
  attempt: 'attempt',
  maxAttempts: 'max_attempts',
  backoffMs: 'backoff_ms',
  timeoutMs: 'timeout_ms',
  approvalRequired: 'approval_required',
  idempotencyKey: 'idempotency_key',
  nextRunAt: 'next_run_at',
  workerId: 'worker_id',
  leaseExpiresAt: 'lease_expires_at',
  exitCode: 'exit_code',
  error: 'error',
  startedAt: 'started_at',
  finishedAt: 'finished_at',
  approvedAt: 'approved_at',
  metadata: 'metadata_json',
  createdAt: 'created_at',
};

const ATTEMPT_COLUMNS: Record<string, string> = {
  taskKey: 'task_key',
  attemptNo: 'attempt_no',
  status: 'status',
  workerId: 'worker_id',
  exitCode: 'exit_code',
  stdout: 'stdout',
  stderr: 'stderr',
  error: 'error',
  costUsd: 'cost_usd',
  tokens: 'tokens',
  startedAt: 'started_at',
  finishedAt: 'finished_at',
  durationMs: 'duration_ms',
};

const APPROVAL_COLUMNS: Record<string, string> = {
  reason: 'reason',
  status: 'status',
  requestedAt: 'requested_at',
  decidedAt: 'decided_at',
  decidedBy: 'decided_by',
  note: 'note',
};

const RUN_STATUSES: readonly RunStatus[] = ['running', 'waiting_approval', 'succeeded', 'failed', 'cancelled'];
const TASK_STATUSES: readonly TaskStatus[] = [
  'pending',
  'running',
  'waiting_approval',
  'succeeded',
  'failed',
  'cancelled',
];

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const n = Math.floor(value);
  if (n < 1) return 1;
  return Math.min(n, max);
}

function clampOffset(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

function isUniqueConstraintError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const withCode = err as Error & { errcode?: number; code?: string };
  return (
    withCode.errcode === 2067 ||
    withCode.errcode === 1555 ||
    /UNIQUE constraint failed/i.test(withCode.message)
  );
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL,
  concurrency INTEGER NOT NULL,
  budget_json TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  error TEXT,
  idempotency_key TEXT UNIQUE,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  definition_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  command_json TEXT NOT NULL,
  depends_on_json TEXT NOT NULL,
  status TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL,
  backoff_ms INTEGER NOT NULL,
  timeout_ms INTEGER NOT NULL,
  approval_required INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT,
  next_run_at TEXT,
  worker_id TEXT,
  lease_expires_at TEXT,
  exit_code INTEGER,
  error TEXT,
  started_at TEXT,
  finished_at TEXT,
  approved_at TEXT,
  metadata_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(run_id, key)
);
CREATE INDEX IF NOT EXISTS idx_tasks_run ON tasks(run_id);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  task_key TEXT NOT NULL,
  attempt_no INTEGER NOT NULL,
  status TEXT NOT NULL,
  worker_id TEXT,
  exit_code INTEGER,
  stdout TEXT NOT NULL DEFAULT '',
  stderr TEXT NOT NULL DEFAULT '',
  error TEXT,
  cost_usd REAL,
  tokens INTEGER,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  UNIQUE(task_id, attempt_no)
);
CREATE INDEX IF NOT EXISTS idx_attempts_run ON attempts(run_id, started_at);
CREATE INDEX IF NOT EXISTS idx_attempts_task ON attempts(task_id);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
  task_key TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_approvals_run ON approvals(run_id);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  ts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_run_seq ON events(run_id, seq);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);
`;

export class Store {
  private db: DatabaseSync;
  private closed = false;
  private txDepth = 0;
  private listeners = new Set<(event: RunEvent) => void>();

  constructor(dbPath: string, options: StoreOptions = {}) {
    if (typeof dbPath !== 'string' || dbPath.length === 0) {
      throw new Error('Store dbPath must be a non-empty string');
    }
    if (dbPath !== ':memory:') {
      const dir = path.dirname(path.resolve(dbPath));
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec('PRAGMA foreign_keys = ON');
      this.db.exec('PRAGMA busy_timeout = 5000');
      if (dbPath !== ':memory:') {
        this.db.exec('PRAGMA journal_mode = WAL');
        this.db.exec('PRAGMA synchronous = NORMAL');
      }
      this.db.exec(SCHEMA_SQL);
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // ignore
      }
      throw err;
    }
    if (options.onEvent) this.listeners.add(options.onEvent);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.listeners.clear();
    this.db.close();
  }

  /** Run `fn` inside a write transaction; nested calls join the outer transaction. */
  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      this.txDepth += 1;
      try {
        return fn();
      } finally {
        this.txDepth -= 1;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw err;
    } finally {
      this.txDepth = 0;
    }
  }

  // ---------------------------------------------------------------------------
  // Runs
  // ---------------------------------------------------------------------------

  createRunWithTasks(
    run: Run,
    tasks: Task[],
    definition?: PipelineDefinition,
  ): { run: Run; tasks: Task[]; created: boolean } {
    const definitionJson = JSON.stringify(
      definition !== undefined ? definition : buildDefinitionFromRun(run, tasks),
    );
    try {
      return this.transaction(() => {
        if (run.idempotencyKey) {
          const existing = this.getRunByIdempotencyKey(run.idempotencyKey);
          if (existing) {
            return { run: existing, tasks: this.getTasks(existing.id), created: false };
          }
        }
        this.insertRun(run, definitionJson);
        for (const task of tasks) this.insertTask(run.id, task);
        const storedRun = this.getRun(run.id);
        if (!storedRun) throw new Error(`Failed to load created run ${run.id}`);
        return { run: storedRun, tasks: this.getTasks(run.id), created: true };
      });
    } catch (err) {
      if (run.idempotencyKey && isUniqueConstraintError(err)) {
        const existing = this.getRunByIdempotencyKey(run.idempotencyKey);
        if (existing) {
          return { run: existing, tasks: this.getTasks(existing.id), created: false };
        }
      }
      throw err;
    }
  }

  private insertRun(run: Run, definitionJson: string): void {
    this.db
      .prepare(
        `INSERT INTO runs (id, name, description, status, concurrency, budget_json, metadata_json,
          error, idempotency_key, created_at, started_at, finished_at, definition_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        run.name,
        run.description ?? null,
        run.status,
        run.concurrency,
        JSON.stringify(run.budget ?? {}),
        JSON.stringify(run.metadata ?? {}),
        run.error ?? null,
        run.idempotencyKey ?? null,
        run.createdAt,
        run.startedAt ?? null,
        run.finishedAt ?? null,
        definitionJson,
      );
  }

  private insertTask(runId: string, task: Task): void {
    this.db
      .prepare(
        `INSERT INTO tasks (id, run_id, key, name, description, command_json, depends_on_json,
          status, attempt, max_attempts, backoff_ms, timeout_ms, approval_required, idempotency_key,
          next_run_at, worker_id, lease_expires_at, exit_code, error, started_at, finished_at,
          approved_at, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        task.id,
        runId,
        task.key,
        task.name,
        task.description ?? null,
        JSON.stringify(task.command ?? { command: '' }),
        JSON.stringify(task.dependsOn ?? []),
        task.status,
        task.attempt ?? 0,
        task.maxAttempts,
        task.backoffMs,
        task.timeoutMs,
        task.approvalRequired ? 1 : 0,
        task.idempotencyKey ?? null,
        task.nextRunAt ?? null,
        task.workerId ?? null,
        task.leaseExpiresAt ?? null,
        task.exitCode ?? null,
        task.error ?? null,
        task.startedAt ?? null,
        task.finishedAt ?? null,
        task.approvedAt ?? null,
        JSON.stringify(task.metadata ?? {}),
        task.createdAt,
      );
  }

  getRunByIdempotencyKey(key: string): Run | undefined {
    const row = this.db
      .prepare('SELECT * FROM runs WHERE idempotency_key = ? LIMIT 1')
      .get(key) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return this.withTaskCounts(this.mapRun(row));
  }

  getRun(id: string): Run | undefined {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    return this.withTaskCounts(this.mapRun(row));
  }

  listRuns(filter: { status?: RunStatus; limit?: number; offset?: number } = {}): Run[] {
    const limit = clampLimit(filter.limit, 50, 500);
    const offset = clampOffset(filter.offset);
    let rows: Record<string, unknown>[];
    if (filter.status !== undefined) {
      rows = this.db
        .prepare(
          'SELECT * FROM runs WHERE status = ? ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?',
        )
        .all(filter.status, limit, offset) as Record<string, unknown>[];
    } else {
      rows = this.db
        .prepare('SELECT * FROM runs ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?')
        .all(limit, offset) as Record<string, unknown>[];
    }
    return rows.map((row) => this.withTaskCounts(this.mapRun(row)));
  }

  /** Internal scheduler helper: active (non-terminal) runs oldest first. */
  listActiveRuns(): Run[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM runs WHERE status IN ('running', 'waiting_approval') ORDER BY created_at ASC, rowid ASC",
      )
      .all() as Record<string, unknown>[];
    return rows.map((row) => this.withTaskCounts(this.mapRun(row)));
  }

  private withTaskCounts(run: Run): Run {
    run.taskCounts = this.computeTaskCounts(run.id);
    return run;
  }

  private computeTaskCounts(runId: string): TaskStatusCounts {
    const counts: TaskStatusCounts = {
      pending: 0,
      running: 0,
      waiting_approval: 0,
      succeeded: 0,
      failed: 0,
      cancelled: 0,
      total: 0,
    };
    const rows = this.db
      .prepare('SELECT status, COUNT(*) AS count FROM tasks WHERE run_id = ? GROUP BY status')
      .all(runId) as Array<{ status: string; count: number }>;
    for (const row of rows) {
      const status = row.status as TaskStatus;
      const count = Number(row.count);
      if (status in counts) {
        counts[status] = count;
      }
      counts.total += count;
    }
    return counts;
  }

  private mapRun(row: Record<string, unknown>): Run {
    return {
      id: String(row.id),
      name: String(row.name),
      description: asStringOrNull(row.description),
      status: String(row.status) as RunStatus,
      concurrency: Number(row.concurrency),
      budget: parseJson<Budget>(row.budget_json, {}),
      metadata: parseJson<Record<string, unknown>>(row.metadata_json, {}),
      error: asStringOrNull(row.error),
      idempotencyKey: asStringOrNull(row.idempotency_key),
      createdAt: String(row.created_at),
      startedAt: asStringOrNull(row.started_at),
      finishedAt: asStringOrNull(row.finished_at),
    };
  }

  // ---------------------------------------------------------------------------
  // Tasks
  // ---------------------------------------------------------------------------

  getTasks(runId: string): Task[] {
    // Stable order: insertion order (SQLite rowid).
    const rows = this.db
      .prepare('SELECT rowid AS _rowid, * FROM tasks WHERE run_id = ? ORDER BY rowid ASC')
      .all(runId) as Record<string, unknown>[];
    return rows.map((row) => this.mapTask(row));
  }

  getTask(taskId: string): Task | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapTask(row) : undefined;
  }

  listExpiredRunningTasks(nowIso: string): Task[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM tasks WHERE status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at <= ?) ORDER BY rowid ASC",
      )
      .all(nowIso) as Record<string, unknown>[];
    return rows.map((row) => this.mapTask(row));
  }

  countRunningTasks(runId?: string): number {
    if (runId !== undefined) {
      const row = this.db
        .prepare("SELECT COUNT(*) AS count FROM tasks WHERE status = 'running' AND run_id = ?")
        .get(runId) as { count: number } | undefined;
      return Number(row?.count ?? 0);
    }
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM tasks WHERE status = 'running'")
      .get() as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  heartbeatLease(
    taskId: string,
    attemptId: string,
    workerId: string,
    leaseExpiresAt: string,
  ): boolean {
    return this.transaction(() => {
      const attemptResult = this.db
        .prepare(
          "UPDATE attempts SET worker_id = worker_id WHERE id = ? AND status = 'running' AND worker_id = ?",
        )
        .run(attemptId, workerId);
      if (Number(attemptResult.changes) !== 1) return false;
      const taskResult = this.db
        .prepare(
          "UPDATE tasks SET lease_expires_at = ? WHERE id = ? AND status = 'running' AND worker_id = ?",
        )
        .run(leaseExpiresAt, taskId, workerId);
      return Number(taskResult.changes) === 1;
    });
  }

  private mapTask(row: Record<string, unknown>): Task {
    const rawCommand = parseJson<Partial<CommandSpec>>(row.command_json, { command: '' });
    const rawEnv = isRecord(rawCommand.env) ? rawCommand.env : {};
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawEnv)) {
      if (typeof value === 'string') env[key] = value;
    }
    const command: CommandSpec = {
      command: typeof rawCommand.command === 'string' ? rawCommand.command : '',
      args: Array.isArray(rawCommand.args) ? rawCommand.args.map((arg) => String(arg)) : [],
      cwd: typeof rawCommand.cwd === 'string' ? rawCommand.cwd : '.',
      env,
    };
    const rawDeps = parseJson<unknown>(row.depends_on_json, []);
    const dependsOn = Array.isArray(rawDeps) ? rawDeps.filter((d): d is string => typeof d === 'string') : [];
    return {
      id: String(row.id),
      runId: String(row.run_id),
      key: String(row.key),
      name: String(row.name),
      description: asStringOrNull(row.description),
      command,
      dependsOn,
      status: String(row.status) as TaskStatus,
      attempt: Number(row.attempt),
      maxAttempts: Number(row.max_attempts),
      backoffMs: Number(row.backoff_ms),
      timeoutMs: Number(row.timeout_ms),
      approvalRequired: Number(row.approval_required) === 1,
      idempotencyKey: asStringOrNull(row.idempotency_key),
      nextRunAt: asStringOrNull(row.next_run_at),
      workerId: asStringOrNull(row.worker_id),
      leaseExpiresAt: asStringOrNull(row.lease_expires_at),
      exitCode: asNumberOrNull(row.exit_code),
      error: asStringOrNull(row.error),
      startedAt: asStringOrNull(row.started_at),
      finishedAt: asStringOrNull(row.finished_at),
      approvedAt: asStringOrNull(row.approved_at),
      metadata: parseJson<Record<string, unknown>>(row.metadata_json, {}),
      createdAt: String(row.created_at),
    };
  }

  // ---------------------------------------------------------------------------
  // Attempts
  // ---------------------------------------------------------------------------

  listAttempts(runId: string, taskId?: string): Attempt[] {
    // Chronological order: oldest first.
    let rows: Record<string, unknown>[];
    if (taskId !== undefined) {
      rows = this.db
        .prepare(
          'SELECT * FROM attempts WHERE run_id = ? AND task_id = ? ORDER BY started_at ASC, rowid ASC',
        )
        .all(runId, taskId) as Record<string, unknown>[];
    } else {
      rows = this.db
        .prepare('SELECT * FROM attempts WHERE run_id = ? ORDER BY started_at ASC, rowid ASC')
        .all(runId) as Record<string, unknown>[];
    }
    return rows.map((row) => this.mapAttempt(row));
  }

  getAttempt(id: string): Attempt | undefined {
    const row = this.db.prepare('SELECT * FROM attempts WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapAttempt(row) : undefined;
  }

  getRunningAttemptForTask(taskId: string): Attempt | undefined {
    const row = this.db
      .prepare(
        "SELECT * FROM attempts WHERE task_id = ? AND status = 'running' ORDER BY attempt_no DESC, rowid DESC LIMIT 1",
      )
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? this.mapAttempt(row) : undefined;
  }

  /**
   * Next monotonic attempt row number for a task: MAX(attempt_no) + 1.
   * This is independent from task.attempt (which counts consumed retry budget),
   * so rejected/cancelled attempts from graceful shutdown never cause UNIQUE
   * collisions on (task_id, attempt_no).
   */
  getMaxAttemptNoForTask(taskId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(attempt_no), 0) AS max_no FROM attempts WHERE task_id = ?')
      .get(taskId) as { max_no: number } | undefined;
    return Number(row?.max_no ?? 0);
  }

  getRunAttemptTotals(runId: string): { count: number; costUsd: number } {
    // Attempts cancelled by graceful stop requeue do not consume attempt
    // budget (consistent with task.attempt being restored on stop).
    const row = this.db
      .prepare(
        `SELECT COUNT(CASE WHEN status != 'cancelled' THEN 1 END) AS count,
                COALESCE(SUM(cost_usd), 0) AS cost
           FROM attempts WHERE run_id = ?`,
      )
      .get(runId) as { count: number; cost: number } | undefined;
    return { count: Number(row?.count ?? 0), costUsd: Number(row?.cost ?? 0) };
  }

  insertAttempt(attempt: Attempt): Attempt {
    this.db
      .prepare(
        `INSERT INTO attempts (id, run_id, task_id, task_key, attempt_no, status, worker_id,
          exit_code, stdout, stderr, error, cost_usd, tokens, started_at, finished_at, duration_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        attempt.id,
        attempt.runId,
        attempt.taskId,
        attempt.taskKey,
        attempt.attemptNo,
        attempt.status,
        attempt.workerId ?? null,
        attempt.exitCode ?? null,
        attempt.stdout ?? '',
        attempt.stderr ?? '',
        attempt.error ?? null,
        attempt.costUsd ?? null,
        attempt.tokens ?? null,
        attempt.startedAt,
        attempt.finishedAt ?? null,
        attempt.durationMs ?? null,
      );
    return attempt;
  }

  private mapAttempt(row: Record<string, unknown>): Attempt {
    return {
      id: String(row.id),
      runId: String(row.run_id),
      taskId: String(row.task_id),
      taskKey: String(row.task_key),
      attemptNo: Number(row.attempt_no),
      status: String(row.status) as Attempt['status'],
      workerId: asStringOrNull(row.worker_id),
      exitCode: asNumberOrNull(row.exit_code),
      stdout: typeof row.stdout === 'string' ? row.stdout : '',
      stderr: typeof row.stderr === 'string' ? row.stderr : '',
      error: asStringOrNull(row.error),
      costUsd: asNumberOrNull(row.cost_usd),
      tokens: asNumberOrNull(row.tokens),
      startedAt: String(row.started_at),
      finishedAt: asStringOrNull(row.finished_at),
      durationMs: asNumberOrNull(row.duration_ms),
    };
  }

  // ---------------------------------------------------------------------------
  // Approvals
  // ---------------------------------------------------------------------------

  getApproval(id: string): Approval | undefined {
    const row = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapApproval(row) : undefined;
  }

  findApprovalByTaskId(taskId: string): Approval | undefined {
    const row = this.db.prepare('SELECT * FROM approvals WHERE task_id = ?').get(taskId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapApproval(row) : undefined;
  }

  listApprovals(
    filter: { status?: ApprovalStatus; runId?: string; limit?: number } = {},
  ): Approval[] {
    const limit = clampLimit(filter.limit, 100, 1000);
    const clauses: string[] = [];
    const params: SqlValue[] = [];
    if (filter.status !== undefined) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter.runId !== undefined) {
      clauses.push('run_id = ?');
      params.push(filter.runId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM approvals ${where} ORDER BY requested_at DESC, rowid DESC LIMIT ?`)
      .all(...params) as Record<string, unknown>[];
    return rows.map((row) => this.mapApproval(row));
  }

  /** Unbounded list of all approvals for one run, newest first. */
  listApprovalsForRun(runId: string): Approval[] {
    const rows = this.db
      .prepare('SELECT * FROM approvals WHERE run_id = ? ORDER BY requested_at DESC, rowid DESC')
      .all(runId) as Record<string, unknown>[];
    return rows.map((row) => this.mapApproval(row));
  }

  /**
   * Cancel every pending approval for a run in one statement (no page limit).
   * Returns the number of approvals updated.
   */
  cancelPendingApprovalsForRun(
    runId: string,
    opts: { at?: string; by?: string; note?: string } = {},
  ): number {
    return this.transaction(() => {
      const at = opts.at ?? new Date().toISOString();
      const by = opts.by ?? 'system';
      const note = opts.note ?? null;
      const result = this.db
        .prepare(
          `UPDATE approvals
              SET status = 'cancelled', decided_at = ?, decided_by = ?, note = ?
            WHERE run_id = ? AND status = 'pending'`,
        )
        .run(at, by, note, runId);
      return Number(result.changes);
    });
  }

  insertApproval(approval: Approval): Approval {
    this.db
      .prepare(
        `INSERT INTO approvals (id, run_id, task_id, task_key, reason, status, requested_at,
          decided_at, decided_by, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        approval.id,
        approval.runId,
        approval.taskId,
        approval.taskKey,
        approval.reason,
        approval.status,
        approval.requestedAt,
        approval.decidedAt ?? null,
        approval.decidedBy ?? null,
        approval.note ?? null,
      );
    return approval;
  }

  private mapApproval(row: Record<string, unknown>): Approval {
    return {
      id: String(row.id),
      runId: String(row.run_id),
      taskId: String(row.task_id),
      taskKey: String(row.task_key),
      reason: String(row.reason),
      status: String(row.status) as ApprovalStatus,
      requestedAt: String(row.requested_at),
      decidedAt: asStringOrNull(row.decided_at),
      decidedBy: asStringOrNull(row.decided_by),
      note: asStringOrNull(row.note),
    };
  }

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------

  listEvents(runId: string, afterSeq: number = 0, limit: number = 500): RunEvent[] {
    const lim = clampLimit(limit, 500, 2000);
    const after = Number.isFinite(afterSeq) ? Math.max(0, Math.floor(afterSeq)) : 0;
    const rows = this.db
      .prepare('SELECT * FROM events WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
      .all(runId, after, lim) as Record<string, unknown>[];
    return rows.map((row) => this.mapEvent(row));
  }

  appendEvent(runId: string, type: string, payload: Record<string, unknown>): RunEvent {
    const safePayload = redactObject(payload ?? {});
    const ts = new Date().toISOString();
    const result = this.db
      .prepare('INSERT INTO events (run_id, type, payload_json, ts) VALUES (?, ?, ?, ?)')
      .run(runId, type, JSON.stringify(safePayload), ts);
    const event: RunEvent = {
      seq: Number(result.lastInsertRowid),
      runId,
      type,
      payload: safePayload,
      ts,
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // listener exceptions must never break state transitions
      }
    }
    return event;
  }

  subscribe(listener: (event: RunEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private mapEvent(row: Record<string, unknown>): RunEvent {
    const rawPayload = parseJson<unknown>(row.payload_json, {});
    const payload = isRecord(rawPayload) ? rawPayload : {};
    return {
      seq: Number(row.seq),
      runId: String(row.run_id),
      type: String(row.type),
      payload,
      ts: String(row.ts),
    };
  }

  // ---------------------------------------------------------------------------
  // Audit
  // ---------------------------------------------------------------------------

  appendAudit(input: AuditInput): AuditEvent {
    const safeDetail = redactObject(input.detail ?? {});
    return this.transaction(() => {
      const last = this.db.prepare('SELECT hash FROM audit ORDER BY id DESC LIMIT 1').get() as
        | { hash: string }
        | undefined;
      const prevHash = last?.hash ?? GENESIS_HASH;
      const ts = new Date().toISOString();
      const entry = {
        ts,
        actor: redactString(input.actor),
        action: input.action,
        entityType: input.entityType,
        entityId: input.entityId,
        detail: safeDetail,
      };
      const hash = computeAuditHash(prevHash, entry);
      const result = this.db
        .prepare(
          `INSERT INTO audit (ts, actor, action, entity_type, entity_id, detail_json, prev_hash, hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          entry.ts,
          entry.actor,
          entry.action,
          entry.entityType,
          entry.entityId,
          JSON.stringify(entry.detail),
          prevHash,
          hash,
        );
      return {
        id: Number(result.lastInsertRowid),
        ts: entry.ts,
        actor: entry.actor,
        action: entry.action,
        entityType: entry.entityType,
        entityId: entry.entityId,
        detail: entry.detail,
        prevHash,
        hash,
      };
    });
  }

  listAudit(opts: { limit?: number; offset?: number; beforeId?: number } = {}): AuditEvent[] {
    const limit = clampLimit(opts.limit, 100, 1000);
    const offset = clampOffset(opts.offset);
    let rows: Record<string, unknown>[];
    if (opts.beforeId !== undefined && Number.isFinite(opts.beforeId)) {
      const beforeId = Math.floor(opts.beforeId);
      rows = this.db
        .prepare('SELECT * FROM audit WHERE id < ? ORDER BY id DESC LIMIT ? OFFSET ?')
        .all(beforeId, limit, offset) as Record<string, unknown>[];
    } else {
      rows = this.db
        .prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ? OFFSET ?')
        .all(limit, offset) as Record<string, unknown>[];
    }
    return rows.map((row) => this.mapAudit(row));
  }

  listAuditAscending(): AuditEvent[] {
    const rows = this.db.prepare('SELECT * FROM audit ORDER BY id ASC').all() as Record<
      string,
      unknown
    >[];
    return rows.map((row) => this.mapAudit(row));
  }

  countAudit(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM audit').get() as
      | { count: number }
      | undefined;
    return Number(row?.count ?? 0);
  }

  verifyAudit(): ReturnType<typeof verifyAuditChain> {
    return verifyAuditChain(this.listAuditAscending());
  }

  private mapAudit(row: Record<string, unknown>): AuditEvent {
    const rawDetail = parseJson<unknown>(row.detail_json, {});
    return {
      id: Number(row.id),
      ts: String(row.ts),
      actor: String(row.actor),
      action: String(row.action),
      entityType: String(row.entity_type),
      entityId: String(row.entity_id),
      detail: isRecord(rawDetail) ? rawDetail : {},
      prevHash: String(row.prev_hash),
      hash: String(row.hash),
    };
  }

  // ---------------------------------------------------------------------------
  // Stats
  // ---------------------------------------------------------------------------

  getStats(): {
    runsByStatus: Record<string, number>;
    tasksByStatus: Record<string, number>;
    attemptsTotal: number;
  } {
    const runsByStatus: Record<string, number> = {};
    for (const status of RUN_STATUSES) runsByStatus[status] = 0;
    const runRows = this.db
      .prepare('SELECT status, COUNT(*) AS count FROM runs GROUP BY status')
      .all() as Array<{ status: string; count: number }>;
    for (const row of runRows) runsByStatus[row.status] = Number(row.count);

    const tasksByStatus: Record<string, number> = {};
    for (const status of TASK_STATUSES) tasksByStatus[status] = 0;
    const taskRows = this.db
      .prepare('SELECT status, COUNT(*) AS count FROM tasks GROUP BY status')
      .all() as Array<{ status: string; count: number }>;
    for (const row of taskRows) tasksByStatus[row.status] = Number(row.count);

    const attemptRow = this.db.prepare('SELECT COUNT(*) AS count FROM attempts').get() as
      | { count: number }
      | undefined;
    return {
      runsByStatus,
      tasksByStatus,
      attemptsTotal: Number(attemptRow?.count ?? 0),
    };
  }

  // ---------------------------------------------------------------------------
  // Internal scheduler mutation helpers
  // ---------------------------------------------------------------------------

  updateRun(id: string, patch: Partial<Run>): Run | undefined {
    const ok = this.updateRow('runs', id, patch as Record<string, unknown>, RUN_COLUMNS, (key, value) => {
      if (key === 'budget' || key === 'metadata') return JSON.stringify(value ?? {});
      return value as SqlValue;
    });
    if (!ok) return undefined;
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRun(row) : undefined;
  }

  updateTask(id: string, patch: Partial<Task>): Task | undefined {
    const ok = this.updateRow(
      'tasks',
      id,
      patch as Record<string, unknown>,
      TASK_COLUMNS,
      (key, value) => {
        if (key === 'command' || key === 'metadata' || key === 'dependsOn') {
          return JSON.stringify(value ?? (key === 'dependsOn' ? [] : {}));
        }
        if (key === 'approvalRequired') return value ? 1 : 0;
        return value as SqlValue;
      },
    );
    if (!ok) return undefined;
    return this.getTask(id);
  }

  updateAttempt(id: string, patch: Partial<Attempt>): Attempt | undefined {
    const ok = this.updateRow(
      'attempts',
      id,
      patch as Record<string, unknown>,
      ATTEMPT_COLUMNS,
      (_key, value) => value as SqlValue,
    );
    if (!ok) return undefined;
    return this.getAttempt(id);
  }

  updateApproval(id: string, patch: Partial<Approval>): Approval | undefined {
    const ok = this.updateRow(
      'approvals',
      id,
      patch as Record<string, unknown>,
      APPROVAL_COLUMNS,
      (_key, value) => value as SqlValue,
    );
    if (!ok) return undefined;
    return this.getApproval(id);
  }

  private updateRow(
    table: string,
    id: string,
    patch: Record<string, unknown>,
    columns: Record<string, string>,
    serialize: (key: string, value: unknown) => SqlValue,
  ): boolean {
    const sets: string[] = [];
    const values: SqlValue[] = [];
    for (const [key, rawValue] of Object.entries(patch)) {
      if (rawValue === undefined) continue;
      const column = columns[key];
      if (!column) continue;
      sets.push(`${column} = ?`);
      values.push(serialize(key, rawValue));
    }
    if (sets.length === 0) return false;
    values.push(id);
    const result = this.db
      .prepare(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ?`)
      .run(...values);
    return Number(result.changes) > 0;
  }
}

function buildDefinitionFromRun(run: Run, tasks: Task[]): PipelineDefinition {
  const definition: PipelineDefinition = {
    name: run.name,
    concurrency: run.concurrency,
    budget: run.budget,
    metadata: run.metadata,
    tasks: tasks.map((task) => ({
      key: task.key,
      name: task.name,
      description: task.description ?? undefined,
      command: task.command,
      dependsOn: task.dependsOn,
      maxAttempts: task.maxAttempts,
      backoffMs: task.backoffMs,
      timeoutMs: task.timeoutMs,
      approvalRequired: task.approvalRequired,
      idempotencyKey: task.idempotencyKey ?? undefined,
      metadata: task.metadata,
    })),
  };
  if (run.description !== null) definition.description = run.description;
  return definition;
}
