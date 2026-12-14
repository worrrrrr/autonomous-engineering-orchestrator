import type { ApiClient, AuditQuery, ListApprovalsFilter, ListRunsFilter, StreamHandlers, StreamStatus } from './client';
import { ApiError } from './errors';
import type {
  ApiErrorBody,
  Approval,
  Attempt,
  AuditEvent,
  AuditVerification,
  Me,
  PipelineDefinition,
  Run,
  RunDetail,
  RunEvent,
} from './types';

export interface LiveClientOptions {
  getKey: () => string;
  onUnauthorized?: () => void;
  baseUrl?: string;
}

function buildQuery(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

function parseEventFrame(eventName: string | null, data: string, runId: string, fallbackSeq: number): RunEvent | null {
  if (!data) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const seq = typeof obj.seq === 'number' ? obj.seq : fallbackSeq;
  const type = typeof obj.type === 'string' ? obj.type : (eventName ?? 'message');
  const ts = typeof obj.ts === 'string' ? obj.ts : new Date().toISOString();
  const id = typeof obj.runId === 'string' ? obj.runId : runId;
  let payload: Record<string, unknown> = {};
  if (obj.payload && typeof obj.payload === 'object' && !Array.isArray(obj.payload)) {
    payload = obj.payload as Record<string, unknown>;
  } else if (!('seq' in obj) && !('type' in obj)) {
    payload = obj;
  }
  return { seq, runId: id, type, payload, ts };
}

/** Live API client: talks to the AEO server on the same origin with Bearer auth and fetch-based SSE. */
export class LiveClient implements ApiClient {
  readonly mode = 'live' as const;
  private readonly options: LiveClientOptions;

  constructor(options: LiveClientOptions) {
    this.options = options;
  }

  private base(): string {
    return (this.options.baseUrl ?? '').replace(/\/$/, '');
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    const key = this.options.getKey();
    if (key) headers.set('Authorization', `Bearer ${key}`);
    headers.set('Accept', 'application/json');
    if (init.body !== undefined && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    let response: Response;
    try {
      response = await fetch(`${this.base()}${path}`, { ...init, headers });
    } catch {
      throw new ApiError(0, 'NETWORK_ERROR', 'Cannot reach the AEO server. Check that it is running and try again.');
    }

    if (!response.ok) {
      let code = 'HTTP_ERROR';
      let message = `Request failed with status ${response.status}.`;
      let details: unknown;
      try {
        const body = (await response.json()) as ApiErrorBody;
        if (body && body.error) {
          code = body.error.code ?? code;
          message = body.error.message ?? message;
          details = body.error.details;
        }
      } catch {
        /* non-JSON error body */
      }
      if (response.status === 401) {
        this.options.onUnauthorized?.();
        if (code === 'HTTP_ERROR') code = 'UNAUTHORIZED';
      }
      throw new ApiError(response.status, code, message, details);
    }

    if (response.status === 204) return undefined as T;
    try {
      return (await response.json()) as T;
    } catch {
      throw new ApiError(response.status, 'INVALID_RESPONSE', 'The server returned an unreadable response.');
    }
  }

  getMe(): Promise<Me> {
    return this.request<Me>('/api/me');
  }

  async listRuns(filter: ListRunsFilter = {}): Promise<Run[]> {
    const qs = buildQuery({ status: filter.status, limit: filter.limit, offset: filter.offset });
    const data = await this.request<{ runs: Run[] }>(`/api/runs${qs}`);
    return data.runs ?? [];
  }

  getRun(id: string): Promise<RunDetail> {
    return this.request<RunDetail>(`/api/runs/${encodeURIComponent(id)}`);
  }

  async getAttempts(runId: string, taskId: string): Promise<Attempt[]> {
    const data = await this.request<{ attempts: Attempt[] }>(
      `/api/runs/${encodeURIComponent(runId)}/tasks/${encodeURIComponent(taskId)}/attempts`,
    );
    return data.attempts ?? [];
  }

  async listApprovals(filter: ListApprovalsFilter = {}): Promise<Approval[]> {
    const qs = buildQuery({ status: filter.status, runId: filter.runId, limit: filter.limit });
    const data = await this.request<{ approvals: Approval[] }>(`/api/approvals${qs}`);
    return data.approvals ?? [];
  }

  approve(id: string, note?: string): Promise<{ approval: Approval; run: Run }> {
    const body = note && note.trim() ? { note: note.trim() } : {};
    return this.request<{ approval: Approval; run: Run }>(`/api/approvals/${encodeURIComponent(id)}/approve`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  reject(id: string, note?: string): Promise<{ approval: Approval; run: Run }> {
    const body = note && note.trim() ? { note: note.trim() } : {};
    return this.request<{ approval: Approval; run: Run }>(`/api/approvals/${encodeURIComponent(id)}/reject`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  async createRun(pipeline: PipelineDefinition, idempotencyKey?: string): Promise<{ run: Run; replayed: boolean }> {
    const headers: Record<string, string> = {};
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const data = await this.request<{ run: Run; replayed?: boolean }>('/api/runs', {
      method: 'POST',
      headers,
      body: JSON.stringify({ pipeline }),
    });
    return { run: data.run, replayed: Boolean(data.replayed) };
  }

  async cancelRun(id: string): Promise<Run> {
    const data = await this.request<{ run: Run }>(`/api/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
    return data.run;
  }

  listAudit(query: AuditQuery = {}): Promise<{ events: AuditEvent[]; total: number }> {
    const qs = buildQuery({ limit: query.limit, offset: query.offset, beforeId: query.beforeId });
    return this.request<{ events: AuditEvent[]; total: number }>(`/api/audit${qs}`);
  }

  verifyAudit(): Promise<AuditVerification> {
    return this.request<AuditVerification>('/api/audit/verify');
  }

  async getEvents(runId: string, after = 0): Promise<RunEvent[]> {
    const qs = buildQuery({ after });
    const data = await this.request<{ events: RunEvent[] }>(`/api/runs/${encodeURIComponent(runId)}/events${qs}`);
    return data.events ?? [];
  }

  streamRun(runId: string, after: number, handlers: StreamHandlers): () => void {
    let stopped = false;
    let lastSeq = after;
    let terminalSeen = false;
    let retryCount = 0;
    let currentAbort: AbortController | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let openedOnce = false;

    const emitStatus = (status: StreamStatus) => {
      if (stopped) return;
      try {
        handlers.onStatus?.(status);
      } catch {
        /* ignore listener errors */
      }
    };

    const scheduleReconnect = () => {
      if (stopped || terminalSeen) return;
      const delay = Math.min(500 * 2 ** retryCount, 6000);
      retryCount += 1;
      emitStatus('reconnecting');
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void connect();
      }, delay);
    };

    const dispatchFrame = (frame: string) => {
      let eventName: string | null = null;
      const dataLines: string[] = [];
      for (const rawLine of frame.split(/\r?\n/)) {
        if (!rawLine || rawLine.startsWith(':')) continue;
        const colon = rawLine.indexOf(':');
        const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
        let value = colon === -1 ? '' : rawLine.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') eventName = value;
        else if (field === 'data') dataLines.push(value);
      }
      if (dataLines.length === 0) return;
      const event = parseEventFrame(eventName, dataLines.join('\n'), runId, lastSeq + 1);
      if (!event) return;
      lastSeq = Math.max(lastSeq, event.seq);
      if (event.type === 'run.completed' || event.type === 'run.cancelled') terminalSeen = true;
      try {
        handlers.onEvent(event);
      } catch {
        /* a failing UI listener must not kill the stream */
      }
    };

    const connect = async (): Promise<void> => {
      if (stopped) return;
      if (!openedOnce) emitStatus('connecting');
      const controller = new AbortController();
      currentAbort = controller;
      const headers: Record<string, string> = { Accept: 'text/event-stream' };
      const key = this.options.getKey();
      if (key) headers.Authorization = `Bearer ${key}`;
      const qs = buildQuery({ after: lastSeq });
      try {
        const response = await fetch(`${this.base()}/api/runs/${encodeURIComponent(runId)}/stream${qs}`, {
          method: 'GET',
          headers,
          signal: controller.signal,
          cache: 'no-store',
        });

        if (response.status === 401) {
          this.options.onUnauthorized?.();
          throw new ApiError(401, 'UNAUTHORIZED', 'Your API key was rejected.');
        }
        if (!response.ok || !response.body) {
          let code = 'STREAM_ERROR';
          let message = `Live stream failed (${response.status}).`;
          try {
            const body = (await response.json()) as ApiErrorBody;
            if (body && body.error) {
              code = body.error.code ?? code;
              message = body.error.message ?? message;
            }
          } catch {
            /* ignore */
          }
          throw new ApiError(response.status, code, message);
        }

        retryCount = 0;
        openedOnce = true;
        emitStatus('open');

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!stopped) {
          const { done, value } = await reader.read();
          if (done) break;
          if (stopped) break;
          buffer += decoder.decode(value, { stream: true });
          let match = /\r?\n\r?\n/.exec(buffer);
          while (match) {
            const frame = buffer.slice(0, match.index);
            buffer = buffer.slice(match.index + match[0].length);
            dispatchFrame(frame);
            match = /\r?\n\r?\n/.exec(buffer);
          }
        }

        if (stopped) return;
        if (terminalSeen) {
          emitStatus('closed');
        } else {
          scheduleReconnect();
        }
      } catch (err) {
        if (stopped || controller.signal.aborted) return;
        if (err instanceof ApiError && err.status === 401) {
          try {
            handlers.onError?.(err);
          } catch {
            /* ignore */
          }
          emitStatus('closed');
          return;
        }
        try {
          handlers.onError?.(err);
        } catch {
          /* ignore */
        }
        scheduleReconnect();
      } finally {
        if (currentAbort === controller) currentAbort = null;
      }
    };

    void connect();

    return () => {
      stopped = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (currentAbort) {
        try {
          currentAbort.abort();
        } catch {
          /* ignore */
        }
        currentAbort = null;
      }
    };
  }
}
