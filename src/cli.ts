#!/usr/bin/env node
/**
 * AEO command-line interface (zero runtime dependencies).
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type {
  Approval,
  Attempt,
  AuditEvent,
  AuditVerification,
  Run,
  RunDetail,
} from './shared/types.ts';
import { startServer } from './server/app.ts';
import { createApiKey, ensureAdminKey, listApiKeys, revokeApiKey } from './server/auth.ts';

const VERSION_FALLBACK = '0.1.0';

const USAGE = `AEO - Autonomous Engineering Orchestrator

Usage:
  aeo serve [--port N] [--host H] [--data-dir D] [--workspace-root W]
  aeo run <pipeline.json> [--server URL] [--token KEY] [--watch|--no-watch] [--idempotency-key K]
  aeo status <run-id> [--json]
  aeo list [--status S] [--json]
  aeo approvals [--status pending]
  aeo approve <approval-id> [--note N]
  aeo reject <approval-id> [--note N]
  aeo attempts <run-id> <task-id-or-key>   (alias: logs)
  aeo cancel <run-id>
  aeo audit [--verify] [--json]
  aeo keys create --role <admin|operator|viewer> --name <name>
  aeo keys list
  aeo keys revoke <id-or-prefix>
  aeo version
  aeo help

Global options:
  --server URL      AEO server URL (env AEO_SERVER, default http://127.0.0.1:8787)
  --token KEY       API token (env AEO_TOKEN, default read from <data-dir>/admin.key)
  --data-dir DIR    Local data directory (env AEO_DATA_DIR, default ./data)
  -h, --help        Show this help
`;

class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

class CliError extends Error {
  exitCode: number;
  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

class UsageExit extends Error {}

interface ParsedArgs {
  flags: Record<string, string | boolean>;
  positionals: string[];
}

const VALUE_FLAGS = new Set([
  'server',
  'token',
  'data-dir',
  'port',
  'host',
  'workspace-root',
  'web-dir',
  'idempotency-key',
  'note',
  'status',
  'role',
  'name',
]);

const BOOL_FLAGS = new Set(['watch', 'no-watch', 'verify', 'json', 'help', 'version']);

const GLOBAL_FLAGS = new Set(['server', 'token', 'data-dir']);

const COMMAND_FLAGS: Record<string, Set<string>> = {
  serve: new Set(['port', 'host', 'workspace-root', 'web-dir']),
  run: new Set(['watch', 'no-watch', 'idempotency-key']),
  status: new Set(['json']),
  list: new Set(['status', 'json']),
  approvals: new Set(['status']),
  approve: new Set(['note']),
  reject: new Set(['note']),
  attempts: new Set(),
  logs: new Set(),
  cancel: new Set(),
  audit: new Set(['verify', 'json']),
  keys: new Set(),
  version: new Set(),
  help: new Set(),
};

function parseArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      if (!name) throw new UsageError('Invalid empty flag');
      if (BOOL_FLAGS.has(name)) {
        if (eq >= 0) {
          const raw = arg.slice(eq + 1).toLowerCase();
          if (raw === 'true' || raw === '1') flags[name] = true;
          else if (raw === 'false' || raw === '0') flags[name] = false;
          else throw new UsageError(`Invalid boolean value for --${name}: ${arg.slice(eq + 1)}`);
        } else {
          flags[name] = true;
        }
        continue;
      }
      if (VALUE_FLAGS.has(name)) {
        let value: string;
        if (eq >= 0) {
          value = arg.slice(eq + 1);
        } else {
          const next = argv[i + 1];
          if (next === undefined) throw new UsageError(`Missing value for --${name}`);
          value = next;
          i += 1;
        }
        flags[name] = value;
        continue;
      }
      throw new UsageError(`Unknown flag: --${name}`);
    }
    if (arg.startsWith('-') && arg.length > 1) {
      throw new UsageError(`Unknown flag: ${arg}`);
    }
    positionals.push(arg);
  }
  return { flags, positionals };
}

function flagString(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  return typeof value === 'string' ? value : undefined;
}

function flagBool(flags: Record<string, string | boolean>, name: string): boolean {
  return flags[name] === true;
}

function parseFlagInt(raw: string, flagName: string, min: number, max: number): number {
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new UsageError(`--${flagName} must be an integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new UsageError(`--${flagName} must be between ${min} and ${max}`);
  }
  return value;
}

function out(text: string): void {
  process.stdout.write(text);
}

function errOut(text: string): void {
  process.stderr.write(text);
}

function getVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version) return parsed.version;
  } catch {
    // fall through
  }
  return VERSION_FALLBACK;
}

function resolveDataDir(flags: Record<string, string | boolean>): string {
  const raw = flagString(flags, 'data-dir') ?? process.env.AEO_DATA_DIR ?? './data';
  return path.resolve(process.cwd(), raw);
}

function resolveServerUrl(flags: Record<string, string | boolean>): string {
  const raw = flagString(flags, 'server') ?? process.env.AEO_SERVER ?? 'http://127.0.0.1:8787';
  return raw.trim().replace(/\/+$/, '');
}

function resolveToken(flags: Record<string, string | boolean>, dataDir: string): string {
  const explicit = flagString(flags, 'token');
  if (explicit !== undefined && explicit.trim() !== '') return explicit.trim();
  const envToken = process.env.AEO_TOKEN;
  if (envToken && envToken.trim() !== '') return envToken.trim();
  const adminPath = path.join(dataDir, 'admin.key');
  if (!existsSync(adminPath)) {
    throw new CliError(
      `No API token found. Run "aeo serve" to create ${adminPath}, or pass --token / set AEO_TOKEN.`,
    );
  }
  const token = readFileSync(adminPath, 'utf8').trim();
  if (!token) {
    throw new CliError(`Admin key file is empty: ${adminPath}. Run "aeo serve" or pass --token.`);
  }
  return token;
}

interface ClientContext {
  serverUrl: string;
  token: string;
}

async function apiRequest<T>(
  ctx: ClientContext,
  method: string,
  apiPath: string,
  options: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<T> {
  const url = `${ctx.serverUrl}${apiPath}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${ctx.token}`,
    Accept: 'application/json',
    ...(options.headers ?? {}),
  };
  let bodyText: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    bodyText = JSON.stringify(options.body);
  }
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: bodyText,
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CliError(`Cannot reach AEO server at ${ctx.serverUrl}: ${msg}`);
  }
  let text: string;
  try {
    text = await response.text();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CliError(`Failed reading response from ${ctx.serverUrl}: ${msg}`);
  }
  let parsed: unknown = undefined;
  if (text.trim() !== '') {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
  }
  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    let code = '';
    if (parsed && typeof parsed === 'object') {
      const errBody = (parsed as { error?: { code?: unknown; message?: unknown } }).error;
      if (errBody && typeof errBody === 'object') {
        if (typeof errBody.code === 'string') code = errBody.code;
        if (typeof errBody.message === 'string' && errBody.message) message = errBody.message;
      }
    } else if (text.trim()) {
      message = text.trim().slice(0, 300);
    }
    const statusPart = `HTTP ${response.status}${code ? ` ${code}` : ''}`;
    let hint = '';
    if (response.status === 401) hint = ' Check --token or run "aeo serve".';
    throw new CliError(`Request failed (${statusPart}): ${message}.${hint}`);
  }
  if (parsed === undefined) {
    throw new CliError(`Server returned an invalid JSON response (HTTP ${response.status}).`);
  }
  return parsed as T;
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  if (max <= 3) return value.slice(0, max);
  return `${value.slice(0, max - 3)}...`;
}

function padEnd(value: string, width: number): string {
  return value.length >= width ? value : value + ' '.repeat(width - value.length);
}

function formatTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((h) => h.length);
  for (const row of rows) {
    for (let i = 0; i < headers.length; i += 1) {
      const cell = row[i] ?? '';
      if (cell.length > (widths[i] ?? 0)) widths[i] = cell.length;
    }
  }
  const formatRow = (cells: string[]): string => {
    const parts: string[] = [];
    for (let i = 0; i < headers.length; i += 1) {
      parts.push(padEnd(cells[i] ?? '', widths[i] ?? 0));
    }
    return parts.join('  ').replace(/\s+$/, '');
  };
  const lines = [formatRow(headers)];
  for (const row of rows) lines.push(formatRow(row));
  return lines.join('\n');
}

function shortId(id: string): string {
  return truncate(id, 14);
}

function indentBlock(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized) return '    (empty)\n';
  const lines = normalized.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines.map((line) => `    ${line}\n`).join('');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runTableRows(tasks: RunDetail['tasks']): string[][] {
  return tasks.map((t) => [
    truncate(t.key, 22),
    truncate(t.name, 26),
    t.status,
    `${t.attempt}/${t.maxAttempts}`,
    t.exitCode === null ? '-' : String(t.exitCode),
    truncate(t.error ?? '-', 44),
  ]);
}

const TASK_HEADERS = ['KEY', 'NAME', 'STATUS', 'ATTEMPT', 'EXIT', 'ERROR'];

function approvalTable(approvals: Approval[]): string {
  return formatTable(
    ['ID', 'STATUS', 'RUN', 'TASK', 'REASON', 'REQUESTED'],
    approvals.map((a) => [
      a.id,
      a.status,
      shortId(a.runId),
      truncate(a.taskKey, 20),
      truncate(a.reason, 42),
      a.requestedAt,
    ]),
  );
}

function printRunDetail(detail: RunDetail): void {
  const { run, tasks, approvals } = detail;
  out(`Run: ${run.id}\n`);
  out(`Name: ${run.name}\n`);
  out(`Status: ${run.status}\n`);
  out(`Created: ${run.createdAt}\n`);
  out(`Started: ${run.startedAt ?? '-'}\n`);
  out(`Finished: ${run.finishedAt ?? '-'}\n`);
  if (run.error) out(`Error: ${run.error}\n`);
  out(`Tasks (${tasks.length}):\n`);
  out(`${formatTable(TASK_HEADERS, runTableRows(tasks))}\n`);
  if (approvals.length) {
    out(`Approvals (${approvals.length}):\n`);
    out(`${approvalTable(approvals)}\n`);
  }
}

async function cmdServe(flags: Record<string, string | boolean>): Promise<number> {
  const dataDir = resolveDataDir(flags);
  const host = flagString(flags, 'host');
  const portRaw = flagString(flags, 'port');
  const port = portRaw !== undefined ? parseFlagInt(portRaw, 'port', 0, 65535) : undefined;
  const workspaceRoot = flagString(flags, 'workspace-root');
  const webDir = flagString(flags, 'web-dir');

  const admin = ensureAdminKey(dataDir);
  const started = await startServer({
    dataDir,
    ...(host !== undefined ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
    ...(webDir !== undefined ? { webDir } : {}),
  });

  const effectiveWorkspace = path.resolve(
    process.cwd(),
    workspaceRoot ?? process.env.AEO_WORKSPACE_ROOT ?? process.cwd(),
  );
  out(`AEO server URL: ${started.url}\n`);
  out(`Dashboard URL: ${started.url}/\n`);
  out(`Admin key file: ${admin.path}\n`);
  out(`Workspace root: ${effectiveWorkspace}\n`);

  let closing = false;
  await new Promise<void>((resolve) => {
    const shutdown = () => {
      if (closing) return;
      closing = true;
      started
        .close()
        .catch(() => undefined)
        .finally(() => resolve());
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
  return 0;
}

async function cmdRun(flags: Record<string, string | boolean>, positionals: string[]): Promise<number> {
  const pipelinePath = positionals[1] ?? '';
  const dataDir = resolveDataDir(flags);
  const ctx: ClientContext = {
    serverUrl: resolveServerUrl(flags),
    token: resolveToken(flags, dataDir),
  };

  let rawPipeline: string;
  try {
    rawPipeline = readFileSync(path.resolve(process.cwd(), pipelinePath), 'utf8');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CliError(`Cannot read pipeline file "${pipelinePath}": ${msg}`);
  }
  let pipeline: unknown;
  try {
    pipeline = JSON.parse(rawPipeline);
  } catch {
    throw new CliError(`Pipeline file "${pipelinePath}" is not valid JSON.`);
  }

  const idempotencyKey = flagString(flags, 'idempotency-key');
  const headers: Record<string, string> = {};
  if (idempotencyKey && idempotencyKey.trim()) headers['Idempotency-Key'] = idempotencyKey.trim();

  const submitted = await apiRequest<{ run: Run; replayed: boolean }>(ctx, 'POST', '/api/runs', {
    body: { pipeline },
    headers,
  });
  const runId = submitted.run.id;
  out(`Run ID: ${runId}\n`);
  out(`Status: ${submitted.run.status}\n`);
  if (submitted.replayed) out('Replayed: yes (existing run returned)\n');

  let watch = true;
  if ('watch' in flags) watch = Boolean(flags.watch);
  if ('no-watch' in flags) watch = !Boolean(flags['no-watch']);
  if (!watch) return 0;

  let lastSignature = '';
  let lastRunStatus = '';
  for (;;) {
    const detail = await apiRequest<RunDetail>(ctx, 'GET', `/api/runs/${encodeURIComponent(runId)}`);
    const taskSig = detail.tasks.map((t) => `${t.id}:${t.status}:${t.attempt}`).join('|');
    const sig = `${detail.run.status}|${taskSig}`;
    if (sig !== lastSignature) {
      if (detail.run.status !== lastRunStatus) {
        out(`Run status: ${detail.run.status}\n`);
        lastRunStatus = detail.run.status;
      }
      out(`${formatTable(TASK_HEADERS, runTableRows(detail.tasks))}\n`);
      lastSignature = sig;
    }
    const status = detail.run.status;
    if (status === 'waiting_approval') {
      const pending = detail.approvals.filter((a) => a.status === 'pending');
      out('Waiting for approval.\n');
      for (const approval of pending) {
        out(`Approval ID: ${approval.id}\n`);
        out(`  Task: ${approval.taskKey} - ${approval.reason}\n`);
        out(`  Approve: aeo approve ${approval.id}\n`);
        out(`  Reject:  aeo reject ${approval.id}\n`);
      }
      return 0;
    }
    if (status === 'succeeded') {
      out('Run succeeded.\n');
      return 0;
    }
    if (status === 'failed') {
      errOut(`Run failed: ${detail.run.error ?? 'unknown error'}\n`);
      return 1;
    }
    if (status === 'cancelled') {
      errOut('Run cancelled.\n');
      return 1;
    }
    await sleep(500);
  }
}

async function cmdStatus(flags: Record<string, string | boolean>, positionals: string[]): Promise<number> {
  const runId = positionals[1] ?? '';
  const dataDir = resolveDataDir(flags);
  const ctx: ClientContext = { serverUrl: resolveServerUrl(flags), token: resolveToken(flags, dataDir) };
  const detail = await apiRequest<RunDetail>(ctx, 'GET', `/api/runs/${encodeURIComponent(runId)}`);
  if (flagBool(flags, 'json')) {
    out(`${JSON.stringify(detail, null, 2)}\n`);
  } else {
    printRunDetail(detail);
  }
  return 0;
}

async function cmdList(flags: Record<string, string | boolean>): Promise<number> {
  const dataDir = resolveDataDir(flags);
  const ctx: ClientContext = { serverUrl: resolveServerUrl(flags), token: resolveToken(flags, dataDir) };
  const status = flagString(flags, 'status');
  const query = status ? `?status=${encodeURIComponent(status)}` : '';
  const data = await apiRequest<{ runs: Run[] }>(ctx, 'GET', `/api/runs${query}`);
  if (flagBool(flags, 'json')) {
    out(`${JSON.stringify(data, null, 2)}\n`);
    return 0;
  }
  if (!data.runs.length) {
    out('No runs.\n');
    return 0;
  }
  const rows = data.runs.map((run) => {
    const counts = run.taskCounts;
    const tasks = counts ? `${counts.succeeded}/${counts.total}` : '-';
    return [
      shortId(run.id),
      run.status,
      truncate(run.name, 30),
      tasks,
      run.createdAt,
    ];
  });
  out(`${formatTable(['ID', 'STATUS', 'NAME', 'TASKS', 'CREATED'], rows)}\n`);
  return 0;
}

async function cmdApprovals(flags: Record<string, string | boolean>): Promise<number> {
  const dataDir = resolveDataDir(flags);
  const ctx: ClientContext = { serverUrl: resolveServerUrl(flags), token: resolveToken(flags, dataDir) };
  const status = flagString(flags, 'status');
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  params.set('limit', '1000');
  const data = await apiRequest<{ approvals: Approval[] }>(
    ctx,
    'GET',
    `/api/approvals?${params.toString()}`,
  );
  if (!data.approvals.length) {
    out('No approvals.\n');
    return 0;
  }
  out(`${approvalTable(data.approvals)}\n`);
  return 0;
}

async function cmdDecision(
  flags: Record<string, string | boolean>,
  positionals: string[],
  action: 'approve' | 'reject',
): Promise<number> {
  const approvalId = positionals[1] ?? '';
  const dataDir = resolveDataDir(flags);
  const ctx: ClientContext = { serverUrl: resolveServerUrl(flags), token: resolveToken(flags, dataDir) };
  const note = flagString(flags, 'note');
  const body = note !== undefined ? { note } : {};
  const result = await apiRequest<{ approval: Approval; run: Run }>(
    ctx,
    'POST',
    `/api/approvals/${encodeURIComponent(approvalId)}/${action}`,
    { body },
  );
  out(`${action === 'approve' ? 'Approved' : 'Rejected'} approval ${result.approval.id}\n`);
  out(`Run: ${result.run.id}\n`);
  out(`Run status: ${result.run.status}\n`);
  return 0;
}

async function cmdAttempts(flags: Record<string, string | boolean>, positionals: string[]): Promise<number> {
  const runId = positionals[1] ?? '';
  const taskRef = positionals[2] ?? '';
  const dataDir = resolveDataDir(flags);
  const ctx: ClientContext = { serverUrl: resolveServerUrl(flags), token: resolveToken(flags, dataDir) };
  const detail = await apiRequest<RunDetail>(ctx, 'GET', `/api/runs/${encodeURIComponent(runId)}`);
  const task =
    detail.tasks.find((t) => t.id === taskRef) ?? detail.tasks.find((t) => t.key === taskRef);
  if (!task) {
    throw new CliError(`Task "${taskRef}" not found in run ${runId}.`);
  }
  const data = await apiRequest<{ attempts: Attempt[] }>(
    ctx,
    'GET',
    `/api/runs/${encodeURIComponent(runId)}/tasks/${encodeURIComponent(task.id)}/attempts`,
  );
  if (!data.attempts.length) {
    out(`No attempts recorded for task ${task.key} (${task.id}).\n`);
    return 0;
  }
  for (const attempt of data.attempts) {
    out(
      `Attempt #${attempt.attemptNo}  status=${attempt.status}  exit=${attempt.exitCode ?? '-'}  duration=${
        attempt.durationMs !== null ? `${attempt.durationMs}ms` : '-'
      }\n`,
    );
    out(
      `  started: ${attempt.startedAt}${attempt.finishedAt ? `  finished: ${attempt.finishedAt}` : ''}\n`,
    );
    if (attempt.error) out(`  error: ${attempt.error}\n`);
    out('  stdout:\n');
    out(indentBlock(attempt.stdout));
    out('  stderr:\n');
    out(indentBlock(attempt.stderr));
  }
  return 0;
}

async function cmdCancel(flags: Record<string, string | boolean>, positionals: string[]): Promise<number> {
  const runId = positionals[1] ?? '';
  const dataDir = resolveDataDir(flags);
  const ctx: ClientContext = { serverUrl: resolveServerUrl(flags), token: resolveToken(flags, dataDir) };
  const result = await apiRequest<{ run: Run }>(ctx, 'POST', `/api/runs/${encodeURIComponent(runId)}/cancel`);
  out(`Cancelled run ${result.run.id}\n`);
  out(`Status: ${result.run.status}\n`);
  return 0;
}

async function cmdAudit(flags: Record<string, string | boolean>): Promise<number> {
  const dataDir = resolveDataDir(flags);
  const ctx: ClientContext = { serverUrl: resolveServerUrl(flags), token: resolveToken(flags, dataDir) };
  const asJson = flagBool(flags, 'json');
  if (flagBool(flags, 'verify')) {
    const verification = await apiRequest<AuditVerification>(ctx, 'GET', '/api/audit/verify');
    if (asJson) {
      out(`${JSON.stringify(verification, null, 2)}\n`);
    } else if (verification.valid) {
      out(`Audit chain valid (${verification.count} events)\n`);
    }
    if (!verification.valid) {
      errOut(
        `Audit chain INVALID at ${verification.brokenAt !== undefined ? `event ${verification.brokenAt}` : 'unknown event'}: ${
          verification.reason ?? 'unknown reason'
        }\n`,
      );
      return 1;
    }
    return 0;
  }
  const data = await apiRequest<{ events: AuditEvent[]; total: number }>(ctx, 'GET', '/api/audit');
  if (asJson) {
    out(`${JSON.stringify(data, null, 2)}\n`);
    return 0;
  }
  out(`Audit events: ${data.events.length} shown / ${data.total} total\n`);
  if (!data.events.length) return 0;
  const rows = data.events.map((event) => [
    String(event.id),
    event.ts,
    truncate(event.actor, 24),
    truncate(event.action, 22),
    truncate(`${event.entityType}:${event.entityId}`, 32),
    truncate(event.hash, 12),
  ]);
  out(`${formatTable(['ID', 'TIMESTAMP', 'ACTOR', 'ACTION', 'ENTITY', 'HASH'], rows)}\n`);
  return 0;
}

function cmdKeys(flags: Record<string, string | boolean>, positionals: string[]): number {
  const dataDir = resolveDataDir(flags);
  const sub = positionals[1];
  if (sub === 'create') {
    if (positionals.length !== 2) {
      throw new UsageError('Usage: aeo keys create --role <admin|operator|viewer> --name <name>');
    }
    const role = flagString(flags, 'role');
    const name = flagString(flags, 'name');
    if (!role || !name) {
      throw new UsageError('keys create requires --role <admin|operator|viewer> and --name <name>');
    }
    if (role !== 'admin' && role !== 'operator' && role !== 'viewer') {
      throw new UsageError(`Invalid role "${role}". Expected admin, operator or viewer.`);
    }
    let created: ReturnType<typeof createApiKey>;
    try {
      created = createApiKey(dataDir, { name, role });
    } catch (err) {
      throw new CliError(err instanceof Error ? err.message : String(err));
    }
    out('Created API key (save it now; it will not be shown again):\n');
    out(`ID: ${created.id}\n`);
    out(`Name: ${created.name}\n`);
    out(`Role: ${created.role}\n`);
    out(`Key: ${created.key}\n`);
    return 0;
  }
  if (sub === 'list') {
    if (positionals.length !== 2) throw new UsageError('Usage: aeo keys list');
    const keys = listApiKeys(dataDir);
    if (!keys.length) {
      out('No API keys.\n');
      return 0;
    }
    const rows = keys.map((k) => [
      k.id,
      truncate(k.name, 28),
      k.role,
      k.createdAt,
    ]);
    out(`${formatTable(['ID', 'NAME', 'ROLE', 'CREATED'], rows)}\n`);
    return 0;
  }
  if (sub === 'revoke') {
    if (positionals.length !== 3) throw new UsageError('Usage: aeo keys revoke <id-or-prefix>');
    const needle = positionals[2] ?? '';
    const keys = listApiKeys(dataDir);
    const exact = keys.find((k) => k.id === needle);
    let target = exact?.id;
    if (!target) {
      const matches = keys.filter((k) => k.id.startsWith(needle));
      if (matches.length > 1) {
        throw new CliError(`Ambiguous key prefix "${needle}" (${matches.length} matches).`);
      }
      target = matches[0]?.id;
    }
    if (!target) throw new CliError(`API key not found: ${needle}`);
    const revoked = revokeApiKey(dataDir, target);
    if (!revoked) throw new CliError(`Failed to revoke API key: ${target}`);
    out(`Revoked API key ${target}\n`);
    return 0;
  }
  throw new UsageError(`Unknown keys subcommand: ${sub ?? '(missing)'}`);
}

function validateAllowedFlags(
  command: string,
  flags: Record<string, string | boolean>,
  positionals: string[],
): void {
  let allowed = COMMAND_FLAGS[command];
  if (!allowed) throw new UsageError(`Unknown command: ${command}`);
  if (command === 'keys') {
    allowed = new Set<string>();
    const sub = positionals[1];
    if (sub === 'create') {
      allowed = new Set(['role', 'name']);
    }
  }
  for (const key of Object.keys(flags)) {
    if (GLOBAL_FLAGS.has(key)) continue;
    if (!allowed.has(key)) {
      throw new UsageError(`Unknown flag for "${command}": --${key}`);
    }
  }
}

function expectPositionals(positionals: string[], count: number, synopsis: string): void {
  if (positionals.length !== count) throw new UsageError(`Usage: ${synopsis}`);
}

async function run(argv: string[]): Promise<number> {
  try {
    const { flags, positionals } = parseArgs(argv);
    if (flagBool(flags, 'help')) {
      out(USAGE);
      return 0;
    }
    if (flagBool(flags, 'version') && positionals.length === 0) {
      out(`aeo ${getVersion()}\n`);
      return 0;
    }
    const command = positionals[0];
    if (!command) throw new UsageError('Missing command');
    if (command === 'help') {
      out(USAGE);
      return 0;
    }
    validateAllowedFlags(command, flags, positionals);

    switch (command) {
      case 'serve':
        expectPositionals(positionals, 1, 'aeo serve [--port N] [--host H] [--data-dir D] [--workspace-root W]');
        return cmdServe(flags);
      case 'run':
        expectPositionals(
          positionals,
          2,
          'aeo run <pipeline.json> [--server URL] [--token KEY] [--watch|--no-watch] [--idempotency-key K]',
        );
        return cmdRun(flags, positionals);
      case 'status':
        expectPositionals(positionals, 2, 'aeo status <run-id> [--json]');
        return cmdStatus(flags, positionals);
      case 'list':
        expectPositionals(positionals, 1, 'aeo list [--status S] [--json]');
        return cmdList(flags);
      case 'approvals':
        expectPositionals(positionals, 1, 'aeo approvals [--status pending]');
        return cmdApprovals(flags);
      case 'approve':
        expectPositionals(positionals, 2, 'aeo approve <approval-id> [--note N]');
        return cmdDecision(flags, positionals, 'approve');
      case 'reject':
        expectPositionals(positionals, 2, 'aeo reject <approval-id> [--note N]');
        return cmdDecision(flags, positionals, 'reject');
      case 'attempts':
      case 'logs':
        expectPositionals(positionals, 3, 'aeo attempts <run-id> <task-id-or-key>');
        return cmdAttempts(flags, positionals);
      case 'cancel':
        expectPositionals(positionals, 2, 'aeo cancel <run-id>');
        return cmdCancel(flags, positionals);
      case 'audit':
        expectPositionals(positionals, 1, 'aeo audit [--verify] [--json]');
        return cmdAudit(flags);
      case 'keys':
        return cmdKeys(flags, positionals);
      case 'version':
        expectPositionals(positionals, 1, 'aeo version');
        out(`aeo ${getVersion()}\n`);
        return 0;
      default:
        throw new UsageError(`Unknown command: ${command}`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      errOut(`Error: ${err.message}\n\n${USAGE}`);
      return 2;
    }
    if (err instanceof CliError) {
      errOut(`Error: ${err.message}\n`);
      return err.exitCode;
    }
    if (err instanceof UsageExit) {
      return 0;
    }
    errOut(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

run(process.argv.slice(2)).then(
  (code) => {
    if (code !== 0) process.exitCode = code;
  },
  (err: unknown) => {
    errOut(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
