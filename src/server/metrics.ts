/**
 * Prometheus text-format metrics for the AEO server.
 */
import type { Store } from '../core/store.ts';

export type HttpRequestCounters = Map<string, number>;

export function recordHttpRequest(counters: HttpRequestCounters, method: string, status: number): void {
  const m = String(method || 'GET').toUpperCase();
  const key = `${m} ${status}`;
  counters.set(key, (counters.get(key) ?? 0) + 1);
}

export function escapeLabelValue(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/"/g, '\\"');
}

const RUN_STATUSES = ['running', 'waiting_approval', 'succeeded', 'failed', 'cancelled'] as const;
const TASK_STATUSES = [
  'pending',
  'running',
  'waiting_approval',
  'succeeded',
  'failed',
  'cancelled',
] as const;

function sortedCounts(
  stats: Record<string, number>,
  known: readonly string[],
): Array<[string, number]> {
  const map = new Map<string, number>();
  for (const status of known) map.set(status, 0);
  for (const [status, count] of Object.entries(stats)) {
    if (typeof count === 'number' && Number.isFinite(count)) map.set(status, count);
  }
  return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

export function renderMetrics(
  store: Store,
  counters: HttpRequestCounters,
  options: { metricsError?: boolean } = {},
): string {
  const lines: string[] = [];
  let stats: { runsByStatus: Record<string, number>; tasksByStatus: Record<string, number>; attemptsTotal: number };
  try {
    stats = store.getStats();
  } catch {
    stats = { runsByStatus: {}, tasksByStatus: {}, attemptsTotal: 0 };
  }
  const runs = stats.runsByStatus ?? {};
  const tasks = stats.tasksByStatus ?? {};
  const attemptsTotal = Number.isFinite(stats.attemptsTotal) ? stats.attemptsTotal : 0;
  const inFlight = Number.isFinite(tasks.running) ? tasks.running : 0;

  lines.push('# HELP aeo_runs_by_status Current number of runs by status.');
  lines.push('# TYPE aeo_runs_by_status gauge');
  for (const [status, count] of sortedCounts(runs, RUN_STATUSES)) {
    lines.push(`aeo_runs_by_status{status="${escapeLabelValue(status)}"} ${count}`);
  }

  lines.push('# HELP aeo_tasks_by_status Current number of tasks by status.');
  lines.push('# TYPE aeo_tasks_by_status gauge');
  for (const [status, count] of sortedCounts(tasks, TASK_STATUSES)) {
    lines.push(`aeo_tasks_by_status{status="${escapeLabelValue(status)}"} ${count}`);
  }

  lines.push('# HELP aeo_attempts_total Total number of task attempts.');
  lines.push('# TYPE aeo_attempts_total gauge');
  lines.push(`aeo_attempts_total ${attemptsTotal}`);

  lines.push('# HELP aeo_http_requests_total Total HTTP requests by method and status.');
  lines.push('# TYPE aeo_http_requests_total counter');
  const requestEntries = [...counters.entries()]
    .map(([key, value]) => {
      const space = key.indexOf(' ');
      const method = space >= 0 ? key.slice(0, space) : key;
      const status = space >= 0 ? key.slice(space + 1) : 'unknown';
      return { method, status, value };
    })
    .sort((a, b) => `${a.method} ${a.status}`.localeCompare(`${b.method} ${b.status}`));
  if (requestEntries.length === 0) {
    lines.push('aeo_http_requests_total{method="GET",status="200"} 0');
  } else {
    for (const entry of requestEntries) {
      lines.push(
        `aeo_http_requests_total{method="${escapeLabelValue(entry.method)}",status="${escapeLabelValue(entry.status)}"} ${entry.value}`,
      );
    }
  }

  lines.push('# HELP aeo_tasks_in_flight Number of tasks currently running.');
  lines.push('# TYPE aeo_tasks_in_flight gauge');
  lines.push(`aeo_tasks_in_flight ${inFlight}`);

  if (options.metricsError) {
    lines.push('# aeo_metrics_error 1');
  }

  return `${lines.join('\n')}\n`;
}
