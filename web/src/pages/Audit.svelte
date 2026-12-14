<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import type { ApiClient } from '../lib/client';
  import { ApiError, errorMessage } from '../lib/errors';
  import { formatDateTime, shortHash } from '../lib/format';
  import type { AuditEvent, AuditVerification } from '../lib/types';
  import Icon from '../components/Icon.svelte';

  interface Props {
    client: ApiClient;
  }

  let { client }: Props = $props();

  const PAGE_SIZE = 100;

  let events = $state<AuditEvent[] | null>(null);
  let total = $state(0);
  let loading = $state(true);
  let loadingMore = $state(false);
  let error = $state<string | null>(null);
  let loadMoreError = $state<string | null>(null);
  let exhausted = $state(false);
  let forbidden = $state(false);
  let refreshing = $state(false);
  let verifying = $state(false);
  let verifyResult = $state<AuditVerification | null>(null);
  let verifyError = $state<string | null>(null);
  let expandedId = $state<number | null>(null);
  let copiedKey = $state<string | null>(null);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  let stopped = false;
  let loadSeq = 0;

  async function load(reset: boolean, silent = false) {
    const current = events ?? [];
    const beforeId = reset ? undefined : current.length > 0 ? current[current.length - 1]!.id : undefined;
    if (!reset && (loadingMore || exhausted || beforeId === undefined)) return;
    const seq = ++loadSeq;
    if (!reset) {
      loadingMore = true;
      loadMoreError = null;
    } else {
      loadingMore = false;
      if (!silent) refreshing = true;
    }
    try {
      const res = await client.listAudit(reset ? { limit: PAGE_SIZE } : { limit: PAGE_SIZE, beforeId });
      if (stopped || seq !== loadSeq) return;
      if (reset) {
        events = res.events;
        exhausted = res.events.length < PAGE_SIZE;
        expandedId = null;
        verifyResult = null;
        verifyError = null;
        loadMoreError = null;
      } else {
        const seen = new Set(current.map((event) => event.id));
        const fresh = res.events.filter((event) => !seen.has(event.id));
        if (res.events.length < PAGE_SIZE || fresh.length === 0) exhausted = true;
        events = [...current, ...fresh].sort((a, b) => b.id - a.id);
      }
      total = res.total;
      error = null;
      forbidden = false;
    } catch (err) {
      if (stopped || seq !== loadSeq) return;
      if (reset) {
        error = errorMessage(err);
        forbidden = err instanceof ApiError && (err.status === 403 || err.status === 401);
      } else {
        loadMoreError = errorMessage(err);
      }
    } finally {
      if (seq === loadSeq) {
        loading = false;
        loadingMore = false;
        refreshing = false;
      }
    }
  }

  onMount(() => {
    void load(true, false);
    return () => {
      stopped = true;
    };
  });

  onDestroy(() => {
    stopped = true;
    if (copyTimer) clearTimeout(copyTimer);
  });

  async function verify() {
    if (verifying) return;
    verifying = true;
    verifyError = null;
    try {
      const result = await client.verifyAudit();
      if (stopped) return;
      verifyResult = result;
    } catch (err) {
      if (stopped) return;
      verifyResult = null;
      verifyError = errorMessage(err);
    } finally {
      verifying = false;
    }
  }

  async function copyText(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      copiedKey = key;
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copiedKey = null;
        copyTimer = null;
      }, 1500);
    } catch {
      copiedKey = null;
    }
  }

  function toggleRow(id: number) {
    expandedId = expandedId === id ? null : id;
  }

  const list = $derived(events ?? []);
  const hasMore = $derived(events !== null && list.length > 0 && !exhausted && list.length < total);
  const olderRemaining = $derived(Math.max(0, total - list.length));
</script>

