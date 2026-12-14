/**
 * AEO HTTP server: REST API, SSE stream, static dashboard, security headers,
 * rate limiting and Prometheus metrics.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { Orchestrator } from '../core/scheduler.ts';
import { Store } from '../core/store.ts';
import type {
  ApprovalStatus,
  Attempt,
  AuditVerification,
  Run,
  RunDetail,
  RunEvent,
  RunStatus,
  Task,
  WorkerAdapter,
} from '../shared/types.ts';
import { TERMINAL_RUN_STATUSES } from '../shared/types.ts';
import { verifyApiKey } from './auth.ts';
import type { ServerConfig } from './config.ts';
import { loadConfig, orchestratorConfigFrom } from './config.ts';
import { createLogger, silentLogger } from './logger.ts';
import type { Logger } from './logger.ts';
import { recordHttpRequest, renderMetrics } from './metrics.ts';
import type { HttpRequestCounters } from './metrics.ts';

export type ServerLoggerOption = Logger | 'silent' | false | null | { silent: boolean };

export interface ServerOptions {
  dataDir?: string;
  workspaceRoot?: string;
  host?: string;
  port?: number;
  webDir?: string;
  env?: NodeJS.ProcessEnv;
  rateLimitPerMin?: number;
  adapter?: WorkerAdapter;
  configOverrides?: Partial<import('../core/scheduler.ts').OrchestratorConfig>;
  logger?: ServerLoggerOption;
}

export interface AppInstance {
  handler: (req: IncomingMessage, res: ServerResponse) => void;
  orchestrator: Orchestrator;
  store: Store;
  config: ServerConfig;
  close(): Promise<void>;
}

export interface StartedServer {
  server: http.Server;
  url: string;
  port: number;
  close(): Promise<void>;
  orchestrator: Orchestrator;
  store: Store;
}

interface AuthIdentity {
  id: string;
  name: string;
  role: 'admin' | 'operator' | 'viewer';
}

const MAX_BODY_BYTES = 1024 * 1024;
const RATE_WINDOW_MS = 60_000;
const HEARTBEAT_MS = 15_000;
const CSP_HTML =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'";

const RUN_STATUS_LIST: readonly RunStatus[] = [
  'running',
  'waiting_approval',
  'succeeded',
  'failed',
  'cancelled',
];
const APPROVAL_STATUS_LIST: readonly ApprovalStatus[] = ['pending', 'approved', 'rejected', 'cancelled'];

class HttpError extends Error {
  code: string;
  status: number;
  details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'HttpError';
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

function resolveLogger(option: ServerLoggerOption | undefined): Logger {
  if (option === undefined) return createLogger();
  if (option === false || option === null || option === 'silent') return silentLogger;
  if (typeof option === 'object') {
    if ('silent' in option && option.silent === true) return silentLogger;
    if (
      typeof (option as Logger).info === 'function' &&
      typeof (option as Logger).warn === 'function' &&
      typeof (option as Logger).error === 'function'
    ) {
      return option as Logger;
    }
  }
  return createLogger();
}

function safeLog(logger: Logger, level: 'info' | 'warn' | 'error' | 'debug', ...args: unknown[]): void {
  try {
    const fn = logger[level];
    if (typeof fn === 'function') fn.apply(logger, args);
  } catch {
    // Logging must never break a request.
  }
}

function setBaseSecurityHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  let payload: string;
  try {
    payload = JSON.stringify(body);
  } catch {
    payload = JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'Failed to serialize response' } });
    status = 500;
  }
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(payload));
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) res.setHeader(key, value);
  }
  const isHead = res.req?.method?.toUpperCase() === 'HEAD';
  res.end(isHead ? undefined : payload);
}

function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  details?: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const error: { code: string; message: string; details?: unknown } = { code, message };
  if (details !== undefined) error.details = details;
  sendJson(res, status, { error }, extraHeaders);
}

interface NormalizedError {
  status: number;
  code: string;
  message: string;
  details?: unknown;
  internal: boolean;
  errorObject: unknown;
}

function normalizeError(err: unknown): NormalizedError {
  if (err && typeof err === 'object') {
    const candidate = err as { status?: unknown; code?: unknown; message?: unknown; details?: unknown };
    if (
      typeof candidate.status === 'number' &&
      candidate.status >= 400 &&
      candidate.status <= 599 &&
      typeof candidate.code === 'string' &&
      candidate.code.length > 0
    ) {
      return {
        status: candidate.status,
        code: candidate.code,
        message: typeof candidate.message === 'string' && candidate.message ? candidate.message : candidate.code,
        details: candidate.details,
        internal: false,
        errorObject: err,
      };
    }
  }
  return {
    status: 500,
    code: 'INTERNAL_ERROR',
    message: 'Internal server error',
    internal: true,
    errorObject: err,
  };
}

function getHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

function extractBearer(req: IncomingMessage): string | null {
  const header = getHeader(req, 'authorization');
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return null;
  const token = match[1]?.trim();
  return token ? token : null;
}

function clientIp(req: IncomingMessage): string {
  const addr = req.socket.remoteAddress;
  return addr && addr.length > 0 ? addr : 'unknown';
}

function parseQueryInt(
  raw: string | null,
  name: string,
  options: { min: number; max?: number },
): number | undefined {
  if (raw === null || raw === '') return undefined;
  if (!/^\d+$/.test(raw.trim())) {
    throw new HttpError(400, 'VALIDATION_ERROR', `Query parameter "${name}" must be a non-negative integer`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < options.min) {
    throw new HttpError(400, 'VALIDATION_ERROR', `Query parameter "${name}" is out of range`);
  }
  if (options.max !== undefined && value > options.max) {
    throw new HttpError(400, 'VALIDATION_ERROR', `Query parameter "${name}" must be <= ${options.max}`);
  }
  return value;
}

function parseRunStatusQuery(raw: string | null): RunStatus | undefined {
  if (raw === null || raw === '') return undefined;
  if (!(RUN_STATUS_LIST as readonly string[]).includes(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', `Invalid run status "${raw}"`, {
      allowed: RUN_STATUS_LIST,
    });
  }
  return raw as RunStatus;
}

function parseApprovalStatusQuery(raw: string | null): ApprovalStatus | undefined {
  if (raw === null || raw === '') return undefined;
  if (!(APPROVAL_STATUS_LIST as readonly string[]).includes(raw)) {
    throw new HttpError(400, 'VALIDATION_ERROR', `Invalid approval status "${raw}"`, {
      allowed: APPROVAL_STATUS_LIST,
    });
  }
  return raw as ApprovalStatus;
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Malformed URL encoding');
  }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const declaredLength = Number(getHeader(req, 'content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    req.resume();
    throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds the 1 MiB limit');
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;

    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
    };
    const fail = (err: unknown, drain: boolean) => {
      if (done) return;
      done = true;
      cleanup();
      if (drain) req.resume();
      reject(err);
    };
    const onData = (chunk: Buffer | string) => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > MAX_BODY_BYTES) {
        fail(new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds the 1 MiB limit'), true);
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (done) return;
      done = true;
      cleanup();
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw.trim() === '') {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new HttpError(400, 'INVALID_JSON', 'Request body is not valid JSON'));
      }
    };
    const onError = (err: Error) => fail(err, false);
    const onAborted = () => fail(new HttpError(400, 'BAD_REQUEST', 'Request aborted'), false);

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

function requireObjectBody(value: unknown, options: { allowEmpty?: boolean } = {}): Record<string, unknown> {
  if (value === undefined) {
    if (options.allowEmpty) return {};
    throw new HttpError(400, 'VALIDATION_ERROR', 'Request body must be a JSON object');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

function requireAuth(auth: AuthIdentity | null): AuthIdentity {
  if (!auth) throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
  return auth;
}

function requireOperatorOrAdmin(auth: AuthIdentity | null): AuthIdentity {
  const identity = requireAuth(auth);
  if (identity.role !== 'operator' && identity.role !== 'admin') {
    throw new HttpError(403, 'FORBIDDEN', 'This action requires operator or admin role');
  }
  return identity;
}

function requireAdmin(auth: AuthIdentity | null): AuthIdentity {
  const identity = requireAuth(auth);
  if (identity.role !== 'admin') {
    throw new HttpError(403, 'FORBIDDEN', 'This action requires admin role');
  }
  return identity;
}

function actorFor(auth: AuthIdentity): string {
  return `key:${auth.id} (${auth.name})`;
}

function isTerminalStatus(status: string | undefined | null): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled';
}

interface RateBucket {
  start: number;
  count: number;
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wtf': 'application/octet-stream',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

async function statFile(filePath: string): Promise<import('node:fs').Stats | null> {
  try {
    return await stat(filePath);
  } catch {
    return null;
  }
}

export function createApp(options: ServerOptions = {}): AppInstance {
  const config = loadConfig(options);
  const logger = resolveLogger(options.logger);

  mkdirSync(config.dataDir, { recursive: true });
  const dbPath = path.join(config.dataDir, 'aeo.db');
  const store = new Store(dbPath);
  const orchConfig = {
    ...orchestratorConfigFrom(config),
    ...(options.configOverrides ?? {}),
  };
  if (options.configOverrides?.workspaceRoot) {
    orchConfig.workspaceRoot = path.resolve(process.cwd(), options.configOverrides.workspaceRoot);
  }

  let orchestrator: Orchestrator;
  try {
    orchestrator = new Orchestrator({
      store,
      adapter: options.adapter,
      config: orchConfig,
      logger,
    });
  } catch (err) {
    store.close();
    throw err;
  }
  orchestrator.start();

  const counters: HttpRequestCounters = new Map();
  const buckets = new Map<string, RateBucket>();
  const sseConnections = new Set<() => void>();
  let lastBucketSweep = Date.now();

  function applyRateLimit(identityKey: string, res: ServerResponse): boolean {
    const limit = config.rateLimitPerMin;
    if (limit <= 0) return true;
    const now = Date.now();
    let bucket = buckets.get(identityKey);
    if (!bucket || now - bucket.start >= RATE_WINDOW_MS) {
      bucket = { start: now, count: 0 };
      buckets.set(identityKey, bucket);
    }
    bucket.count += 1;
    if (buckets.size > 2000 && now - lastBucketSweep > 10_000) {
      lastBucketSweep = now;
      for (const [key, value] of buckets) {
        if (now - value.start >= RATE_WINDOW_MS) buckets.delete(key);
      }
    }
    const remaining = Math.max(0, limit - bucket.count);
    res.setHeader('X-RateLimit-Limit', String(limit));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil((bucket.start + RATE_WINDOW_MS) / 1000)));
    if (bucket.count > limit) {
      const retryAfter = Math.max(1, Math.ceil((bucket.start + RATE_WINDOW_MS - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      sendError(res, 429, 'RATE_LIMITED', 'Rate limit exceeded. Retry later.', undefined, {
        'Retry-After': String(retryAfter),
      });
      return false;
    }
    return true;
  }

  async function serveStatic(req: IncomingMessage, res: ServerResponse, method: string, pathname: string): Promise<void> {
    if (method !== 'GET' && method !== 'HEAD') {
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      throw new HttpError(400, 'BAD_REQUEST', 'Malformed URL path');
    }
    if (decoded.includes('\0')) {
      throw new HttpError(404, 'NOT_FOUND', 'Not found');
    }
    const segments = decoded.split('/').filter((s) => s.length > 0);
    for (const segment of segments) {
      if (
        segment === '.' ||
        segment === '..' ||
        segment.includes('\\') ||
        segment.includes(':') ||
        segment.includes('\0')
      ) {
        throw new HttpError(404, 'NOT_FOUND', 'Not found');
      }
    }

    const root = path.resolve(config.webDir);
    const rootStat = await statFile(root);
    if (!rootStat || !rootStat.isDirectory()) {
      sendJson(res, 404, {
        error: {
          code: 'NOT_FOUND',
          message: `Web dashboard assets not found at "${root}". Run "npm run web:build" or set AEO_WEB_DIR.`,
        },
      });
      return;
    }

    const indexPath = path.join(root, 'index.html');
    const relative = segments.join(path.sep);
    const target = path.resolve(root, relative);
    if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
      throw new HttpError(404, 'NOT_FOUND', 'Not found');
    }

    let filePath = target;
    let fileStat = await statFile(filePath);
    if (fileStat && fileStat.isDirectory()) {
      const nestedIndex = path.join(filePath, 'index.html');
      const nestedStat = await statFile(nestedIndex);
      if (nestedStat && nestedStat.isFile()) {
        filePath = nestedIndex;
        fileStat = nestedStat;
      } else {
        filePath = indexPath;
        fileStat = await statFile(indexPath);
      }
    } else if (!fileStat || !fileStat.isFile()) {
      filePath = indexPath;
      fileStat = await statFile(indexPath);
    }

    if (!fileStat || !fileStat.isFile()) {
      sendJson(res, 404, {
        error: {
          code: 'NOT_FOUND',
          message: `Web dashboard is not built (missing index.html in "${root}"). Run "npm run web:build" or set AEO_WEB_DIR.`,
        },
      });
      return;
    }

    let body: Buffer;
    try {
      body = await readFile(filePath);
    } catch {
      sendJson(res, 404, {
        error: { code: 'NOT_FOUND', message: 'Static file not found' },
      });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const contentType = CONTENT_TYPES[ext] ?? 'application/octet-stream';
    res.statusCode = 200;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', body.length);
    if (ext === '.html' || ext === '.htm') {
      res.setHeader('Content-Security-Policy', CSP_HTML);
      res.setHeader('Cache-Control', 'no-cache');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=300');
    }
    if (method === 'HEAD') {
      res.end();
    } else {
      res.end(body);
    }
  }

  function handleStream(req: IncomingMessage, res: ServerResponse, runId: string, after: number): void {
    const run = store.getRun(runId);
    if (!run) throw new HttpError(404, 'NOT_FOUND', `Run not found: ${runId}`);

    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let closed = false;
    let lastSeq = after;
    let replaying = true;
    let unsubscribe: (() => void) | null = null;
    let heartbeat: NodeJS.Timeout | null = null;
    const pendingLive: RunEvent[] = [];

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      if (unsubscribe) {
        try {
          unsubscribe();
        } catch {
          // ignore
        }
        unsubscribe = null;
      }
      sseConnections.delete(closeConnection);
    };

    const closeConnection = () => {
      cleanup();
      if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    };
    sseConnections.add(closeConnection);

    const writeEvent = (event: RunEvent): boolean => {
      if (closed) return false;
      if (event.seq <= lastSeq) return true;
      lastSeq = event.seq;
      const frame = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
      try {
        res.write(frame);
        return true;
      } catch {
        closeConnection();
        return false;
      }
    };

    const onLiveEvent = (event: RunEvent) => {
      if (closed || event.runId !== runId) return;
      if (replaying) {
        pendingLive.push(event);
        return;
      }
      if (event.seq <= lastSeq) return;
      if (!writeEvent(event)) return;
      if (isTerminalEvent(event)) {
        closeConnection();
      } else {
        const current = store.getRun(runId);
        if (current && isTerminalStatus(current.status) && (event.type === 'run.status' || event.type === 'run.completed' || event.type === 'run.cancelled')) {
          closeConnection();
        }
      }
    };

    unsubscribe = store.subscribe(onLiveEvent);

    // Replay persisted events strictly after `after`.
    try {
      let cursor = after;
      for (;;) {
        const batch = store.listEvents(runId, cursor, 2000);
        if (!batch.length) break;
        for (const event of batch) {
          if (!writeEvent(event)) break;
          cursor = event.seq;
        }
        if (batch.length < 2000) break;
      }
    } catch {
      // ignore replay errors and still allow live streaming
    }

    replaying = false;
    if (!closed) {
      const buffered = pendingLive.splice(0).sort((a, b) => a.seq - b.seq);
      let terminalSeen = false;
      for (const event of buffered) {
        if (closed) break;
        if (event.seq <= lastSeq) continue;
        if (!writeEvent(event)) break;
        if (isTerminalEvent(event)) terminalSeen = true;
      }
      if (!terminalSeen && !closed) {
        const current = store.getRun(runId);
        if (current && isTerminalStatus(current.status)) terminalSeen = true;
      }
      if (terminalSeen) {
        closeConnection();
        return;
      }
    }

    if (closed) return;

    heartbeat = setInterval(() => {
      if (closed) return;
      try {
        res.write(': ping\n\n');
      } catch {
        closeConnection();
      }
    }, HEARTBEAT_MS);
    heartbeat.unref?.();

    res.on('close', cleanup);
    req.on('aborted', cleanup);
    req.on('error', cleanup);
  }

  function isTerminalEvent(event: RunEvent): boolean {
    if (event.type === 'run.completed' || event.type === 'run.cancelled') return true;
    if (event.type === 'run.status') {
      const status = event.payload?.status;
      if (typeof status === 'string' && TERMINAL_RUN_STATUSES.includes(status as RunStatus)) return true;
    }
    return false;
  }

  async function handleApi(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    url: URL,
    pathname: string,
    auth: AuthIdentity | null,
  ): Promise<void> {
    const isRead = method === 'GET' || method === 'HEAD';

    // GET /api/me (HEAD supported)
    if (pathname === '/api/me') {
      if (!isRead) throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
      const identity = requireAuth(auth);
      sendJson(res, 200, { name: identity.name, role: identity.role, id: identity.id });
      return;
    }

    // /api/runs collection
    if (pathname === '/api/runs') {
      if (method === 'POST') {
        const identity = requireOperatorOrAdmin(auth);
        const rawBody = await readJsonBody(req);
        const body = requireObjectBody(rawBody);
        for (const key of Object.keys(body)) {
          if (key !== 'pipeline') {
            throw new HttpError(400, 'VALIDATION_ERROR', 'Request body may only contain "pipeline"');
          }
        }
        if (!Object.prototype.hasOwnProperty.call(body, 'pipeline')) {
          throw new HttpError(400, 'VALIDATION_ERROR', 'Request body must contain "pipeline"');
        }
        const headerKey = getHeader(req, 'idempotency-key');
        const idempotencyKey = headerKey && headerKey.trim() ? headerKey.trim() : null;
        const result = await orchestrator.createRun({
          pipeline: body.pipeline,
          idempotencyKey,
          actor: actorFor(identity),
        });
        sendJson(res, result.created ? 201 : 200, { run: result.run, replayed: !result.created });
        return;
      }
      if (isRead) {
        requireAuth(auth);
        const status = parseRunStatusQuery(url.searchParams.get('status'));
        const limit = parseQueryInt(url.searchParams.get('limit'), 'limit', { min: 1, max: 500 });
        const offset = parseQueryInt(url.searchParams.get('offset'), 'offset', { min: 0 });
        const filter: { status?: RunStatus; limit?: number; offset?: number } = {};
        if (status !== undefined) filter.status = status;
        if (limit !== undefined) filter.limit = limit;
        if (offset !== undefined) filter.offset = offset;
        const runs = store.listRuns(filter);
        sendJson(res, 200, { runs });
        return;
      }
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
    }

    // /api/runs/:id/stream
    let match = /^\/api\/runs\/([^/]+)\/stream$/.exec(pathname);
    if (match) {
      if (!isRead) throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
      const identity = requireAuth(auth);
      void identity;
      const runId = safeDecodeSegment(match[1] ?? '');
      const after = parseQueryInt(url.searchParams.get('after'), 'after', { min: 0 }) ?? 0;
      if (method === 'HEAD') {
        const run = store.getRun(runId);
        if (!run) throw new HttpError(404, 'NOT_FOUND', `Run not found: ${runId}`);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.end();
        return;
      }
      handleStream(req, res, runId, after);
      return;
    }

    // /api/runs/:id/events
    match = /^\/api\/runs\/([^/]+)\/events$/.exec(pathname);
    if (match) {
      if (!isRead) throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
      requireAuth(auth);
      const runId = safeDecodeSegment(match[1] ?? '');
      const run = store.getRun(runId);
      if (!run) throw new HttpError(404, 'NOT_FOUND', `Run not found: ${runId}`);
      const after = parseQueryInt(url.searchParams.get('after'), 'after', { min: 0 }) ?? 0;
      const limit = parseQueryInt(url.searchParams.get('limit'), 'limit', { min: 1, max: 2000 });
      const events = store.listEvents(runId, after, limit);
      sendJson(res, 200, { events });
      return;
    }

    // /api/runs/:id/tasks/:taskId/attempts
    match = /^\/api\/runs\/([^/]+)\/tasks\/([^/]+)\/attempts$/.exec(pathname);
    if (match) {
      if (!isRead) throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
      requireAuth(auth);
      const runId = safeDecodeSegment(match[1] ?? '');
      const taskId = safeDecodeSegment(match[2] ?? '');
      const run = store.getRun(runId);
      if (!run) throw new HttpError(404, 'NOT_FOUND', `Run not found: ${runId}`);
      const task = store.getTask(taskId);
      if (!task || task.runId !== runId) {
        throw new HttpError(404, 'NOT_FOUND', `Task not found in run: ${taskId}`);
      }
      const attempts: Attempt[] = store.listAttempts(runId, taskId);
      sendJson(res, 200, { attempts });
      return;
    }

    // /api/runs/:id/cancel
    match = /^\/api\/runs\/([^/]+)\/cancel$/.exec(pathname);
    if (match) {
      if (method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
      const identity = requireOperatorOrAdmin(auth);
      const runId = safeDecodeSegment(match[1] ?? '');
      const run = await orchestrator.cancelRun(runId, actorFor(identity));
      sendJson(res, 200, { run });
      return;
    }

    // /api/runs/:id
    match = /^\/api\/runs\/([^/]+)$/.exec(pathname);
    if (match) {
      if (!isRead) throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
      requireAuth(auth);
      const runId = safeDecodeSegment(match[1] ?? '');
      const run = store.getRun(runId);
      if (!run) throw new HttpError(404, 'NOT_FOUND', `Run not found: ${runId}`);
      const tasks: Task[] = store.getTasks(runId);
      const approvals = store.listApprovalsForRun(run.id);
      const attempts: Attempt[] = store.listAttempts(runId);
      const detail: RunDetail = { run, tasks, approvals, attempts };
      sendJson(res, 200, detail);
      return;
    }

    // /api/approvals
    if (pathname === '/api/approvals') {
      if (!isRead) throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
      requireAuth(auth);
      const status = parseApprovalStatusQuery(url.searchParams.get('status'));
      const runId = url.searchParams.get('runId') || undefined;
      const limitRaw = parseQueryInt(url.searchParams.get('limit'), 'limit', { min: 1, max: 1_000_000 });
      const limit = limitRaw !== undefined ? Math.min(limitRaw, 1000) : undefined;
      const filter: { status?: ApprovalStatus; runId?: string; limit?: number } = {};
      if (status !== undefined) filter.status = status;
      if (runId !== undefined) filter.runId = runId;
      if (limit !== undefined) filter.limit = limit;
      const approvals = store.listApprovals(filter);
      sendJson(res, 200, { approvals });
      return;
    }

    // /api/approvals/:id/approve|reject
    match = /^\/api\/approvals\/([^/]+)\/(approve|reject)$/.exec(pathname);
    if (match) {
      if (method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
      const identity = requireOperatorOrAdmin(auth);
      const approvalId = safeDecodeSegment(match[1] ?? '');
      const action = match[2];
      const rawBody = await readJsonBody(req);
      const body = requireObjectBody(rawBody, { allowEmpty: true });
      for (const key of Object.keys(body)) {
        if (key !== 'note') {
          throw new HttpError(400, 'VALIDATION_ERROR', 'Request body may only contain "note"');
        }
      }
      let note: string | undefined;
      if (Object.prototype.hasOwnProperty.call(body, 'note')) {
        if (typeof body.note !== 'string') {
          throw new HttpError(400, 'VALIDATION_ERROR', '"note" must be a string');
        }
        note = body.note;
      }
      const result =
        action === 'approve'
          ? await orchestrator.approve(approvalId, actorFor(identity), note)
          : await orchestrator.reject(approvalId, actorFor(identity), note);
      sendJson(res, 200, { approval: result.approval, run: result.run });
      return;
    }

    // /api/audit/verify
    if (pathname === '/api/audit/verify') {
      if (!isRead) throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
      requireAdmin(auth);
      const verification: AuditVerification = store.verifyAudit();
      sendJson(res, 200, verification);
      return;
    }

    // /api/audit
    if (pathname === '/api/audit') {
      if (!isRead) throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
      requireAdmin(auth);
      const limitRaw = parseQueryInt(url.searchParams.get('limit'), 'limit', { min: 1, max: 1_000_000 });
      const limit = Math.min(limitRaw ?? 100, 1000);
      const offset = parseQueryInt(url.searchParams.get('offset'), 'offset', { min: 0 }) ?? 0;
      const beforeId = parseQueryInt(url.searchParams.get('beforeId'), 'beforeId', { min: 1 });
      const events = store.listAudit({
        limit,
        offset,
        ...(beforeId !== undefined ? { beforeId } : {}),
      });
      const total = store.countAudit();
      sendJson(res, 200, { events, total });
      return;
    }

    // Unknown /api/*
    throw new HttpError(404, 'NOT_FOUND', `API route not found: ${method} ${pathname}`);
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = Date.now();
    const method = (req.method ?? 'GET').toUpperCase();
    const incomingId = getHeader(req, 'x-request-id');
    const requestId = incomingId && incomingId.trim() ? incomingId.trim().slice(0, 200) : randomUUID();
    let pathname = '/';
    let logged = false;
    let authForLog: AuthIdentity | null = null;

    res.setHeader('X-Request-Id', requestId);
    setBaseSecurityHeaders(res);

    const logRequest = () => {
      if (logged) return;
      logged = true;
      recordHttpRequest(counters, method, res.statusCode);
      const fields: Record<string, unknown> = {
        requestId,
        method,
        path: pathname,
        status: res.statusCode,
        durationMs: Date.now() - started,
      };
      if (authForLog) fields.keyId = authForLog.id;
      safeLog(logger, 'info', 'http.request', fields);
    };
    res.on('close', logRequest);

    try {
      const rawUrl = req.url ?? '/';
      let url: URL;
      try {
        url = new URL(rawUrl, 'http://aeo.local');
      } catch {
        throw new HttpError(400, 'BAD_REQUEST', 'Malformed request URL');
      }
      pathname = url.pathname;

      // CORS (only when configured).
      if (config.corsOrigin && pathname.startsWith('/api') && getHeader(req, 'origin') === config.corsOrigin) {
        res.setHeader('Access-Control-Allow-Origin', config.corsOrigin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key, X-Request-Id');
        res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
        res.setHeader('Access-Control-Max-Age', '600');
      }
      if (method === 'OPTIONS' && pathname.startsWith('/api')) {
        res.statusCode = 204;
        res.end();
        return;
      }

      // Health endpoints (public, no rate limit).
      if (pathname === '/healthz') {
        if (method !== 'GET' && method !== 'HEAD') {
          throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
        }
        const payload = JSON.stringify({ status: 'ok' });
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Length', Buffer.byteLength(payload));
        res.end(method === 'HEAD' ? undefined : payload);
        return;
      }
      if (pathname === '/readyz') {
        if (method !== 'GET' && method !== 'HEAD') {
          throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
        }
        let ready = true;
        try {
          store.getStats();
        } catch {
          ready = false;
        }
        const payload = JSON.stringify(ready ? { status: 'ready' } : { status: 'not_ready' });
        res.statusCode = ready ? 200 : 503;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Length', Buffer.byteLength(payload));
        res.end(method === 'HEAD' ? undefined : payload);
        return;
      }

      if (pathname === '/metrics') {
        if (method !== 'GET' && method !== 'HEAD') {
          throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
        }
        const token = extractBearer(req);
        const auth = token ? verifyApiKey(config.dataDir, token, config.env) : null;
        authForLog = auth;
        const rateKey = auth ? `key:${auth.id}` : `ip:${clientIp(req)}`;
        if (!applyRateLimit(rateKey, res)) return;
        if (!auth) {
          throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required', undefined);
        }
        const text = renderMetrics(store, counters);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
        res.setHeader('Content-Length', Buffer.byteLength(text));
        res.setHeader('Cache-Control', 'no-store');
        res.end(method === 'HEAD' ? undefined : text);
        return;
      }

      const isApi = pathname === '/api' || pathname.startsWith('/api/');
      if (isApi) {
        const isStream = /^\/api\/runs\/[^/]+\/stream$/.test(pathname) && (method === 'GET' || method === 'HEAD');
        let token = extractBearer(req);
        if (!token && isStream) {
          const queryToken = url.searchParams.get('token');
          if (queryToken) token = queryToken;
        }
        const auth = token ? verifyApiKey(config.dataDir, token, config.env) : null;
        authForLog = auth;
        const rateKey = auth ? `key:${auth.id}` : `ip:${clientIp(req)}`;
        if (!applyRateLimit(rateKey, res)) return;
        await handleApi(req, res, method, url, pathname, auth);
        return;
      }

      // Static dashboard / SPA.
      await serveStatic(req, res, method, pathname);
    } catch (err) {
      const normalized = normalizeError(err);
      if (normalized.internal) {
        safeLog(logger, 'error', 'request.error', {
          requestId,
          method,
          path: pathname,
          error: normalized.errorObject instanceof Error ? normalized.errorObject.message : String(normalized.errorObject),
          stack: normalized.errorObject instanceof Error ? normalized.errorObject.stack : undefined,
        });
      }
      if (res.headersSent) {
        if (!res.writableEnded) {
          try {
            res.end();
          } catch {
            // ignore
          }
        }
        return;
      }
      const headers: Record<string, string> = {};
      if (normalized.status === 401) headers['WWW-Authenticate'] = 'Bearer';
      if (normalized.code === 'METHOD_NOT_ALLOWED') headers['Allow'] = 'GET, POST, HEAD, OPTIONS';
      sendError(res, normalized.status, normalized.code, normalized.message, normalized.details, headers);
    }
  }

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    void handleRequest(req, res).catch((err: unknown) => {
      if (!res.headersSent) {
        sendError(res, 500, 'INTERNAL_ERROR', 'Internal server error');
      } else if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
      void err;
    });
  };

  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      for (const closeSse of [...sseConnections]) {
        try {
          closeSse();
        } catch {
          // ignore
        }
      }
      sseConnections.clear();
      buckets.clear();
      try {
        await orchestrator.stop();
      } catch (err) {
        safeLog(logger, 'warn', 'orchestrator.stop failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      try {
        store.close();
      } catch (err) {
        safeLog(logger, 'warn', 'store.close failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();
    return closePromise;
  };

  return { handler, orchestrator, store, config, close };
}

export async function startServer(options: ServerOptions = {}): Promise<StartedServer> {
  const app = createApp(options);
  const server = http.createServer(app.handler);

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(app.config.port, app.config.host);
    });
  } catch (err) {
    await app.close();
    throw err;
  }

  const address = server.address();
  const actualPort = address && typeof address === 'object' ? address.port : app.config.port;
  const hostForUrl =
    app.config.host === '0.0.0.0' || app.config.host === '::' ? '127.0.0.1' : app.config.host;
  const url = `http://${hostForUrl}:${actualPort}`;

  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      const serverClosed = new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
      try {
        server.closeAllConnections?.();
      } catch {
        // ignore
      }
      await app.close();
      await serverClosed;
    })();
    return closePromise;
  };

  return {
    server,
    url,
    port: actualPort,
    close,
    orchestrator: app.orchestrator,
    store: app.store,
  };
}
