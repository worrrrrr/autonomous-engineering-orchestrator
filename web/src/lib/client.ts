import type {
  Approval,
  ApprovalStatus,
  Attempt,
  AuditEvent,
  AuditVerification,
  Me,
  PipelineDefinition,
  Run,
  RunDetail,
  RunEvent,
  RunStatus,
} from './types';

export type StreamStatus = 'connecting' | 'open' | 'reconnecting' | 'closed';

export interface StreamHandlers {
  onEvent: (event: RunEvent) => void;
  onStatus?: (status: StreamStatus) => void;
  onError?: (error: unknown) => void;
}

export interface ListRunsFilter {
  status?: RunStatus;
  limit?: number;
  offset?: number;
}

export interface ListApprovalsFilter {
  status?: ApprovalStatus;
  runId?: string;
  /** Maximum rows (server clamps to 1000; server default is 50). */
  limit?: number;
}

export interface AuditQuery {
  limit?: number;
  offset?: number;
  /** Cursor: return audit rows with id < beforeId, newest first. */
  beforeId?: number;
}

export interface ApiClient {
  readonly mode: 'live' | 'demo';
  getMe(): Promise<Me>;
  listRuns(filter?: ListRunsFilter): Promise<Run[]>;
  getRun(id: string): Promise<RunDetail>;
  getAttempts(runId: string, taskId: string): Promise<Attempt[]>;
  listApprovals(filter?: ListApprovalsFilter): Promise<Approval[]>;
  approve(id: string, note?: string): Promise<{ approval: Approval; run: Run }>;
  reject(id: string, note?: string): Promise<{ approval: Approval; run: Run }>;
  createRun(pipeline: PipelineDefinition, idempotencyKey?: string): Promise<{ run: Run; replayed: boolean }>;
  cancelRun(id: string): Promise<Run>;
  listAudit(query?: AuditQuery): Promise<{ events: AuditEvent[]; total: number }>;
  verifyAudit(): Promise<AuditVerification>;
  getEvents(runId: string, after?: number): Promise<RunEvent[]>;
  streamRun(runId: string, after: number, handlers: StreamHandlers): () => void;
}
