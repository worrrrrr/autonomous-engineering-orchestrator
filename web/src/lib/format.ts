import type { Run, Task, TaskStatusCounts } from './types';

export type Tone = 'success' | 'danger' | 'warning' | 'info' | 'neutral' | 'accent';

const STATUS_LABELS: Record<string, string> = {
  running: 'Running',
  waiting_approval: 'Waiting approval',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cancelled: 'Cancelled',
  pending: 'Pending',
  approved: 'Approved',
  rejected: 'Rejected',
  timed_out: 'Timed out',
  lease_expired: 'Lease expired',
  queued: 'Queued',
  retrying: 'Retrying',
};

export function statusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

export function statusTone(status: string): Tone {
  switch (status) {
    case 'succeeded':
    case 'approved':
      return 'success';
    case 'failed':
    case 'rejected':
    case 'timed_out':
      return 'danger';
    case 'waiting_approval':
    case 'pending':
    case 'retrying':
      return 'warning';
    case 'running':
      return 'info';
    case 'cancelled':
    case 'lease_expired':
      return 'neutral';
    default:
      return 'neutral';
  }
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '—';
  const value = Math.max(0, Math.round(ms));
  if (value < 1000) return `${value}ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)}s`;
  const totalSeconds = Math.round(value / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

export function elapsedMs(startIso: string | null, endIso: string | null, nowMs: number): number | null {
  if (!startIso) return null;
  const start = Date.parse(startIso);
  if (Number.isNaN(start)) return null;
  const end = endIso ? Date.parse(endIso) : nowMs;
  if (Number.isNaN(end)) return nowMs - start;
  return Math.max(0, end - start);
}

export function runDurationMs(run: Run, nowMs: number): number | null {
  return elapsedMs(run.startedAt ?? run.createdAt, run.finishedAt, nowMs);
}

export function taskDurationMs(task: Task, nowMs: number): number | null {
  return elapsedMs(task.startedAt, task.finishedAt, nowMs);
}

export function timeAgo(iso: string | null | undefined, nowMs: number): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '—';
  const diff = Math.max(0, nowMs - ts);
  if (diff < 5_000) return 'just now';
  if (diff < 60_000) return `${Math.floor(diff / 1000)}s ago`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d ago`;
  return formatDate(iso);
}

const dateTimeFmt = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

const dateFmt = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
});

const timeFmt = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  return dateTimeFmt.format(ts);
}

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  return dateFmt.format(ts);
}

export function formatClockTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  return timeFmt.format(ts);
}

export function shortId(id: string, length = 10): string {
  if (id.length <= length) return id;
  return `${id.slice(0, length)}…`;
}

export function shortHash(hash: string): string {
  if (hash.length <= 14) return hash;
  return `${hash.slice(0, 8)}…${hash.slice(-4)}`;
}

export function commandLine(command: { command: string; args?: string[] }): string {
  const args = command.args ?? [];
  return [command.command, ...args]
    .map((part) => (/^[A-Za-z0-9_./:=@%+-]+$/.test(part) ? part : JSON.stringify(part)))
    .join(' ');
}

export function taskProgressPercent(counts: TaskStatusCounts): number {
  if (!counts.total) return 0;
  const done = counts.succeeded + counts.failed + counts.cancelled;
  return Math.round((done / counts.total) * 100);
}

export function pluralize(count: number, singular: string, plural?: string): string {
  return count === 1 ? singular : (plural ?? `${singular}s`);
}

export function describeEvent(event: { type: string; payload: Record<string, unknown> }): string {
  const p = event.payload ?? {};
  const task = typeof p.taskKey === 'string' ? p.taskKey : typeof p.key === 'string' ? p.key : 'task';
  const attempt = typeof p.attempt === 'number' ? ` (attempt ${p.attempt})` : '';
  const status = typeof p.status === 'string' ? p.status : '';
  switch (event.type) {
    case 'run.created':
      return 'Run created';
    case 'run.status':
      return `Run status changed${status ? ` → ${statusLabel(status)}` : ''}`;
    case 'run.completed':
      return `Run finished${status ? ` — ${statusLabel(status)}` : ''}`;
    case 'run.cancelled':
      return 'Run cancelled';
    case 'task.started':
      return `Task "${task}" started${attempt}`;
    case 'task.succeeded':
      return `Task "${task}" succeeded`;
    case 'task.failed':
      return `Task "${task}" failed${typeof p.error === 'string' ? `: ${p.error}` : ''}`;
    case 'task.retrying':
      return `Task "${task}" scheduled for retry`;
    case 'task.cancelled':
      return `Task "${task}" cancelled`;
    case 'task.waiting_approval':
      return `Task "${task}" waiting for approval`;
    case 'task.queued':
      return `Task "${task}" queued`;
    case 'approval.requested':
      return `Approval requested for "${task}"`;
    case 'approval.decided':
      return `Approval ${status ? statusLabel(status).toLowerCase() : 'decided'} for "${task}"`;
    default:
      return event.type;
  }
}

export function eventTone(type: string): Tone {
  if (type.includes('failed') || type === 'run.cancelled') return 'danger';
  if (type.includes('succeeded') || type === 'approval.decided' && type.includes('succeed')) return 'success';
  if (type.startsWith('approval') || type.includes('waiting')) return 'warning';
  if (type.includes('completed')) return 'success';
  if (type.includes('started') || type.includes('created') || type.includes('queued')) return 'info';
  return 'neutral';
}
