<script lang="ts">
  import { onMount } from 'svelte';
  import type { ApiClient } from '../lib/client';
  import { errorMessage } from '../lib/errors';
  import { formatDateTime, formatDuration, runDurationMs, timeAgo } from '../lib/format';
  import type { Run, RunStatus, TaskStatusCounts } from '../lib/types';
  import { computeTaskCounts } from '../lib/types';
  import Icon from '../components/Icon.svelte';
  import StatusPill from '../components/StatusPill.svelte';
  import TaskProgress from '../components/TaskProgress.svelte';

  interface Props {
    client: ApiClient;
  }

  let { client }: Props = $props();

  type FilterValue = RunStatus | 'all';

  const filters: Array<{ value: FilterValue; label: string }> = [
    { value: 'all', label: 'All' },
    { value: 'running', label: 'Running' },
    { value: 'waiting_approval', label: 'Waiting approval' },
    { value: 'succeeded', label: 'Succeeded' },
    { value: 'failed', label: 'Failed' },
    { value: 'cancelled', label: 'Cancelled' },
  ];

  const PAGE_SIZE = 100;

  let runs = $state<Run[] | null>(null);
  let loading = $state(true);
  let loadingMore = $state(false);
  let hasMore = $state(false);
  let loadMoreError = $state<string | null>(null);
  let error = $state<string | null>(null);
  let refreshing = $state(false);
  let filter = $state<FilterValue>('all');
  let search = $state('');
  let nowMs = $state(Date.now());
  let inFlight = $state(false);
  let nextOffset = 0;

  async function refresh(silent = false) {
    if (inFlight || loadingMore) return;
    inFlight = true;
    if (!silent) refreshing = true;
    const keepLoadedPages = silent && runs !== null && runs.length > PAGE_SIZE;
    try {
      const page = await client.listRuns({ limit: PAGE_SIZE, offset: 0 });
      if (!keepLoadedPages) {
        runs = page;
        nextOffset = page.length;
        hasMore = page.length === PAGE_SIZE;
        loadMoreError = null;
      } else {
        // Keep older loaded pages, refresh the newest page (newest wins; dedupe by id).
        const byId = new Map<string, Run>();
        for (const run of runs ?? []) byId.set(run.id, run);
        const known = new Set(byId.keys());
        let newOnes = 0;
        for (const run of page) {
          if (!known.has(run.id)) newOnes += 1;
          byId.set(run.id, run);
        }
        runs = [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        // New runs at the top shift offset-based pages; advance the cursor past them.
        nextOffset += newOnes;
      }
      error = null;
    } catch (err) {
      if (!runs) error = errorMessage(err);
    } finally {
      loading = false;
      refreshing = false;
      inFlight = false;
    }
  }

  async function loadMore() {
    // Never overlap with a (possibly silent) refresh: both mutate nextOffset.
    if (!runs || loadingMore || inFlight || !hasMore) return;
    loadingMore = true;
    loadMoreError = null;
    const offset = nextOffset;
    try {
      const page = await client.listRuns({ limit: PAGE_SIZE, offset });
      nextOffset += page.length;
      const byId = new Map<string, Run>();
      for (const run of runs) byId.set(run.id, run);
      let fresh = 0;
      for (const run of page) {
        if (!byId.has(run.id)) fresh += 1;
        byId.set(run.id, run);
      }
      runs = [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      hasMore = page.length === PAGE_SIZE && fresh > 0;
      error = null;
    } catch (err) {
      loadMoreError = errorMessage(err);
    } finally {
      loadingMore = false;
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

  const allRuns = $derived([...(runs ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));

  const counts = $derived.by(() => {
    const map: Record<string, number> = { all: allRuns.length };
    for (const run of allRuns) map[run.status] = (map[run.status] ?? 0) + 1;
    return map;
  });

  const filtered = $derived.by(() => {
    const query = search.trim().toLowerCase();
    return allRuns.filter((run) => {
      if (filter !== 'all' && run.status !== filter) return false;
      if (!query) return true;
      return (
        run.name.toLowerCase().includes(query) ||
        run.id.toLowerCase().includes(query) ||
        (run.description ?? '').toLowerCase().includes(query)
      );
    });
  });

  function countsFor(run: Run): TaskStatusCounts {
    return run.taskCounts ?? computeTaskCounts([]);
  }

  function clearFilters() {
    filter = 'all';
    search = '';
  }
</script>

<div class="page">
  <div class="page-head">
    <div class="page-head-main">
      <span class="eyebrow"><Icon name="runs" size={13} /> Pipeline history</span>
      <h1 class="page-title">Runs</h1>
      <p class="page-sub">Pipeline runs with live status, task progress, and recent activity — newest first, loaded in pages.</p>
    </div>
    <div class="page-actions">
      <button type="button" class="btn btn-secondary btn-sm" onclick={() => void refresh(false)} disabled={refreshing || loadingMore || inFlight}>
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
  {:else}
    <div class="toolbar">
      <div class="segmented" role="group" aria-label="Filter runs by status">
        {#each filters as item (item.value)}
          <button type="button" aria-pressed={filter === item.value} onclick={() => (filter = item.value)}>
            {item.label}
            <span class="seg-count">{counts[item.value] ?? 0}</span>
          </button>
        {/each}
      </div>
      <div class="search-wrap">
        <span class="search-icon" aria-hidden="true"><Icon name="search" size={15} /></span>
        <label class="sr-only" for="runs-search">Search runs</label>
        <input
          id="runs-search"
          class="input search-input"
          type="search"
          placeholder="Search by name or id…"
          bind:value={search}
        />
      </div>
    </div>

    <section class="card table-card" aria-label="Runs list">
      <div class="card-head">
        <div>
          <h2 class="card-title">Pipeline runs</h2>
          <p class="card-sub">
            {#if loading && !runs}
              Loading runs…
            {:else}
              Showing {filtered.length} of {allRuns.length} loaded {allRuns.length === 1 ? 'run' : 'runs'}{#if hasMore} · more available{/if}
            {/if}
          </p>
          {#if hasMore && (filter !== 'all' || search.trim())}
            <p class="filter-note">Filters and search apply to the {allRuns.length} loaded runs only — load more to include older runs.</p>
          {/if}
        </div>
      </div>

      {#if loading && !runs}
        <div class="skeleton-rows" aria-hidden="true">
          {#each Array.from({ length: 6 }) as _, i (i)}
            <div class="skeleton skeleton-row"></div>
          {/each}
        </div>
      {:else if allRuns.length === 0}
        <div class="empty-state">
          <span class="empty-icon"><Icon name="runs" size={22} /></span>
          <p class="empty-title">No runs yet</p>
          <p class="empty-text">Submit a pipeline to start scheduling tasks. The engineering template is a good first run.</p>
          <div class="empty-actions">
            <a class="btn btn-primary btn-sm" href="#/new"><Icon name="plus" size={14} /> Create a run</a>
          </div>
        </div>
      {:else if filtered.length === 0}
        <div class="empty-state">
          <span class="empty-icon"><Icon name="search" size={22} /></span>
          <p class="empty-title">No runs match these filters</p>
          <p class="empty-text">Try a different status or clear the search query.</p>
          <div class="empty-actions">
            <button type="button" class="btn btn-secondary btn-sm" onclick={clearFilters}>Clear filters</button>
          </div>
        </div>
      {:else}
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th scope="col">Run</th>
                <th scope="col">Status</th>
                <th scope="col">Tasks</th>
                <th scope="col" class="hide-sm">Duration</th>
                <th scope="col">Started</th>
                <th scope="col"><span class="sr-only">Open</span></th>
              </tr>
            </thead>
            <tbody>
              {#each filtered as run (run.id)}
                {@const taskCounts = countsFor(run)}
                {@const done = taskCounts.succeeded + taskCounts.failed + taskCounts.cancelled}
                <tr>
                  <td>
                    <div class="cell-primary">
                      <a class="run-link" href="#/runs/{encodeURIComponent(run.id)}">{run.name}</a>
                      <span class="cell-sub" title={run.id}>{run.id}</span>
                    </div>
                  </td>
                  <td><StatusPill status={run.status} sm /></td>
                  <td>
                    <div class="tasks-cell">
                      <TaskProgress counts={taskCounts} size="sm" />
                      <span class="progress-text mono">{done}/{taskCounts.total || 0} tasks</span>
                    </div>
                  </td>
                  <td class="hide-sm mono">{formatDuration(runDurationMs(run, nowMs))}</td>
                  <td>
                    <div class="cell-primary">
                      <span class="cell-strong">{timeAgo(run.createdAt, nowMs)}</span>
                      <span class="cell-sub" title={formatDateTime(run.createdAt)}>{formatDateTime(run.createdAt)}</span>
                    </div>
                  </td>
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

      {#if runs && allRuns.length > 0}
        {#if loadMoreError}
          <div class="load-more load-more-error" role="alert">
            <span class="load-more-msg">Could not load older runs: {loadMoreError}</span>
            <button type="button" class="btn btn-secondary btn-sm" onclick={() => void loadMore()}>Retry</button>
          </div>
        {/if}
        {#if hasMore}
          <div class="load-more">
            <button type="button" class="btn btn-secondary btn-sm" onclick={() => void loadMore()} disabled={loadingMore || inFlight}>
              {#if loadingMore}
                <span class="spinner" aria-hidden="true"></span> Loading older runs…
              {:else}
                <Icon name="refresh" size={14} /> Load more runs
              {/if}
            </button>
            <span class="load-more-hint">
              Older runs are fetched in pages of {PAGE_SIZE} (offset pagination); {allRuns.length} loaded so far.
            </span>
          </div>
        {:else if allRuns.length >= PAGE_SIZE}
          <div class="load-more">
            <span class="load-more-hint">No older runs left to load — {allRuns.length} loaded.</span>
          </div>
        {/if}
      {/if}
    </section>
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

  .search-wrap {
    position: relative;
    flex: 1 1 220px;
    max-width: 340px;
    min-width: 180px;
  }

  .search-icon {
    position: absolute;
    left: 11px;
    top: 50%;
    transform: translateY(-50%);
    display: inline-flex;
    color: var(--text-muted);
    pointer-events: none;
  }

  .search-input {
    padding-left: 34px;
    height: 36px;
  }

  .refresh-icon {
    display: inline-flex;
  }

  .spin {
    animation: spin 0.8s linear infinite;
    display: inline-flex;
  }

  .skeleton-rows {
    padding: 16px 20px;
  }

  .tasks-cell {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 150px;
    max-width: 220px;
  }

  .progress-text {
    font-size: 11.5px;
    color: var(--text-muted);
    white-space: nowrap;
  }

  .action-cell {
    text-align: right;
    width: 46px;
  }

  .cell-primary .cell-strong {
    color: var(--text-primary);
    font-weight: 600;
    font-size: var(--text-sm);
  }

  .filter-note {
    margin-top: 5px;
    font-size: var(--text-xs);
    line-height: 1.5;
    color: var(--warning);
  }

  .load-more {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 14px 16px;
    border-top: 1px solid var(--border-subtle);
  }

  .load-more-error {
    flex-direction: row;
    flex-wrap: wrap;
    gap: 10px;
    color: var(--danger);
    font-size: var(--text-xs);
  }

  .load-more-msg {
    min-width: 0;
    word-break: break-word;
  }

  .load-more-hint {
    font-size: var(--text-xs);
    color: var(--text-muted);
    text-align: center;
  }

  @media (max-width: 680px) {
    .hide-sm {
      display: none;
    }

    .search-wrap {
      max-width: none;
    }
  }
</style>
