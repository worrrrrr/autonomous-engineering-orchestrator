<script lang="ts">
  import type { Toast } from '../lib/types';
  import Icon from './Icon.svelte';

  interface Props {
    toasts: Toast[];
    onDismiss: (id: number) => void;
  }

  let { toasts, onDismiss }: Props = $props();

  function iconFor(kind: Toast['kind']): string {
    if (kind === 'success') return 'check';
    if (kind === 'error') return 'alert';
    return 'info';
  }
</script>

<div class="toast-host" aria-live="polite" aria-atomic="false" role="status">
  {#each toasts as toast (toast.id)}
    <div class="toast toast-{toast.kind}" role={toast.kind === 'error' ? 'alert' : undefined}>
      <span class="toast-icon"><Icon name={iconFor(toast.kind)} size={17} /></span>
      <span class="toast-msg">{toast.message}</span>
      <button
        type="button"
        class="toast-close"
        aria-label="Dismiss notification"
        onclick={() => onDismiss(toast.id)}
      >
        <Icon name="x" size={14} />
      </button>
    </div>
  {/each}
</div>
