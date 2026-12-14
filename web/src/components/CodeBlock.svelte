<script lang="ts">
  import { onDestroy } from 'svelte';
  import Icon from './Icon.svelte';

  interface Props {
    code: string;
    label?: string;
    compact?: boolean;
  }

  let { code, label, compact = false }: Props = $props();
  let copied = $state(false);
  let timer: ReturnType<typeof setTimeout> | null = null;

  onDestroy(() => {
    if (timer) clearTimeout(timer);
  });

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      copied = true;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        copied = false;
        timer = null;
      }, 1600);
    } catch {
      copied = false;
    }
  }
</script>

<div class="code-block" class:compact>
  <div class="code-head">
    <span class="code-label">{label ?? 'Command'}</span>
    <button type="button" class="btn btn-ghost btn-sm copy-btn" onclick={copy} aria-label={copied ? 'Copied' : `Copy ${label ?? 'command'}`}>
      <Icon name={copied ? 'check' : 'copy'} size={13} />
      {copied ? 'Copied' : 'Copy'}
    </button>
  </div>
  <pre class="code-pre"><code>{code}</code></pre>
</div>

<style>
  .code-block {
    border-radius: var(--radius-md);
    border: 1px solid var(--code-border);
    background: var(--code-bg);
    overflow: hidden;
  }

  .code-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 8px 6px 12px;
    border-bottom: 1px solid var(--border-subtle);
    background: var(--bg-surface-2);
  }

  .compact .code-head {
    padding: 3px 6px 3px 10px;
  }

  .code-label {
    font-size: 10.5px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-muted);
  }

  .copy-btn {
    color: var(--text-secondary);
  }

  .code-pre {
    margin: 0;
    padding: 12px 14px;
    overflow-x: auto;
    font-size: 12.5px;
    line-height: 1.65;
    color: var(--text-primary);
    white-space: pre;
    tab-size: 2;
  }

  .compact .code-pre {
    padding: 8px 12px;
    font-size: 12px;
  }
</style>
