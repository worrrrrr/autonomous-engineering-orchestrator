<script lang="ts">
  import { onMount } from 'svelte';
  import type { ApiClient, StreamStatus } from '../lib/client';
  import { ApiError, errorMessage } from '../lib/errors';
  import {
    describeEvent,
    eventTone,
    formatDateTime,
    formatDuration,
    runDurationMs,
    taskProgressPercent,
    timeAgo,
  } from '../lib/format';
  import type { Approval, Attempt, RunDetail, RunEvent, Task, TaskStatusCounts, ToastKind } from '../lib/types';
  import { computeTaskCounts, isTerminalRunStatus } from '../lib/types';
  import Icon from '../components/Icon.svelte';
  import StatusPill from '../components/StatusPill.svelte';
  import TaskCard from '../components/TaskCard.svelte';
  import TaskProgress from '../components/TaskProgress.svelte';

  interface Props {
    client: ApiClient;
    id: string;
    canOperate: boolean;
    notify: (kind: ToastKind, message: string) => void;
  }

  let { client, id, canOperate, notify }: Props = $props();

  const EMPTY_COUNTS: TaskStatusCounts = {
    pending: 0,
    running: 0,
    waiting_approval: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    total: 0,
  };

  let detail = $state<RunDetail | null>(null);
  let loading = $state(true);
  let error = $state<string | null>(null);
  let liveError = $state<string | null>(null);
  let nowMs = $state(Date.now());
  let events = $state<RunEvent[]>([]);
  let streamStatus = $state<StreamStatus>('connecting');
  let attemptsByTask = $state<Record<string, Attempt[]>>({});
  let expanded = $state<Record<string, boolean>>({});
  let notes = $state<Record<string, string>>({});
  let deciding = $state<string | null>(null);
  let cancelArmed = $state(false);
  let cancelBusy = $state(false);
  let copiedId = $state(false);

  let stopped = false;
  let stopStream: (() => void) | null = null;
  let refreshInFlight = false;
  let refreshQueued = false;
  let refreshDebounce: ReturnType<typeof setTimeout> | null = null;
  let cancelTimer: ReturnType<typeof setTimeout> | null = null;
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  function handleEvent(ev: RunEvent) {
    if (stopped) return;
    const next = [...events.filter((e) => e.seq !== ev.seq), ev].sort((a, b) => a.seq - b.seq).slice(-80);
    events = next;
    if (refreshDebounce) clearTimeout(refreshDebounce);
    refreshDebounce = setTimeout(() => {
      refreshDebounce = null;
      void refresh(true);
    }, 140);
  }

  async function loadAttempts(taskId: string, silent = false) {
    try {
      const list = await client.getAttempts(id, taskId);
      if (stopped) return;
      attemptsByTask = { ...attemptsByTask, [taskId]: list };
    } catch (err) {
      if (!silent && !stopped) notify('error', `Could not load attempt logs: ${errorMessage(err)}`);
    }
  }

  async function refresh(silent = false) {
    if (refreshInFlight) {
      refreshQueued = true;
      return;
    }
    refreshInFlight = true;
    if (!silent && !detail) loading = true;
    try {
      const next = await client.getRun(id);
      if (stopped) return;
      detail = next;
      error = null;
      liveError = null;
      const openIds = Object.keys(expanded).filter((taskId) => expanded[taskId]);
      await Promise.all(openIds.map((taskId) => loadAttempts(taskId, true)));
    } catch (err) {
      if (stopped) return;
      if (!detail) {
        error = errorMessage(err);
      } else if (!silent) {
        liveError = errorMessage(err);
      }
      if (err instanceof ApiError && err.status === 404) {
        error = errorMessage(err);
        detail = null;
      }
    } finally {
      if (!stopped) loading = false;
      refreshInFlight = false;
      if (refreshQueued && !stopped) {
        refreshQueued = false;
        void refresh(true);
      }
    }
  }

  onMount(() => {
    void refresh(false);
    const tick = setInterval(() => {
      nowMs = Date.now();
    }, 1000);

    stopStream = client.streamRun(id, 0, {
      onEvent: handleEvent,
      onStatus(status) {
        if (!stopped) streamStatus = status;
      },
      onError() {
        /* polling continues as a fallback */
      },
    });

    const poll = setInterval(() => {
      if (detail && !isTerminalRunStatus(detail.run.status)) void refresh(true);
    }, 3000);

    return () => {
      stopped = true;
      clearInterval(tick);
      clearInterval(poll);
      if (stopStream) stopStream();
      if (refreshDebounce) clearTimeout(refreshDebounce);
      if (cancelTimer) clearTimeout(cancelTimer);
      if (copyTimer) clearTimeout(copyTimer);
    };
  });

  const run = $derived(detail?.run ?? null);
  const active = $derived(run ? !isTerminalRunStatus(run.status) : false);
  const counts = $derived(run?.taskCounts ?? (detail ? computeTaskCounts(detail.tasks) : EMPTY_COUNTS));
  const pendingApprovals = $derived((detail?.approvals ?? []).filter((a) => a.status === 'pending'));
  const decidedApprovals = $derived((detail?.approvals ?? []).filter((a) => a.status !== 'pending'));
  const progressPercent = $derived(taskProgressPercent(counts));
  const eventList = $derived([...events].reverse().slice(0, 12));

  const streamLabel = $derived.by(() => {
    if (run && isTerminalRunStatus(run.status)) return 'Stream closed';
    switch (streamStatus) {
      case 'open':
        return 'Live updates';
      case 'connecting':
        return 'Connecting…';
      case 'reconnecting':
        return 'Reconnecting…';
      case 'closed':
        return 'Polling fallback';
      default:
        return 'Connecting…';
    }
  });

  const streamTone = $derived.by(() => {
    if (run && isTerminalRunStatus(run.status)) return 'neutral';
    if (streamStatus === 'open') return 'info';
    if (streamStatus === 'connecting' || streamStatus === 'reconnecting') return 'warning';
    return 'neutral';
  });

  interface TaskStage {
    stage: number;
    tasks: Task[];
    deps: string[];
  }

  const stages = $derived.by((): TaskStage[] => {
    const tasks = detail?.tasks ?? [];
    if (tasks.length === 0) return [];
    const byKey = new Map(tasks.map((t) => [t.key, t]));
    const memo = new Map<string, number>();
    const visiting = new Set<string>();
    const depthOf = (key: string): number => {
      const cached = memo.get(key);
      if (cached !== undefined) return cached;
      if (visiting.has(key)) return 0;
      const task = byKey.get(key);
      if (!task) return 0;
      visiting.add(key);
      let depth = 0;
      for (const dep of task.dependsOn) {
        if (byKey.has(dep)) depth = Math.max(depth, depthOf(dep) + 1);
      }
      visiting.delete(key);
      memo.set(key, depth);
      return depth;
    };
    const grouped = new Map<number, Task[]>();
    for (const task of tasks) {
      const depth = depthOf(task.key);
      const bucket = grouped.get(depth) ?? [];
      bucket.push(task);
      grouped.set(depth, bucket);
    }
    return [...grouped.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([stage, list]) => {
        const deps = new Set<string>();
        for (const task of list) {
          for (const dep of task.dependsOn) deps.add(dep);
        }
        return { stage, tasks: list, deps: [...deps] };
      });
  });

  function attemptsFor(task: Task): Attempt[] {
    return attemptsByTask[task.id] ?? detail?.attempts.filter((a) => a.taskId === task.id) ?? [];
  }

  function toggleTask(taskId: string) {
    const next = !expanded[taskId];
    expanded = { ...expanded, [taskId]: next };
    if (next) void loadAttempts(taskId, false);
  }

  async function decide(approval: Approval, action: 'approve' | 'reject') {
    if (deciding || !canOperate) return;
    deciding = approval.id;
    try {
      const note = (notes[approval.id] ?? '').trim();
      if (action === 'approve') await client.approve(approval.id, note || undefined);
      else await client.reject(approval.id, note || undefined);
      notes = { ...notes, [approval.id]: '' };
      notify(
        'success',
        action === 'approve'
          ? `Approved "${approval.taskKey}" — task queued.`
          : `Rejected "${approval.taskKey}" — run marked failed.`,
      );
      await refresh(true);
    } catch (err) {
      notify('error', errorMessage(err));
    } finally {
      deciding = null;
    }
  }

  function armCancel() {
    if (!canOperate || cancelBusy) return;
    cancelArmed = !cancelArmed;
    if (cancelArmed) {
      if (cancelTimer) clearTimeout(cancelTimer);
      cancelTimer = setTimeout(() => {
        cancelArmed = false;
        cancelTimer = null;
      }, 6000);
    }
  }

  async function confirmCancel() {
    if (cancelBusy || !canOperate) return;
    cancelBusy = true;
    try {
      await client.cancelRun(id);
      cancelArmed = false;
      if (cancelTimer) {
        clearTimeout(cancelTimer);
        cancelTimer = null;
      }
      notify('success', 'Run cancelled.');
      await refresh(true);
    } catch (err) {
      notify('error', errorMessage(err));
    } finally {
      cancelBusy = false;
    }
  }

  async function copyRunId() {
    try {
      await navigator.clipboard.writeText(id);
      copiedId = true;
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copiedId = false;
        copyTimer = null;
      }, 1500);
    } catch {
      copiedId = false;
    }
  }

  function retry() {
    error = null;
    detail = null;
    loading = true;
    void refresh(false);
  }
