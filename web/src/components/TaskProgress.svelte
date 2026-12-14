<script lang="ts">
  import type { TaskStatusCounts } from '../lib/types';

  interface Props {
    counts: TaskStatusCounts;
    showLegend?: boolean;
    size?: 'sm' | 'md';
  }

  let { counts, showLegend = false, size = 'md' }: Props = $props();

  const total = $derived(Math.max(1, counts.total));

  interface Segment {
    key: string;
    label: string;
    count: number;
    className: string;
  }

  const segments = $derived.by(() => {
    const list: Segment[] = [
      { key: 'succeeded', label: 'Succeeded', count: counts.succeeded, className: 'seg-succeeded' },
      { key: 'running', label: 'Running', count: counts.running, className: 'seg-running' },
      { key: 'waiting_approval', label: 'Waiting approval', count: counts.waiting_approval, className: 'seg-waiting' },
      { key: 'failed', label: 'Failed', count: counts.failed, className: 'seg-failed' },
      { key: 'pending', label: 'Pending', count: counts.pending, className: 'seg-pending' },
      { key: 'cancelled', label: 'Cancelled', count: counts.cancelled, className: 'seg-cancelled' },
    ];
    return list;
  });

  const doneCount = $derived(counts.succeeded + counts.failed + counts.cancelled);
</script>

<div class="task-progress" class:sm={size === 'sm'}>
  <div
    class="bar"
    role="img"
    aria-label="{counts.succeeded} succeeded, {counts.running} running, {counts.waiting_approval} waiting approval, {counts.pending} pending, {counts.failed} failed, {counts.cancelled} cancelled of {counts.total} tasks"
  >
    {#if counts.total === 0}
      <span class="seg seg-empty"></span>
    {:else}
      {#each segments as segment (segment.key)}
        {#if segment.count > 0}
          <span class="seg {segment.className}" style="width: {(segment.count / total) * 100}%"></span>
        {/if}
      {/each}
    {/if}
  </div>
  {#if showLegend}
    <div class="legend">
      {#if counts.succeeded > 0}
        <span class="legend-item"><span class="legend-dot seg-succeeded"></span>Succeeded <b>{counts.succeeded}</b></span>
      {/if}
      {#if counts.running > 0}
        <span class="legend-item"><span class="legend-dot seg-running"></span>Running <b>{counts.running}</b></span>
      {/if}
      {#if counts.waiting_approval > 0}
        <span class="legend-item"><span class="legend-dot seg-waiting"></span>Waiting approval <b>{counts.waiting_approval}</b></span>
      {/if}
      {#if counts.pending > 0}
        <span class="legend-item"><span class="legend-dot seg-pending"></span>Pending <b>{counts.pending}</b></span>
      {/if}
      {#if counts.failed > 0}
        <span class="legend-item"><span class="legend-dot seg-failed"></span>Failed <b>{counts.failed}</b></span>
      {/if}
      {#if counts.cancelled > 0}
        <span class="legend-item"><span class="legend-dot seg-cancelled"></span>Cancelled <b>{counts.cancelled}</b></span>
      {/if}
    </div>
  {/if}
</div>

<style>
  .task-progress {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
  }

  .bar {
    display: flex;
    gap: 2px;
    width: 100%;
    height: 10px;
    border-radius: var(--radius-pill);
    background: var(--bg-inset);
    border: 1px solid var(--border-subtle);
    overflow: hidden;
    padding: 1px;
  }

  .sm .bar {
    height: 7px;
    gap: 1px;
  }

  .seg {
    display: block;
    height: 100%;
    border-radius: var(--radius-pill);
    min-width: 2px;
    transition: width 260ms ease;
  }

  .seg-empty,
  .seg-pending {
    background: var(--border-strong);
  }

  .seg-succeeded {
    background: var(--success);
  }

  .seg-running {
    background: var(--info);
  }

  .seg-waiting {
    background: var(--warning);
  }

  .seg-failed {
    background: var(--danger);
  }

  .seg-cancelled {
    background: var(--neutral);
  }

  .legend {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 14px;
    font-size: var(--text-xs);
    color: var(--text-secondary);
  }

  .legend-item {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
  }

  .legend-item b {
    color: var(--text-primary);
    font-weight: 650;
    font-variant-numeric: tabular-nums;
  }

  .legend-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    flex: none;
  }
</style>
