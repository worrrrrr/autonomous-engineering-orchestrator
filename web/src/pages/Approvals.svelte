<script lang="ts">
  import { onMount } from 'svelte';
  import type { ApiClient } from '../lib/client';
  import { errorMessage } from '../lib/errors';
  import { formatDateTime, shortId, timeAgo } from '../lib/format';
  import type { Approval, ToastKind } from '../lib/types';
  import Icon from '../components/Icon.svelte';
  import StatusPill from '../components/StatusPill.svelte';

  interface Props {
    client: ApiClient;
    canOperate: boolean;
    notify: (kind: ToastKind, message: string) => void;
  }

  let { client, canOperate, notify }: Props = $props();

  type View = 'pending' | 'all';

  let view = $state<View>('pending');
  let approvals = $state<Approval[] | null>(null);
  let runNames = $state<Record<string, string>>({});
  let loading = $state(true);
  let refreshing = $state(false);
  let error = $state<string | null>(null);
  let deciding = $state<string | null>(null);
  let notes = $state<Record<string, string>>({});
  let nowMs = $state(Date.now());

  let stopped = false;
  let inFlight = false;
  let requestSeq = 0;

  async function load(silent = false) {
    if (inFlight) return;
    inFlight = true;
    const seq = ++requestSeq;
    if (!silent) refreshing = true;
    try {
      const [list, runs] = await Promise.all([
        client.listApprovals(view === 'pending' ? { status: 'pending', limit: 1000 } : { limit: 1000 }),
        client.listRuns({ limit: 200 }),
      ]);
      if (stopped || seq !== requestSeq) return;
      approvals = list;
      const names: Record<string, string> = {};
      for (const run of runs) names[run.id] = run.name;
      runNames = names;
      error = null;
    } catch (err) {
      if (stopped || seq !== requestSeq) return;
      if (!approvals) error = errorMessage(err);
      else if (!silent) error = errorMessage(err);
    } finally {
      if (seq === requestSeq) {
        loading = false;
        refreshing = false;
        inFlight = false;
      }
    }
  }

  onMount(() => {
    void load(false);
    const tick = setInterval(() => {
      nowMs = Date.now();
    }, 1000);
    const poll = setInterval(() => {
      void load(true);
    }, 5000);
    return () => {
      stopped = true;
      clearInterval(tick);
      clearInterval(poll);
    };
  });

  function setView(next: View) {
    if (view === next) return;
    view = next;
    void load(false);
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
      await load(true);
    } catch (err) {
      notify('error', errorMessage(err));
    } finally {
      deciding = null;
    }
  }

  const list = $derived(approvals ?? []);
  const pendingCount = $derived(
    view === 'pending' ? list.length : list.filter((a) => a.status === 'pending').length,
  );

  function runLabel(runId: string): string {
    return runNames[runId] ?? shortId(runId, 16);
  }
</script>

