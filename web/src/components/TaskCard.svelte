<script lang="ts">
  import { onDestroy } from 'svelte';
  import type { Attempt, Task } from '../lib/types';
  import { commandLine, formatDateTime, formatDuration, taskDurationMs } from '../lib/format';
  import Icon from './Icon.svelte';
  import StatusPill from './StatusPill.svelte';

  interface Props {
    task: Task;
    attempts: Attempt[];
    expanded: boolean;
    onToggle: () => void;
    nowMs: number;
  }

  let { task, attempts, expanded, onToggle, nowMs }: Props = $props();

  let copiedKey = $state<string | null>(null);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  onDestroy(() => {
    if (copyTimer) clearTimeout(copyTimer);
  });

  const duration = $derived(taskDurationMs(task, nowMs));
  const commandText = $derived(commandLine(task.command));
  const cwd = $derived(task.command.cwd ?? '.');
  const sortedAttempts = $derived([...attempts].sort((a, b) => a.attemptNo - b.attemptNo));
  const attemptLabel = $derived(
    task.attempt === 0 ? `0/${task.maxAttempts}` : `${task.attempt}/${task.maxAttempts}`,
  );

  async function copyLog(key: string, text: string) {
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
</script>

<article class="task-card" class:expanded class:task-failed={task.status === 'failed'} class:task-waiting={task.status === 'waiting_approval'} class:task-running={task.status === 'running'}>
  <button type="button" class="task-head" onclick={onToggle} aria-expanded={expanded}>
    <span class="chev" aria-hidden="true">
      <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={16} />
    </span>
    <span class="status-slot">
      <StatusPill status={task.status} sm />
    </span>
    <span class="task-title">
      <span class="task-name">{task.name}</span>
      <span class="task-key mono">{task.key}</span>
    </span>
    <span class="task-chips">
      {#if task.approvalRequired}
        <span class="chip chip-warning"><Icon name="lock" size={12} />Approval</span>
      {/if}
      {#each task.dependsOn as dep (dep)}
        <span class="chip chip-mono" title="Depends on {dep}">↳ {dep}</span>
      {/each}
    </span>
    <span class="task-meta">
      <span class="meta-item" title="Attempts used / maximum attempts">
        <Icon name="refresh" size={13} />
        <span class="mono">{attemptLabel}</span>
      </span>
      <span class="meta-item" title="Duration">
        <Icon name="clock" size={13} />
        <span class="mono">{formatDuration(duration)}</span>
      </span>
      {#if task.exitCode !== null}
        <span class="meta-item exit" class:exit-bad={task.exitCode !== 0} title="Exit code">
          exit <span class="mono">{task.exitCode}</span>
        </span>
      {/if}
    </span>
  </button>

  {#if task.error && task.status === 'failed'}
    <div class="task-error-line">
      <Icon name="alert" size={14} />
      <span>{task.error}</span>
    </div>
  {:else if task.status === 'waiting_approval'}
    <div class="task-wait-line">
      <Icon name="lock" size={13} />
      <span>Waiting for operator approval before the first attempt.</span>
    </div>
  {/if}

  {#if expanded}
    <div class="task-body">
      {#if task.description}
        <p class="task-desc">{task.description}</p>
      {/if}

      <div class="detail-grid">
        <div class="detail-block cmd-block">
          <span class="detail-label">Command</span>
          <code class="cmd">{commandText}</code>
        </div>
        <div class="detail-block">
          <span class="detail-label">Working directory</span>
          <code class="cmd small">{cwd}</code>
        </div>
        <div class="detail-block">
          <span class="detail-label">Timeout / retry</span>
          <span class="detail-value mono">{formatDuration(task.timeoutMs)} · max {task.maxAttempts} · backoff {formatDuration(task.backoffMs)}</span>
        </div>
        <div class="detail-block">
          <span class="detail-label">Started</span>
          <span class="detail-value">{formatDateTime(task.startedAt)}</span>
        </div>
        <div class="detail-block">
          <span class="detail-label">Finished</span>
          <span class="detail-value">{formatDateTime(task.finishedAt)}</span>
        </div>
        {#if task.approvedAt}
          <div class="detail-block">
            <span class="detail-label">Approved</span>
            <span class="detail-value">{formatDateTime(task.approvedAt)}</span>
          </div>
        {/if}
        {#if task.nextRunAt}
          <div class="detail-block">
            <span class="detail-label">Next retry</span>
            <span class="detail-value">{formatDateTime(task.nextRunAt)}</span>
          </div>
        {/if}
        {#if task.workerId}
          <div class="detail-block">
            <span class="detail-label">Worker</span>
            <span class="detail-value mono small">{task.workerId}</span>
          </div>
        {/if}
      </div>

      {#if task.error}
        <div class="task-error-box" role="note">
          <span class="detail-label">Error</span>
          <span class="mono">{task.error}</span>
        </div>
      {/if}

      <div class="attempts-section">
        <div class="attempts-head">
          <h3 class="section-title">Attempts</h3>
          <span class="chip chip-mono">{sortedAttempts.length}</span>
        </div>

        {#if sortedAttempts.length === 0}
          <p class="no-attempts">
            {task.status === 'waiting_approval'
              ? 'No attempts yet — the task is blocked on approval.'
              : 'No attempts recorded yet.'}
          </p>
        {:else}
          <div class="attempt-list">
            {#each sortedAttempts as attempt (attempt.id)}
              <div class="attempt">
                <div class="attempt-head">
                  <span class="attempt-no">Attempt #{attempt.attemptNo}</span>
                  <StatusPill status={attempt.status} sm />
                  <span class="chip chip-mono" title="Exit code">exit {attempt.exitCode === null ? '—' : attempt.exitCode}</span>
                  <span class="chip chip-mono">duration {formatDuration(attempt.durationMs)}</span>
                  <span class="attempt-time" title={formatDateTime(attempt.startedAt)}>{formatDateTime(attempt.startedAt)}</span>
                  {#if attempt.workerId}
                    <span class="attempt-worker mono" title="Worker">{attempt.workerId}</span>
                  {/if}
                </div>
                {#if attempt.error}
                  <div class="attempt-error-line"><Icon name="alert" size={13} /><span>{attempt.error}</span></div>
                {/if}
                <div class="log-grid">
                  <div class="log-panel">
                    <div class="log-head">
                      <span class="log-title">stdout</span>
                      <button
                        type="button"
                        class="copy-inline"
                        aria-label="Copy stdout of attempt {attempt.attemptNo}"
                        onclick={() => copyLog(`${attempt.id}:stdout`, attempt.stdout)}
                      >
                        <Icon name={copiedKey === `${attempt.id}:stdout` ? 'check' : 'copy'} size={12} />
                        {copiedKey === `${attempt.id}:stdout` ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                    <pre class="log">{attempt.stdout || '(no stdout)'}</pre>
                  </div>
                  <div class="log-panel" class:log-panel-error={attempt.stderr.length > 0}>
                    <div class="log-head">
                      <span class="log-title" class:log-title-error={attempt.stderr.length > 0}>stderr</span>
                      <button
                        type="button"
                        class="copy-inline"
                        aria-label="Copy stderr of attempt {attempt.attemptNo}"
                        onclick={() => copyLog(`${attempt.id}:stderr`, attempt.stderr)}
                      >
                        <Icon name={copiedKey === `${attempt.id}:stderr` ? 'check' : 'copy'} size={12} />
                        {copiedKey === `${attempt.id}:stderr` ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                    <pre class="log" class:log-stderr={attempt.stderr.length > 0}>{attempt.stderr || '(empty)'}</pre>
                  </div>
                </div>
              </div>
            {/each}
          </div>
        {/if}
      </div>
    </div>
  {/if}
</article>

<style>
  .task-card {
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--bg-surface);
    overflow: hidden;
    transition: border-color var(--transition-fast), box-shadow var(--transition-fast);
  }

  .task-card:hover {
    border-color: var(--border-strong);
  }

  .task-card.expanded {
    border-color: var(--border-strong);
    box-shadow: var(--shadow-md);
  }

  .task-card.task-running {
    border-left: 3px solid var(--info);
  }

  .task-card.task-waiting {
    border-left: 3px solid var(--warning);
  }

  .task-card.task-failed {
    border-left: 3px solid var(--danger);
  }

  .task-head {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px 14px;
    background: transparent;
    border: 0;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    flex-wrap: wrap;
  }

  .task-head:hover {
    background: var(--bg-hover);
  }

  .chev {
    flex: none;
    display: inline-flex;
    color: var(--text-muted);
  }

  .status-slot {
    flex: none;
  }

  .task-title {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 4px 8px;
    min-width: 0;
    flex: 1 1 150px;
  }

  .task-name {
    font-size: var(--text-sm);
    font-weight: 650;
    color: var(--text-primary);
  }

  .task-key {
    font-size: 11.5px;
    color: var(--text-muted);
  }

  .task-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
    align-items: center;
  }

  .task-meta {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px 12px;
    margin-left: auto;
    font-size: var(--text-xs);
    color: var(--text-secondary);
  }

  .meta-item {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
  }

  .meta-item.exit {
    padding: 1px 6px;
    border-radius: 6px;
    background: var(--success-soft);
    color: var(--success);
    font-weight: 600;
  }

  .meta-item.exit-bad {
    background: var(--danger-soft);
    color: var(--danger);
  }

  .task-error-line,
  .task-wait-line {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    padding: 0 14px 11px 40px;
    font-size: var(--text-xs);
    line-height: 1.5;
  }

  .task-error-line {
    color: var(--danger);
  }

  .task-wait-line {
    color: var(--warning);
  }

  .task-error-line span,
  .task-wait-line span {
    min-width: 0;
    word-break: break-word;
  }

  .task-body {
    padding: 4px 16px 18px 40px;
    border-top: 1px solid var(--border-subtle);
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .task-desc {
    margin-top: 10px;
    font-size: var(--text-sm);
    color: var(--text-secondary);
    line-height: 1.55;
  }

  .detail-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
    gap: 12px 18px;
    padding-top: 12px;
  }

  .detail-block {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }

  .cmd-block {
    grid-column: 1 / -1;
  }

  .detail-label {
    font-size: 10.5px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-muted);
  }

  .detail-value {
    font-size: var(--text-xs);
    color: var(--text-secondary);
  }

  .cmd {
    display: block;
    padding: 9px 11px;
    border-radius: var(--radius-sm);
    background: var(--bg-code);
    border: 1px solid var(--border);
    color: var(--text-primary);
    font-size: 12.5px;
    line-height: 1.55;
    overflow-x: auto;
    white-space: pre-wrap;
    word-break: break-word;
  }

  .cmd.small {
    padding: 5px 9px;
    font-size: 12px;
  }

  .task-error-box {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 10px 12px;
    border-radius: var(--radius-sm);
    background: var(--danger-soft);
    border: 1px solid var(--danger-border);
    color: var(--danger);
    font-size: var(--text-xs);
    word-break: break-word;
  }

  .attempts-section {
    display: flex;
    flex-direction: column;
    gap: 9px;
  }

  .attempts-head {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .section-title {
    font-size: var(--text-xs);
    font-weight: 700;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    color: var(--text-secondary);
  }

  .no-attempts {
    font-size: var(--text-xs);
    color: var(--text-muted);
    padding: 10px 12px;
    border: 1px dashed var(--border-strong);
    border-radius: var(--radius-sm);
  }

  .attempt-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .attempt {
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-inset);
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }

  .attempt-head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px 8px;
  }

  .attempt-no {
    font-size: var(--text-sm);
    font-weight: 650;
    color: var(--text-primary);
  }

  .attempt-time {
    font-size: 11px;
    color: var(--text-muted);
    margin-left: auto;
  }

  .attempt-worker {
    font-size: 11px;
    color: var(--text-muted);
  }

  .attempt-error-line {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    font-size: var(--text-xs);
    color: var(--danger);
    word-break: break-word;
  }

  .log-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
  }

  .log-panel {
    min-width: 0;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--code-bg);
    overflow: hidden;
    display: flex;
    flex-direction: column;
  }

  .log-panel-error {
    border-color: var(--danger-border);
  }

  .log-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 4px 6px 4px 11px;
    border-bottom: 1px solid var(--border-subtle);
    background: var(--bg-surface-2);
  }

  .log-title {
    font-size: 10.5px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-muted);
  }

  .log-title-error {
    color: var(--danger);
  }

  .log {
    margin: 0;
    padding: 10px 12px;
    font-size: 12px;
    line-height: 1.6;
    color: var(--text-secondary);
    max-height: 280px;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-word;
    tab-size: 2;
  }

  .log-stderr {
    color: var(--log-stderr);
  }

  @media (max-width: 760px) {
    .log-grid {
      grid-template-columns: 1fr;
    }

    .task-body {
      padding: 4px 12px 14px 12px;
    }

    .task-error-line,
    .task-wait-line {
      padding-left: 16px;
    }

    .attempt-time {
      margin-left: 0;
    }

    .task-meta {
      margin-left: 0;
      width: 100%;
      padding-left: 26px;
    }
  }
</style>
