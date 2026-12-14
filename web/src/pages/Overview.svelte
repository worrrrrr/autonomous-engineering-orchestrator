<script lang="ts">
  import { onMount } from 'svelte';
  import type { ApiClient } from '../lib/client';
  import { errorMessage } from '../lib/errors';
  import {
    formatDateTime,
    formatDuration,
    runDurationMs,
    shortId,
    timeAgo,
  } from '../lib/format';
  import type { Approval, Run, TaskStatusCounts } from '../lib/types';
  import { computeTaskCounts } from '../lib/types';
  import Icon from '../components/Icon.svelte';
  import StatusPill from '../components/StatusPill.svelte';
  import TaskProgress from '../components/TaskProgress.svelte';

  interface Props {
    client: ApiClient;
  }

  let { client }: Props = $props();

  /** Server-side maximum page size for GET /api/runs. */
  const SAMPLE_LIMIT = 500;

  let runs = $state<Run[] | null>(null);
  let pending = $state<Approval[]>([]);
  let error = $state<string | null>(null);
  let loading = $state(true);
  let refreshing = $state(false);
  let nowMs = $state(Date.now());
  let inFlight = false;

  async function refresh(silent = false) {
    if (inFlight) return;
    inFlight = true;
    if (!silent) refreshing = true;
    try {
      const [runList, approvals] = await Promise.all([
        client.listRuns({ limit: SAMPLE_LIMIT }),
        client.listApprovals({ status: 'pending', limit: 1000 }),
      ]);
      runs = runList;
      pending = approvals;
      error = null;
    } catch (err) {
      if (!runs) error = errorMessage(err);
    } finally {
      loading = false;
      refreshing = false;
      inFlight = false;
    }
  }

  onMount(() => {
    void refresh(false);
    const tick = setInterval(() => {
      nowMs = Date.now();
    }, 1000);
    const poll = setInterval(() => {
      void refresh(true);
    }, 4000);
    return () => {
      clearInterval(tick);
      clearInterval(poll);
    };
  });

  const sortedRuns = $derived([...(runs ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));

  const stats = $derived.by(() => {
    const list = runs ?? [];
    const total = list.length;
    const running = list.filter((r) => r.status === 'running').length;
    const waiting = list.filter((r) => r.status === 'waiting_approval').length;
    const active = running + waiting;
    const succeeded = list.filter((r) => r.status === 'succeeded').length;
    const failed = list.filter((r) => r.status === 'failed').length;
    const cancelled = list.filter((r) => r.status === 'cancelled').length;
    const finished = succeeded + failed + cancelled;
    const rate = finished > 0 ? Math.round((succeeded / finished) * 100) : null;
    const sample = list.length;
    const truncated = sample >= SAMPLE_LIMIT;
    return { total, running, waiting, active, succeeded, failed, cancelled, finished, rate, sample, truncated };
  });

  const recentRuns = $derived(sortedRuns.slice(0, 8));

  function countsFor(run: Run): TaskStatusCounts {
    return run.taskCounts ?? computeTaskCounts([]);
  }

  function runName(runId: string): string {
    return runs?.find((r) => r.id === runId)?.name ?? runId;
  }
</script>

<div class="page">
  <div class="page-head">
    <div class="page-head-main">
      <span class="eyebrow"><Icon name="overview" size={13} /> Operations</span>
      <h1 class="page-title">Overview</h1>
      <p class="page-sub">A live snapshot of pipeline runs, approval gates, and high-level health.</p>
    </div>
    <div class="page-actions">
      <button type="button" class="btn btn-secondary btn-sm" onclick={() => void refresh(false)} disabled={refreshing}>
        <span class:spin={refreshing} class="refresh-icon"><Icon name="refresh" size={14} /></span>
        {refreshing ? 'Refreshing…' : 'Refresh'}
      </button>
      <a class="btn btn-primary btn-sm" href="#/new"><Icon name="plus" size={15} /> New run</a>
    </div>
  </div>

  {#if error && !runs}
    <div class="banner banner-danger" role="alert">
      <span class="banner-icon"><Icon name="alert" size={17} /></span>
      <div class="banner-body">
        <span class="banner-title">Could not load runs</span>
        <span class="banner-text">{error}</span>
        <div class="banner-actions">
          <button type="button" class="btn btn-secondary btn-sm" onclick={() => void refresh(false)}>Retry</button>
        </div>
      </div>
    </div>
  {:else if loading && !runs}
    <div class="stats-grid" aria-hidden="true">
      {#each Array(4) as _, i (i)}
        <div class="card stat-card skeleton-card">
          <div class="skeleton skeleton-text" style="width: 42%"></div>
          <div class="skeleton skeleton-value" style="width: 32%"></div>
          <div class="skeleton skeleton-text" style="width: 70%"></div>
        </div>
      {/each}
    </div>
    <div class="card table-card">
      <div class="card-head"><div class="skeleton skeleton-text" style="width: 140px"></div></div>
      <div class="skeleton-rows">
        {#each Array(5) as _, i (i)}
          <div class="skeleton skeleton-row"></div>
        {/each}
      </div>
    </div>
  {:else}
    <p class="stats-scope">
      <span class="stats-scope-icon"><Icon name="info" size={14} /></span>
      {#if stats.sample === 0}
        No runs loaded yet — stats will appear after the first run.
      {:else}
        Based on the latest {stats.sample} {stats.sample === 1 ? 'run' : 'runs'}{#if stats.truncated}
          (500-run maximum per request — older runs are not included)
        {/if}.
      {/if}
    </p>
    <div class="stats-grid">
      <div class="card stat-card">
        <div class="stat-top">
          <span class="stat-label">Total runs</span>
          <span class="icon-tile"><Icon name="runs" size={17} /></span>
        </div>
        <div class="stat-value">{stats.total}</div>
        <div class="stat-sub">{stats.succeeded} succeeded · {stats.failed} failed · {stats.cancelled} cancelled</div>
      </div>

      <div class="card stat-card">
        <div class="stat-top">
          <span class="stat-label">Active</span>
          <span class="icon-tile icon-tile-info"><Icon name="zap" size={17} /></span>
        </div>
        <div class="stat-value">{stats.active}</div>
        <div class="stat-sub">{stats.running} running now · {stats.waiting} awaiting approval</div>
      </div>

      <div class="card stat-card">
        <div class="stat-top">
          <span class="stat-label">Waiting approval</span>
          <span class="icon-tile icon-tile-warning"><Icon name="approvals" size={17} /></span>
        </div>
        <div class="stat-value">{stats.waiting}</div>
        <div class="stat-sub">
          {#if stats.waiting > 0}
            <a href="#/approvals" class="inline-link">Needs operator action →</a>
          {:else}
            No approvals waiting
          {/if}
        </div>
      </div>

      <div class="card stat-card">
        <div class="stat-top">
          <span class="stat-label">Success rate</span>
          <span class="icon-tile icon-tile-success"><Icon name="check" size={17} /></span>
        </div>
        <div class="stat-value">{stats.rate === null ? '—' : `${stats.rate}%`}</div>
        <div class="stat-sub">
          {#if stats.finished > 0}
            {stats.succeeded} of {stats.finished} finished runs
          {:else}
            No finished runs yet
          {/if}
        </div>
      </div>
    </div>

    {#if pending.length > 0}
      <section class="card attention-card" aria-labelledby="attention-title">
        <div class="attention-head">
          <div class="attention-title-wrap">
            <span class="icon-tile icon-tile-warning"><Icon name="lock" size={17} /></span>
            <div>
              <h2 id="attention-title" class="card-title">Awaiting your approval</h2>
              <p class="card-sub">{pending.length} {pending.length === 1 ? 'gate is' : 'gates are'} blocking {pending.length === 1 ? 'a task' : 'tasks'}</p>
            </div>
          </div>
          <a class="btn btn-secondary btn-sm" href="#/approvals">Review approvals <Icon name="arrow-right" size={14} /></a>
        </div>
        <ul class="attention-list">
          {#each pending.slice(0, 3) as approval (approval.id)}
            <li class="attention-item">
              <span class="attention-dot" aria-hidden="true"></span>
              <div class="attention-main">
                <div class="attention-line">
                  <span class="mono attention-task">{approval.taskKey}</span>
                  <span class="chip">{runName(approval.runId)}</span>
                </div>
                <span class="attention-reason">{approval.reason}</span>
              </div>
              <div class="attention-side">
                <span class="attention-time" title={formatDateTime(approval.requestedAt)}>{timeAgo(approval.requestedAt, nowMs)}</span>
                <a class="inline-link" href="#/runs/{encodeURIComponent(approval.runId)}">Open run →</a>
              </div>
            </li>
          {/each}
          {#if pending.length > 3}
            <li class="attention-more">+ {pending.length - 3} more pending</li>
          {/if}
        </ul>
      </section>
    {/if}

    <section class="card table-card" aria-labelledby="recent-title">
      <div class="card-head">
        <div>
          <h2 id="recent-title" class="card-title">Recent runs</h2>
          <p class="card-sub">
            Newest first · showing {recentRuns.length} of {stats.total} loaded {stats.total === 1 ? 'run' : 'runs'}{#if stats.truncated} (latest 500){/if}
          </p>
        </div>
        <a class="btn btn-ghost btn-sm" href="#/runs">View all runs <Icon name="arrow-right" size={14} /></a>
      </div>

      {#if sortedRuns.length === 0}
        <div class="empty-state">
          <span class="empty-icon"><Icon name="runs" size={22} /></span>
          <p class="empty-title">No runs yet</p>
          <p class="empty-text">Create your first pipeline run to see tasks, approvals, and live events flow through the console.</p>
          <div class="empty-actions">
            <a class="btn btn-primary btn-sm" href="#/new"><Icon name="plus" size={14} /> Create a run</a>
          </div>
        </div>
      {:else}
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th scope="col">Run</th>
                <th scope="col">Status</th>
                <th scope="col">Progress</th>
                <th scope="col" class="hide-sm">Duration</th>
                <th scope="col" class="hide-sm">Created</th>
                <th scope="col"><span class="sr-only">Open</span></th>
              </tr>
            </thead>
            <tbody>
              {#each recentRuns as run (run.id)}
                {@const counts = countsFor(run)}
                {@const done = counts.succeeded + counts.failed + counts.cancelled}
                <tr>
                  <td>
                    <div class="cell-primary">
                      <a class="run-link" href="#/runs/{encodeURIComponent(run.id)}">{run.name}</a>
                      <span class="cell-sub" title={run.id}>{shortId(run.id, 14)}</span>
                    </div>
                  </td>
                  <td><StatusPill status={run.status} sm /></td>
                  <td>
                    <div class="progress-cell">
                      <TaskProgress {counts} size="sm" />
                      <span class="progress-text mono">{done}/{counts.total || 0}</span>
                    </div>
                  </td>
                  <td class="hide-sm mono">{formatDuration(runDurationMs(run, nowMs))}</td>
                  <td class="hide-sm" title={formatDateTime(run.createdAt)}>{timeAgo(run.createdAt, nowMs)}</td>
                  <td class="action-cell">
                    <a class="row-action" href="#/runs/{encodeURIComponent(run.id)}" aria-label="Open run {run.name}">
                      <Icon name="chevron-right" size={16} />
                    </a>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </section>
  {/if}
</div>

<style>
  .stats-scope {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    margin: -4px 0 -6px;
    font-size: var(--text-xs);
    line-height: 1.5;
    color: var(--text-muted);
  }

  .stats-scope-icon {
    flex: none;
    display: inline-flex;
    margin-top: 1px;
    color: var(--accent);
  }

  .stats-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
    gap: 14px;
  }

  .stat-card {
    padding: 17px 18px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }

  .stat-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }

  .stat-label {
    font-size: var(--text-xs);
    font-weight: 650;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    color: var(--text-muted);
  }

  .stat-value {
    font-size: 30px;
    font-weight: 720;
    letter-spacing: -0.03em;
    line-height: 1.1;
    color: var(--text-primary);
    font-variant-numeric: tabular-nums;
  }

  .stat-sub {
    font-size: var(--text-xs);
    color: var(--text-muted);
    line-height: 1.5;
  }

  .skeleton-card {
    gap: 12px;
  }

  .skeleton-value {
    height: 28px;
    width: 90px;
  }

  .skeleton-rows {
    padding: 16px 20px;
  }

  .spin {
    animation: spin 0.8s linear infinite;
    display: inline-flex;
  }

  .refresh-icon {
    display: inline-flex;
  }

  .inline-link {
    color: var(--accent);
    font-weight: 600;
  }

  .inline-link:hover {
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .attention-card {
    border-color: var(--warning-border);
    overflow: hidden;
  }

  .attention-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 10px;
    padding: 14px 18px;
    background: var(--warning-soft);
    border-bottom: 1px solid var(--warning-border);
  }

  .attention-title-wrap {
    display: flex;
    align-items: center;
    gap: 11px;
    min-width: 0;
  }

  .attention-list {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .attention-item {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 18px;
    border-bottom: 1px solid var(--border-subtle);
  }

  .attention-item:last-child {
    border-bottom: 0;
  }

  .attention-dot {
    width: 8px;
    height: 8px;
    flex: none;
    border-radius: 50%;
    background: var(--warning);
    box-shadow: 0 0 0 4px var(--warning-soft);
  }

  .attention-main {
    min-width: 0;
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .attention-line {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 7px;
  }

  .attention-task {
    font-size: var(--text-sm);
    font-weight: 650;
    color: var(--text-primary);
  }

  .attention-reason {
    font-size: var(--text-xs);
    color: var(--text-secondary);
    word-break: break-word;
  }

  .attention-side {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 2px;
    flex: none;
    font-size: var(--text-xs);
  }

  .attention-time {
    color: var(--text-muted);
    white-space: nowrap;
  }

  .attention-more {
    padding: 9px 18px;
    font-size: var(--text-xs);
    color: var(--text-muted);
    background: var(--bg-surface-2);
  }

  .progress-cell {
    display: flex;
    align-items: center;
    gap: 9px;
    min-width: 130px;
    max-width: 220px;
  }

  .progress-cell > :global(.task-progress) {
    flex: 1;
  }

  .progress-text {
    font-size: 11.5px;
    color: var(--text-secondary);
    white-space: nowrap;
  }

  .action-cell {
    text-align: right;
    width: 46px;
  }

  @media (max-width: 680px) {
    .hide-sm {
      display: none;
    }

    .attention-item {
      align-items: flex-start;
      flex-wrap: wrap;
    }

    .attention-side {
      flex-direction: row;
      align-items: center;
      gap: 10px;
      padding-left: 20px;
    }
  }
</style>