</script>

<div class="page">
  <a class="back-link" href="#/runs"><Icon name="arrow-left" size={15} /> All runs</a>

  {#if loading && !detail}
    <div class="card hero-skeleton" aria-hidden="true">
      <div class="skeleton skeleton-text" style="width: 120px"></div>
      <div class="skeleton" style="width: 46%; height: 28px"></div>
      <div class="skeleton skeleton-text" style="width: 70%"></div>
    </div>
    <div class="card card-pad" aria-hidden="true">
      <div class="skeleton skeleton-text" style="width: 160px; margin-bottom: 14px"></div>
      <div class="skeleton" style="height: 10px; margin-bottom: 20px"></div>
      {#each Array.from({ length: 3 }) as _, i (i)}
        <div class="skeleton skeleton-row"></div>
      {/each}
    </div>
  {:else if error && !detail}
    <div class="banner banner-danger" role="alert">
      <span class="banner-icon"><Icon name="alert" size={17} /></span>
      <div class="banner-body">
        <span class="banner-title">Could not load this run</span>
        <span class="banner-text">{error}</span>
        <div class="banner-actions">
          <button type="button" class="btn btn-secondary btn-sm" onclick={retry}>Retry</button>
          <a class="btn btn-ghost btn-sm" href="#/runs">Back to runs</a>
        </div>
      </div>
    </div>
  {:else if detail && run}
    <header class="card run-hero">
      <div class="hero-main">
        <div class="title-row">
          <h1 class="run-title">{run.name}</h1>
          <StatusPill status={run.status} />
        </div>
        {#if run.description}
          <p class="run-desc">{run.description}</p>
        {/if}
        <div class="run-meta-row">
          <span class="meta-item">
            <Icon name="layers" size={14} />
            <span class="id-text mono" title={run.id}>{run.id}</span>
            <button type="button" class="copy-inline" onclick={copyRunId} aria-label="Copy run id">
              <Icon name={copiedId ? 'check' : 'copy'} size={12} /> {copiedId ? 'Copied' : 'Copy'}
            </button>
          </span>
          <span class="meta-item" title={formatDateTime(run.createdAt)}>
            <Icon name="clock" size={14} /> created {timeAgo(run.createdAt, nowMs)}
          </span>
          <span class="meta-item">
            <Icon name="refresh" size={14} /> duration <span class="mono">{formatDuration(runDurationMs(run, nowMs))}</span>
          </span>
          <span class="meta-item">
            <Icon name="layers" size={14} /> concurrency <span class="mono">{run.concurrency}</span>
          </span>
          <span class="pill pill-{streamTone} pill-sm" class:pill-pulse={active && streamStatus === 'open'}>
            <span class="pill-dot" aria-hidden="true"></span>{streamLabel}
          </span>
        </div>
      </div>
      <div class="hero-side">
        {#if active}
          {#if !cancelArmed}
            <button
              type="button"
              class="btn btn-danger"
              onclick={armCancel}
              disabled={!canOperate || cancelBusy}
              title={!canOperate ? 'Requires operator role' : 'Cancel this run'}
            >
              <Icon name="ban" size={15} /> Cancel run
            </button>
          {:else}
            <button type="button" class="btn btn-danger-solid" onclick={confirmCancel} disabled={cancelBusy}>
              {#if cancelBusy}
                <span class="spinner" aria-hidden="true"></span> Cancelling…
              {:else}
                <Icon name="ban" size={15} /> Confirm cancel
              {/if}
            </button>
            <button type="button" class="btn btn-ghost" onclick={armCancel} disabled={cancelBusy}>Keep running</button>
          {/if}
          {#if !canOperate}
            <span class="role-hint">Requires operator role</span>
          {/if}
        {/if}
      </div>
    </header>

    {#if run.error}
      <div class="banner banner-danger" role="alert">
        <span class="banner-icon"><Icon name="alert" size={17} /></span>
        <div class="banner-body">
          <span class="banner-title">{run.status === 'failed' ? 'Run failed' : 'Run error'}</span>
          <span class="banner-text">{run.error}</span>
        </div>
      </div>
    {/if}

    {#if liveError}
      <div class="banner banner-warning" role="status">
        <span class="banner-icon"><Icon name="alert" size={16} /></span>
        <div class="banner-body">
          <span class="banner-text">Refresh failed, showing the last known state: {liveError}</span>
        </div>
      </div>
    {/if}

    {#if pendingApprovals.length > 0}
      <section class="card approval-panel" aria-labelledby="approval-panel-title">
        <div class="approval-head">
          <span class="icon-tile icon-tile-warning"><Icon name="lock" size={18} /></span>
          <div>
            <h2 id="approval-panel-title" class="card-title">Approval required</h2>
            <p class="card-sub">Execution is paused until an operator approves or rejects.</p>
          </div>
        </div>
        {#each pendingApprovals as approval (approval.id)}
          <div class="approval-item">
            <div class="approval-main">
              <div class="approval-line">
                <span class="chip chip-mono">{approval.taskKey}</span>
                <StatusPill status={approval.status} sm />
                <span class="muted approval-time" title={formatDateTime(approval.requestedAt)}>requested {timeAgo(approval.requestedAt, nowMs)}</span>
              </div>
              <p class="approval-reason">{approval.reason}</p>
              <label class="sr-only" for="note-{approval.id}">Decision note for {approval.taskKey} (optional)</label>
              <input
                id="note-{approval.id}"
                class="input"
                type="text"
                placeholder="Optional note (recorded in the audit log)"
                bind:value={notes[approval.id]}
                disabled={deciding !== null || !canOperate}
              />
            </div>
            <div class="approval-actions">
              <button
                type="button"
                class="btn btn-success"
                onclick={() => void decide(approval, 'approve')}
                disabled={deciding !== null || !canOperate}
                title={!canOperate ? 'Requires operator role' : `Approve ${approval.taskKey}`}
              >
                {#if deciding === approval.id}
                  <span class="spinner" aria-hidden="true"></span> Working…
                {:else}
                  <Icon name="check" size={15} /> Approve
                {/if}
              </button>
              <button
                type="button"
                class="btn btn-danger"
                onclick={() => void decide(approval, 'reject')}
                disabled={deciding !== null || !canOperate}
                title={!canOperate ? 'Requires operator role' : `Reject ${approval.taskKey}`}
              >
                <Icon name="x" size={15} /> Reject
              </button>
            </div>
          </div>
        {/each}
        {#if !canOperate}
          <p class="approval-footnote">Your API key has the viewer role. An operator or admin key is required to approve or reject.</p>
        {/if}
      </section>
    {/if}

    <section class="card card-pad progress-card" aria-label="Task progress">
      <div class="progress-head">
        <div>
          <h2 class="card-title">Task progress</h2>
          <p class="card-sub">
            {counts.succeeded + counts.failed + counts.cancelled} of {counts.total} tasks finished · {progressPercent}%
          </p>
        </div>
        <span class="progress-pct">{progressPercent}%</span>
      </div>
      <TaskProgress {counts} showLegend />
    </section>

    <div class="detail-layout">
      <div class="tasks-column">
        <div class="section-head">
          <div>
            <h2 class="section-heading">Tasks</h2>
            <p class="section-sub">
              {detail.tasks.length} {detail.tasks.length === 1 ? 'task' : 'tasks'} across {stages.length}
              {stages.length === 1 ? 'stage' : 'stages'} — ordered by dependency depth
            </p>
          </div>
        </div>

        {#if detail.tasks.length === 0}
          <div class="card empty-state">
            <span class="empty-icon"><Icon name="layers" size={22} /></span>
            <p class="empty-title">No tasks in this run</p>
            <p class="empty-text">The pipeline definition did not include any tasks.</p>
          </div>
        {:else}
          {#each stages as group (group.stage)}
            <section class="stage" aria-label="Stage {group.stage + 1}">
              <div class="stage-head">
                <span class="stage-label">Stage {group.stage + 1}</span>
                {#if group.deps.length > 0}
                  <span class="stage-deps">
                    <span class="muted">after</span>
                    {#each group.deps as dep (dep)}
                      <span class="chip chip-mono">{dep}</span>
                    {/each}
                  </span>
                {:else}
                  <span class="stage-deps muted">no dependencies — ready first</span>
                {/if}
              </div>
              <div class="stage-tasks">
                {#each group.tasks as task (task.id)}
                  <TaskCard
                    {task}
                    attempts={attemptsFor(task)}
                    expanded={Boolean(expanded[task.id])}
                    onToggle={() => toggleTask(task.id)}
                    {nowMs}
                  />
                {/each}
              </div>
            </section>
          {/each}
        {/if}
      </div>

      <aside class="side-column">
        <section class="card card-pad info-card" aria-label="Run details">
          <h2 class="card-title">Run details</h2>
          <dl class="info-list">
            <div><dt>Status</dt><dd><StatusPill status={run.status} sm /></dd></div>
            <div><dt>Created</dt><dd>{formatDateTime(run.createdAt)}</dd></div>
            <div><dt>Started</dt><dd>{formatDateTime(run.startedAt)}</dd></div>
            <div><dt>Finished</dt><dd>{formatDateTime(run.finishedAt)}</dd></div>
            <div><dt>Duration</dt><dd class="mono">{formatDuration(runDurationMs(run, nowMs))}</dd></div>
            <div><dt>Concurrency</dt><dd class="mono">{run.concurrency}</dd></div>
            {#if run.budget.maxDurationMs !== undefined}
              <div><dt>Max duration</dt><dd class="mono">{formatDuration(run.budget.maxDurationMs)}</dd></div>
            {/if}
            {#if run.budget.maxTaskAttempts !== undefined}
              <div><dt>Max attempts</dt><dd class="mono">{run.budget.maxTaskAttempts}</dd></div>
            {/if}
            {#if run.budget.maxCostUsd !== undefined}
              <div><dt>Max cost</dt><dd class="mono">${run.budget.maxCostUsd}</dd></div>
            {/if}
            {#if Object.keys(run.metadata).length > 0}
              <div class="meta-row">
                <dt>Metadata</dt>
                <dd><code class="meta-json">{JSON.stringify(run.metadata)}</code></dd>
              </div>
            {/if}
          </dl>
        </section>

        {#if decidedApprovals.length > 0}
          <section class="card card-pad info-card" aria-label="Decided approvals">
            <h2 class="card-title">Decided approvals</h2>
            <ul class="decided-list">
              {#each decidedApprovals as approval (approval.id)}
                <li class="decided-item">
                  <div class="decided-top">
                    <span class="mono decided-task">{approval.taskKey}</span>
                    <StatusPill status={approval.status} sm />
                  </div>
                  {#if approval.note}
                    <p class="decided-note">“{approval.note}”</p>
                  {/if}
                  <p class="decided-meta" title={formatDateTime(approval.decidedAt)}>
                    {approval.decidedBy ?? 'system'} · {timeAgo(approval.decidedAt, nowMs)}
                  </p>
                </li>
              {/each}
            </ul>
          </section>
        {/if}

        <section class="card info-card" aria-label="Activity">
          <div class="card-head">
            <div>
              <h2 class="card-title">Activity</h2>
              <p class="card-sub">Events from the run stream</p>
            </div>
            <span class="chip chip-mono">{events.length}</span>
          </div>
          {#if eventList.length === 0}
            <p class="events-empty muted">No events received yet.</p>
          {:else}
            <ol class="events-list">
              {#each eventList as ev (ev.seq)}
                <li class="event-item">
                  <span class="event-dot event-{eventTone(ev.type)}" aria-hidden="true"></span>
                  <div class="event-main">
                    <span class="event-text">{describeEvent(ev)}</span>
                    <span class="event-time" title={formatDateTime(ev.ts)}>#{ev.seq} · {timeAgo(ev.ts, nowMs)}</span>
                  </div>
                </li>
              {/each}
            </ol>
          {/if}
        </section>
      </aside>
    </div>
  {/if}
</div>

<style>
  .hero-skeleton {
    padding: 22px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .run-hero {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 16px;
    padding: 20px 22px;
    background: linear-gradient(135deg, var(--bg-surface), var(--bg-surface-2));
  }

  .hero-main {
    min-width: 0;
    flex: 1 1 320px;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }

  .title-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 10px;
  }

  .run-title {
    font-size: var(--text-2xl);
    font-weight: 720;
    letter-spacing: -0.025em;
    line-height: 1.15;
    color: var(--text-primary);
    word-break: break-word;
  }

  .run-desc {
    font-size: var(--text-sm);
    line-height: 1.55;
    color: var(--text-secondary);
    max-width: 76ch;
  }

  .run-meta-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 14px;
    font-size: var(--text-xs);
    color: var(--text-muted);
  }

  .meta-item {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
  }

  .id-text {
    max-width: 230px;
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--text-secondary);
  }

  .hero-side {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    flex: none;
  }

  .role-hint {
    font-size: var(--text-xs);
    color: var(--text-muted);
    width: 100%;
    text-align: right;
  }

  .progress-card {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .progress-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
  }

  .progress-pct {
    font-size: var(--text-xl);
    font-weight: 720;
    letter-spacing: -0.02em;
    color: var(--text-primary);
    font-variant-numeric: tabular-nums;
  }

  .approval-panel {
    border-color: var(--warning-border);
    overflow: hidden;
    box-shadow: var(--shadow-md);
  }

  .approval-head {
    display: flex;
    align-items: center;
    gap: 11px;
    padding: 14px 18px;
    background: var(--warning-soft);
    border-bottom: 1px solid var(--warning-border);
  }

  .approval-item {
    display: flex;
    align-items: flex-end;
    flex-wrap: wrap;
    gap: 14px;
    padding: 16px 18px;
    border-bottom: 1px solid var(--border-subtle);
  }

  .approval-item:last-of-type {
    border-bottom: 0;
  }

  .approval-main {
    flex: 1 1 300px;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .approval-line {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }

  .approval-time {
    font-size: var(--text-xs);
  }

  .approval-reason {
    font-size: var(--text-sm);
    color: var(--text-secondary);
    line-height: 1.5;
  }

  .approval-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: none;
  }

  .approval-footnote {
    padding: 10px 18px 14px;
    font-size: var(--text-xs);
    color: var(--text-muted);
  }

  .detail-layout {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 320px;
    gap: 18px;
    align-items: start;
  }

  .tasks-column {
    display: flex;
    flex-direction: column;
    gap: 16px;
    min-width: 0;
  }

  .section-head {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 10px;
  }

  .section-heading {
    font-size: var(--text-lg);
    font-weight: 680;
    letter-spacing: -0.015em;
    color: var(--text-primary);
  }

  .section-sub {
    margin-top: 2px;
    font-size: var(--text-xs);
    color: var(--text-muted);
  }

  .stage {
    display: flex;
    flex-direction: column;
    gap: 9px;
  }

  .stage-head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    padding-left: 2px;
  }

  .stage-label {
    font-size: 10.5px;
    font-weight: 750;
    letter-spacing: 0.09em;
    text-transform: uppercase;
    color: var(--text-secondary);
    padding: 3px 8px;
    border-radius: 6px;
    background: var(--bg-elevated);
    border: 1px solid var(--border);
  }

  .stage-deps {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 5px;
    font-size: var(--text-xs);
  }

  .stage-tasks {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-left: 10px;
    border-left: 2px solid var(--border-subtle);
    margin-left: 6px;
  }

  .side-column {
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
    position: sticky;
    top: calc(var(--topbar-height) + 14px);
  }

  .info-card {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .info-list {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .info-list > div {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    font-size: var(--text-xs);
  }

  .info-list dt {
    color: var(--text-muted);
    flex: none;
  }

  .info-list dd {
    margin: 0;
    color: var(--text-secondary);
    text-align: right;
    min-width: 0;
    word-break: break-word;
  }

  .meta-row {
    flex-direction: column;
    align-items: flex-start !important;
    gap: 4px !important;
  }

  .meta-json {
    display: block;
    padding: 6px 8px;
    border-radius: var(--radius-xs);
    background: var(--bg-code);
    border: 1px solid var(--border);
    font-size: 11px;
    line-height: 1.5;
    color: var(--text-secondary);
    text-align: left;
    word-break: break-all;
  }

  .decided-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .decided-item {
    padding: 10px 11px;
    border-radius: var(--radius-sm);
    background: var(--bg-inset);
    border: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 5px;
  }

  .decided-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .decided-task {
    font-size: var(--text-xs);
    font-weight: 600;
    color: var(--text-primary);
  }

  .decided-note {
    font-size: var(--text-xs);
    color: var(--text-secondary);
    line-height: 1.5;
    font-style: italic;
  }

  .decided-meta {
    font-size: 11px;
    color: var(--text-muted);
  }

  .events-empty {
    padding: 16px 20px 20px;
    font-size: var(--text-sm);
  }

  .events-list {
    list-style: none;
    margin: 0;
    padding: 6px 16px 16px;
    display: flex;
    flex-direction: column;
    gap: 11px;
    max-height: 440px;
    overflow-y: auto;
  }

  .event-item {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    min-width: 0;
  }

  .event-dot {
    flex: none;
    width: 7px;
    height: 7px;
    margin-top: 5px;
    border-radius: 50%;
    background: var(--neutral);
  }

  .event-success {
    background: var(--success);
  }

  .event-danger {
    background: var(--danger);
  }

  .event-warning {
    background: var(--warning);
  }

  .event-info {
    background: var(--info);
  }

  .event-accent {
    background: var(--accent);
  }

  .event-main {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .event-text {
    font-size: var(--text-xs);
    line-height: 1.45;
    color: var(--text-secondary);
    word-break: break-word;
  }

  .event-time {
    font-size: 11px;
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
  }

  @media (max-width: 1080px) {
    .detail-layout {
      grid-template-columns: minmax(0, 1fr);
    }

    .side-column {
      position: static;
    }
  }

  @media (max-width: 620px) {
    .run-hero {
      padding: 16px;
    }

    .run-title {
      font-size: var(--text-xl);
    }

    .approval-item {
      padding: 14px;
      align-items: stretch;
    }

    .approval-actions {
      width: 100%;
    }

    .approval-actions .btn {
      flex: 1;
    }

    .hero-side {
      width: 100%;
    }

    .stage-tasks {
      padding-left: 6px;
      margin-left: 2px;
    }
  }
</style>