<div class="page">
  <div class="page-head">
    <div class="page-head-main">
      <span class="eyebrow"><Icon name="audit" size={13} /> Tamper-evident trail</span>
      <h1 class="page-title">Audit</h1>
      <p class="page-sub">Every run, approval decision, and completion is appended to a SHA-256 hash chain. Verify it at any time.</p>
    </div>
    <div class="page-actions">
      <button type="button" class="btn btn-secondary btn-sm" onclick={() => void load(true, false)} disabled={refreshing || loading}>
        <span class:spin={refreshing} class="refresh-icon"><Icon name="refresh" size={14} /></span>
        {refreshing ? 'Refreshing…' : 'Refresh'}
      </button>
      <button type="button" class="btn btn-primary btn-sm" onclick={() => void verify()} disabled={verifying || forbidden}>
        {#if verifying}
          <span class="spinner" aria-hidden="true"></span> Verifying…
        {:else}
          <Icon name="shield" size={15} /> Verify chain
        {/if}
      </button>
    </div>
  </div>

  <div aria-live="polite" class="verify-region">
    {#if verifyResult}
      {#if verifyResult.valid}
        <div class="banner banner-success" role="status">
          <span class="banner-icon"><Icon name="shield" size={18} /></span>
          <div class="banner-body">
            <span class="banner-title">Audit chain verified</span>
            <span class="banner-text">
              {verifyResult.count} {verifyResult.count === 1 ? 'event' : 'events'} checked — every entry links to its predecessor and the recomputed hash matches.
            </span>
          </div>
        </div>
      {:else}
        <div class="banner banner-danger" role="alert">
          <span class="banner-icon"><Icon name="alert" size={18} /></span>
          <div class="banner-body">
            <span class="banner-title">Audit chain is invalid{verifyResult.brokenAt !== undefined ? ` at event #${verifyResult.brokenAt}` : ''}</span>
            <span class="banner-text">
              {verifyResult.reason ?? 'A hash or previous-hash link does not match the stored entry.'}
              {#if verifyResult.count} Checked {verifyResult.count} events.{/if}
            </span>
          </div>
        </div>
      {/if}
    {:else if verifyError}
      <div class="banner banner-danger" role="alert">
        <span class="banner-icon"><Icon name="alert" size={18} /></span>
        <div class="banner-body">
          <span class="banner-title">Verification failed</span>
          <span class="banner-text">{verifyError}</span>
        </div>
      </div>
    {/if}
  </div>

  {#if error && !events}
    <div class="card empty-state">
      <span class="empty-icon empty-icon-lock"><Icon name={forbidden ? 'lock' : 'alert'} size={22} /></span>
      <p class="empty-title">{forbidden ? 'Admin role required' : 'Could not load the audit log'}</p>
      <p class="empty-text">
        {#if forbidden}
          The audit log is restricted to admin API keys. Sign in with the admin key from <code>data/admin.key</code>, or create one with <code>aeo keys create --role admin --name console</code>.
          {#if error}<span class="error-detail">Server response: {error}</span>{/if}
        {:else}
          {error}
        {/if}
      </p>
      <div class="empty-actions">
        <button type="button" class="btn btn-secondary btn-sm" onclick={() => void load(true, false)}>Retry</button>
      </div>
    </div>
  {:else}
    <section class="card table-card" aria-label="Audit events">
      <div class="card-head">
        <div>
          <h2 class="card-title">Audit log</h2>
          <p class="card-sub">
            {#if loading && !events}
              Loading events…
            {:else}
              Showing {list.length} of {total} {total === 1 ? 'event' : 'events'} · newest first
            {/if}
          </p>
        </div>
        <a
          class="btn btn-ghost btn-sm"
          href="https://github.com/worrrrrr/autonomous-engineering-orchestrator/blob/main/docs/threat-model.md"
          target="_blank"
          rel="noopener noreferrer"
        >
          Threat model <Icon name="external" size={13} />
        </a>
      </div>

      {#if loading && !events}
        <div class="skeleton-rows" aria-hidden="true">
          {#each Array.from({ length: 6 }) as _, i (i)}
            <div class="skeleton skeleton-row"></div>
          {/each}
        </div>
      {:else if list.length === 0}
        <div class="empty-state">
          <span class="empty-icon"><Icon name="audit" size={22} /></span>
          <p class="empty-title">No audit events yet</p>
          <p class="empty-text">Create or approve a run and its hash-chained audit entries will appear here.</p>
          <div class="empty-actions">
            <a class="btn btn-primary btn-sm" href="#/new"><Icon name="plus" size={14} /> Create a run</a>
          </div>
        </div>
      {:else}
        <div class="table-wrap">
          <table class="data-table audit-table">
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">Actor</th>
                <th scope="col">Action</th>
                <th scope="col">Entity</th>
                <th scope="col" class="hide-sm">Hash</th>
                <th scope="col"><span class="sr-only">Detail</span></th>
              </tr>
            </thead>
            <tbody>
              {#each list as event (event.id)}
                {@const open = expandedId === event.id}
                <tr class:row-open={open}>
                  <td class="time-cell" title={formatDateTime(event.ts)}>{formatDateTime(event.ts)}</td>
                  <td><span class="actor mono" title={event.actor}>{event.actor}</span></td>
                  <td><span class="chip chip-accent action-chip mono">{event.action}</span></td>
                  <td>
                    <div class="cell-primary">
                      <span class="cell-strong">{event.entityType}</span>
                      <span class="cell-sub" title={event.entityId}>{event.entityId}</span>
                    </div>
                  </td>
                  <td class="hide-sm"><span class="hash mono" title={event.hash}>{shortHash(event.hash)}</span></td>
                  <td class="action-cell">
                    <button
                      type="button"
                      class="btn btn-ghost btn-icon btn-sm"
                      aria-expanded={open}
                      aria-label={open ? `Hide detail for event ${event.id}` : `Show detail for event ${event.id}`}
                      onclick={() => toggleRow(event.id)}
                    >
                      <Icon name={open ? 'chevron-down' : 'chevron-right'} size={16} />
                    </button>
                  </td>
                </tr>
                {#if open}
                  <tr class="detail-row">
                    <td colspan="6">
                      <div class="detail-body">
                        <div class="detail-col">
                          <div class="detail-head">
                            <span class="detail-label">Detail</span>
                            <button
                              type="button"
                              class="copy-inline"
                              onclick={() => void copyText(`detail-${event.id}`, JSON.stringify(event.detail, null, 2))}
                              aria-label="Copy event detail"
                            >
                              <Icon name={copiedKey === `detail-${event.id}` ? 'check' : 'copy'} size={12} />
                              {copiedKey === `detail-${event.id}` ? 'Copied' : 'Copy'}
                            </button>
                          </div>
                          <pre class="detail-pre">{JSON.stringify(event.detail, null, 2)}</pre>
                        </div>
                        <div class="detail-col">
                          <div class="hash-row">
                            <span class="detail-label">Event #{event.id}</span>
                            <span class="muted">timestamp <span class="mono">{event.ts}</span></span>
                          </div>
                          <div class="hash-block">
                            <div class="detail-head">
                              <span class="detail-label">Hash</span>
                              <button
                                type="button"
                                class="copy-inline"
                                onclick={() => void copyText(`hash-${event.id}`, event.hash)}
                                aria-label="Copy event hash"
                              >
                                <Icon name={copiedKey === `hash-${event.id}` ? 'check' : 'copy'} size={12} />
                                {copiedKey === `hash-${event.id}` ? 'Copied' : 'Copy'}
                              </button>
                            </div>
                            <code class="hash-full">{event.hash}</code>
                          </div>
                          <div class="hash-block">
                            <div class="detail-head">
                              <span class="detail-label">Previous hash</span>
                              <button
                                type="button"
                                class="copy-inline"
                                onclick={() => void copyText(`prev-${event.id}`, event.prevHash)}
                                aria-label="Copy previous hash"
                              >
                                <Icon name={copiedKey === `prev-${event.id}` ? 'check' : 'copy'} size={12} />
                                {copiedKey === `prev-${event.id}` ? 'Copied' : 'Copy'}
                              </button>
                            </div>
                            <code class="hash-full">{event.prevHash}</code>
                          </div>
                        </div>
                      </div>
                    </td>
                  </tr>
                {/if}
              {/each}
            </tbody>
          </table>
        </div>

        {#if loadMoreError}
          <div class="load-more load-more-error" role="alert">
            <span class="load-more-msg">Could not load older events: {loadMoreError}</span>
            <button type="button" class="btn btn-secondary btn-sm" onclick={() => void load(false, false)}>Retry</button>
          </div>
        {/if}

        {#if hasMore}
          <div class="load-more">
            <button type="button" class="btn btn-secondary btn-sm" onclick={() => void load(false, false)} disabled={loadingMore}>
              {#if loadingMore}
                <span class="spinner" aria-hidden="true"></span> Loading…
              {:else}
                Load more ({olderRemaining} older {olderRemaining === 1 ? 'event' : 'events'})
              {/if}
            </button>
            <span class="load-more-hint">Cursor-paginated by event id · newest first</span>
          </div>
        {:else if exhausted && list.length > 0 && list.length < total}
          <div class="load-more">
            <span class="load-more-hint">Reached the oldest loaded event — refresh to fetch newer events.</span>
          </div>
        {/if}
      {/if}
    </section>
  {/if}
</div>

<style>
  .verify-region {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .verify-region:empty {
    display: none;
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

  .empty-icon-lock {
    color: var(--warning);
    background: var(--warning-soft);
    border-color: var(--warning-border);
  }

  .empty-text code {
    padding: 1px 5px;
    border-radius: 5px;
    background: var(--bg-inset);
    border: 1px solid var(--border);
    font-size: 11px;
  }

  .error-detail {
    display: block;
    margin-top: 6px;
    color: var(--danger);
    font-size: var(--text-xs);
  }

  .audit-table td {
    vertical-align: top;
  }

  .time-cell {
    white-space: nowrap;
    font-size: var(--text-xs);
    color: var(--text-secondary);
    font-variant-numeric: tabular-nums;
  }

  .actor {
    display: inline-block;
    max-width: 180px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 11.5px;
    color: var(--text-secondary);
    vertical-align: middle;
  }

  .action-chip {
    font-size: 11.5px;
  }

  .hash {
    font-size: 11.5px;
    color: var(--text-muted);
    white-space: nowrap;
  }

  .action-cell {
    text-align: right;
    width: 46px;
  }

  .row-open {
    background: var(--bg-hover);
  }

  .detail-row td {
    padding: 0 16px 16px;
    background: var(--bg-surface-2);
    border-bottom: 1px solid var(--border);
  }

  .detail-body {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 16px;
    padding: 14px;
    border-radius: var(--radius-md);
    background: var(--bg-inset);
    border: 1px solid var(--border);
  }

  .detail-col {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .detail-head,
  .hash-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 6px 10px;
    font-size: var(--text-xs);
  }

  .detail-label {
    font-size: 10.5px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-muted);
  }

  .detail-pre {
    margin: 0;
    padding: 10px 12px;
    border-radius: var(--radius-sm);
    background: var(--code-bg);
    border: 1px solid var(--border);
    font-size: 12px;
    line-height: 1.55;
    color: var(--text-secondary);
    overflow-x: auto;
    max-height: 220px;
    white-space: pre-wrap;
    word-break: break-word;
  }

  .hash-block {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }

  .hash-full {
    display: block;
    padding: 8px 10px;
    border-radius: var(--radius-sm);
    background: var(--code-bg);
    border: 1px solid var(--border);
    font-size: 11px;
    line-height: 1.5;
    color: var(--text-secondary);
    word-break: break-all;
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

  @media (max-width: 820px) {
    .detail-body {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  @media (max-width: 680px) {
    .hide-sm {
      display: none;
    }

    .actor {
      max-width: 120px;
    }
  }
</style>
