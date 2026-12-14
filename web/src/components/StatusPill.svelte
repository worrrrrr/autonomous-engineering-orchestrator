<script lang="ts">
  import { statusLabel, statusTone } from '../lib/format';

  interface Props {
    status: string;
    label?: string;
    sm?: boolean;
  }

  let { status, label, sm = false }: Props = $props();

  const tone = $derived(statusTone(status));
  const text = $derived(label ?? statusLabel(status));
  const animated = $derived(status === 'running' || status === 'waiting_approval' || status === 'pending');
</script>

<span class="pill pill-{tone}" class:pill-sm={sm} class:pill-pulse={animated}>
  <span class="pill-dot" aria-hidden="true"></span>{text}
</span>