<div class="page">
  <div class="page-head">
    <div class="page-head-main">
      <span class="eyebrow"><Icon name="approvals" size={13} /> Human in the loop</span>
      <h1 class="page-title">Approvals</h1>
      <p class="page-sub">Review tasks paused behind an approval gate. Approving queues the task; rejecting fails the run.</p>
    </div>
    <div class="page-actions">
      <button type="button" class="btn btn-secondary btn-sm" onclick={() => void load(false)} disabled={refreshing}>
        <span class:spin={refreshing} class="refresh-icon"><Icon name="refresh" size={14} /></span>
        {refreshing ? 'Refreshing…' : 'Refresh'}
      </button>
    </div>
  </div>

  <div class="toolbar">
    <div class="segmented" role="group" aria-label="Filter approvals">
      <button type="button" aria-pressed={view === 'pending'} onclick={() => setView('pending')}>
        Pending
        {#if view === 'pending'}<span class="seg-count">{pendingCount}</span>{/if}
      </button>
      <button type="button" aria-pressed={view === 'all'} onclick={() => setView('all')}>
        All approvals
      </button>
    </div>
    {#if view === 'all' && approvals}
      <span class="result-count muted">{list.length} {list.length === 1 ? 'approval' : 'approvals'}</span>
    {/if}
  </div>

  {#if error && !approvals}
    <div class="banner banner-danger" role="alert">
      <span class="banner-icon"><Icon name="alert" size={17} /></span>
      <div class="banner-body">
        <span class="banner-title">Could not load approvals</span>
        <span class="banner-text">{error}</span>
        <div class="banner-actions">
          <button type="button" class="btn btn-secondary btn-sm" onclick={() => void load(false)}>Retry</button>
        </div>
      </div>
    </div>
  {:else if loading && !approvals}
    <div class="approval-stack" aria-hidden="true">
      {#each Array.from({ length: 2 }) as _, i (i)}
        <div class="card card-pad">
          <div class="skeleton skeleton-text" style="width: 30%; margin-bottom: 12px"></div>
          <div class="skeleton skeleton-text" style="width: 65%; margin-bottom: 18px"></div>
          <div class="skeleton skeleton-row" style="margin: 0"></div>
        </div>
      {/each}
    </div>
  {:else if list.length === 0}
    <div class="card empty-state">
      <span class="empty-icon"><Icon name={view === 'pending' ? 'check' : 'inbox'} size={22} /></span>
      <p class="empty-title">{view === 'pending' ? 'No approvals waiting' : 'No approvals yet'}</p>
      <p class="empty-text">
        {#if view === 'pending'}
          All caught up. When a pipeline reaches a task with <code>approvalRequired</code>, the request will appear here.
        {:else}
          Approval requests and decisions from pipeline runs will be listed here.
        {/if}
      </p>
      <div class="empty-actions">
        <a class="btn btn-secondary btn-sm" href="#/runs"><Icon name="runs" size={14} /> View runs</a>
        {#if view === 'pending'}
          <button type="button" class="btn btn-ghost btn-sm" onclick={() => setView('all')}>Show all approvals</button>
        {/if}
      </div>
    </div>
  {:else}
    <div class="approval-stack">
      {#each list as approval (approval.id)}
        {@const busy = deciding === approval.id}
        <article class="card approval-card" class:approval-pending={approval.status === 'pending'}>
          <div class="approval-card-head">
            <div class="approval-title-wrap">
              <StatusPill status={approval.status} sm />
              <span class="chip chip-mono">{approval.taskKey}</span>
              <a class="run-inline" href="#/runs/{encodeURIComponent(approval.runId)}">
                {runLabel(approval.runId)}
                <Icon name="arrow-right" size={13} />
              </a>
            </div>
            <span class="approval-id mono" title={approval.id}>{shortId(approval.id, 14)}</span>
          </div>

          <p class="approval-reason">{approval.reason}</p>

          <div class="approval-times">
            <span title={formatDateTime(approval.requestedAt)}>
              <Icon name="clock" size={13} /> Requested {formatDateTime(approval.requestedAt)} · {timeAgo(approval.requestedAt, nowMs)}
            </span>
            {#if approval.decidedAt}
              <span title={formatDateTime(approval.decidedAt)}>
                <Icon name={approval.status === 'approved' ? 'check' : 'x'} size={13} />
                {approval.status === 'approved' ? 'Approved' : approval.status === 'rejected' ? 'Rejected' : 'Cancelled'}
                {timeAgo(approval.decidedAt, nowMs)}
                {#if approval.decidedBy} by <span class="mono">{approval.decidedBy}</span>{/if}
              </span>
            {/if}
            {#if approval.status !== 'pending' && approval.status !== 'approved' && approval.status !== 'rejected' && !approval.decidedAt}
              <span>Closed without a decision</span>
            {/if}
          </div>

          {#if approval.note}
            <div class="approval-note">
              <span class="note-label">Note</span>
              <span>{approval.note}</span>
            </div>
          {/if}

          {#if approval.status === 'pending'}
            <div class="approval-decision">
              <div class="note-field">
                <label class="sr-only" for="approval-note-{approval.id}">Decision note for {approval.taskKey} (optional)</label>
                <input
                  id="approval-note-{approval.id}"
                  class="input"
                  type="text"
                  placeholder="Optional note (recorded in the audit log)"
                  bind:value={notes[approval.id]}
                  disabled={deciding !== null || !canOperate}
                />
              </div>
              <div class="decision-actions">
                <button
                  type="button"
                  class="btn btn-success"
                  onclick={() => void decide(approval, 'approve')}
                  disabled={deciding !== null || !canOperate}
                  title={!canOperate ? 'Requires operator role' : `Approve ${approval.taskKey}`}
                >
                  {#if busy}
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
            {#if !canOperate}
              <p class="approval-footnote">Your API key has the viewer role. An operator or admin key is required to decide.</p>
            {/if}
          {/if}
        </article>
      {/each}
    </div>
  {/if}
</div>

<style>
  .toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 10px;
  }

  .refresh-icon {
    display: inline-flex;
  }

  .spin {
    animation: spin 0.8s linear infinite;
    display: inline-flex;
  }

  .result-count {
    font-size: var(--text-xs);
  }

  .approval-stack {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .approval-card {
    padding: 18px 20px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    border-left: 3px solid var(--border);
  }

  .approval-card.approval-pending {
    border-left-color: var(--warning);
  }

  .approval-card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
  }

  .approval-title-wrap {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    min-width: 0;
  }

  .run-inline {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: var(--text-sm);
    font-weight: 600;
    color: var(--text-primary);
  }

  .run-inline:hover {
    color: var(--accent);
  }

  .approval-id {
    font-size: 11.5px;
    color: var(--text-muted);
  }

  .approval-reason {
    font-size: var(--text-sm);
    color: var(--text-secondary);
    line-height: 1.55;
  }

  .approval-times {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 16px;
    font-size: var(--text-xs);
    color: var(--text-muted);
  }

  .approval-times span {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }

  .approval-note {
    display: flex;
    gap: 8px;
    align-items: baseline;
    padding: 9px 11px;
    border-radius: var(--radius-sm);
    background: var(--bg-inset);
    border: 1px solid var(--border);
    font-size: var(--text-xs);
    color: var(--text-secondary);
    line-height: 1.5;
  }

  .note-label {
    flex: none;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-muted);
  }

  .approval-decision {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 10px;
    padding-top: 12px;
    margin-top: 2px;
    border-top: 1px solid var(--border-subtle);
  }

  .note-field {
    flex: 1 1 240px;
    min-width: 0;
  }

  .decision-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: none;
  }

  .approval-footnote {
    font-size: var(--text-xs);
    color: var(--text-muted);
  }

  .empty-text code {
    padding: 1px 5px;
    border-radius: 5px;
    background: var(--bg-inset);
    border: 1px solid var(--border);
    font-size: 11px;
  }

  @media (max-width: 560px) {
    .approval-card {
      padding: 15px 14px;
    }

    .decision-actions {
      width: 100%;
    }

    .decision-actions .btn {
      flex: 1;
    }
  }
</style>
