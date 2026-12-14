<script lang="ts">
  import type { ApiClient } from '../lib/client';
  import { ApiError, errorMessage } from '../lib/errors';
  import { DEFAULT_PIPELINE_JSON, PIPELINE_TEMPLATES, templateJson } from '../lib/templates';
  import type { PipelineDefinition, ToastKind } from '../lib/types';
  import { validatePipeline, type ValidationIssue } from '../lib/validate';
  import Icon from '../components/Icon.svelte';

  interface Props {
    client: ApiClient;
    canOperate: boolean;
    notify: (kind: ToastKind, message: string) => void;
    navigate: (path: string) => void;
  }

  let { client, canOperate, notify, navigate }: Props = $props();

  type Analysis =
    | { ok: true; pipeline: PipelineDefinition }
    | { ok: false; parseError: string | null; issues: ValidationIssue[] };

  let templateId = $state('engineering');
  let text = $state(DEFAULT_PIPELINE_JSON);
  let submitting = $state(false);
  let submitError = $state<string | null>(null);
  let submitDetails = $state<string[]>([]);

  const analysis = $derived.by((): Analysis => {
    if (!text.trim()) {
      return { ok: false, parseError: 'Pipeline JSON is empty. Pick a template or paste a pipeline definition.', issues: [] };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, parseError: `Invalid JSON: ${message}`, issues: [] };
    }
    const result = validatePipeline(parsed);
    if (!result.ok) return { ok: false, parseError: null, issues: result.errors };
    return { ok: true, pipeline: result.pipeline };
  });

  const preview = $derived.by(() => {
    if (!analysis.ok) return null;
    const pipeline = analysis.pipeline;
    const tasks = pipeline.tasks;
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
      for (const dep of task.dependsOn ?? []) {
        if (byKey.has(dep)) depth = Math.max(depth, depthOf(dep) + 1);
      }
      visiting.delete(key);
      memo.set(key, depth);
      return depth;
    };
    const grouped = new Map<number, string[]>();
    for (const task of tasks) {
      const depth = depthOf(task.key);
      const bucket = grouped.get(depth) ?? [];
      bucket.push(task.key);
      grouped.set(depth, bucket);
    }
    return {
      name: pipeline.name,
      description: pipeline.description ?? null,
      concurrency: pipeline.concurrency ?? 2,
      taskCount: tasks.length,
      approvalCount: tasks.filter((t) => t.approvalRequired).length,
      stages: [...grouped.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([stage, keys]) => ({ stage, keys })),
    };
  });

  const lineCount = $derived(text ? text.split('\n').length : 0);

  function selectTemplate(id: string) {
    templateId = id;
    text = templateJson(id);
    submitError = null;
    submitDetails = [];
  }

  function formatJson() {
    try {
      const parsed: unknown = JSON.parse(text);
      text = JSON.stringify(parsed, null, 2);
      submitError = null;
    } catch (err) {
      notify('error', `Cannot format: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function clearServerError() {
    if (submitError) {
      submitError = null;
      submitDetails = [];
    }
  }

  async function submit() {
    if (submitting) return;
    if (!canOperate) {
      notify('error', 'Your API key role cannot create runs. Operator or admin is required.');
      return;
    }
    const current = analysis;
    if (!current.ok) return;
    submitting = true;
    submitError = null;
    submitDetails = [];
    try {
      const result = await client.createRun(current.pipeline);
      notify('success', result.replayed ? `Replayed existing run "${result.run.name}".` : `Run "${result.run.name}" created.`);
      navigate(`/runs/${encodeURIComponent(result.run.id)}`);
    } catch (err) {
      submitError = errorMessage(err);
      const details: string[] = [];
      if (err instanceof ApiError) {
        const d = err.details;
        let arr: unknown[] = [];
        if (Array.isArray(d)) arr = d;
        else if (d && typeof d === 'object') {
          const nested = (d as Record<string, unknown>).errors;
          if (Array.isArray(nested)) arr = nested;
          else if (typeof (d as Record<string, unknown>).message === 'string') details.push((d as Record<string, unknown>).message as string);
        }
        for (const item of arr.slice(0, 12)) {
          if (typeof item === 'string') details.push(item);
          else if (item && typeof item === 'object') {
            const rec = item as Record<string, unknown>;
            const path = typeof rec.path === 'string' ? `${rec.path}: ` : '';
            details.push(`${path}${typeof rec.message === 'string' ? rec.message : JSON.stringify(rec)}`);
          }
        }
      }
      submitDetails = details;
      notify('error', `Could not create run: ${submitError}`);
    } finally {
      submitting = false;
    }
  }

  function onEditorKeydown(event: KeyboardEvent) {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      void submit();
    }
  }
</script>

<div class="page">
  <div class="page-head">
    <div class="page-head-main">
      <span class="eyebrow"><Icon name="plus" size={13} /> Author pipeline</span>
      <h1 class="page-title">New run</h1>
      <p class="page-sub">Define a pipeline as JSON, validate its task graph, and submit it to the orchestrator.</p>
    </div>
  </div>

  {#if submitError}
    <div class="banner banner-danger" role="alert" aria-live="assertive">
      <span class="banner-icon"><Icon name="alert" size={17} /></span>
      <div class="banner-body">
        <span class="banner-title">The server rejected this pipeline</span>
        <span class="banner-text">{submitError}</span>
        {#if submitDetails.length > 0}
          <ul class="server-details">
            {#each submitDetails as detail, i (i)}
              <li>{detail}</li>
            {/each}
          </ul>
        {/if}
      </div>
    </div>
  {/if}

  <div class="editor-layout">
    <section class="card editor-card" aria-labelledby="editor-title">
      <div class="card-head">
        <div>
          <h2 id="editor-title" class="card-title">Pipeline definition</h2>
          <p class="card-sub">JSON · {lineCount} lines · Ctrl/⌘ + Enter to submit</p>
        </div>
        <div class="card-head-actions">
          <button type="button" class="btn btn-ghost btn-sm" onclick={formatJson}>
            <Icon name="layers" size={14} /> Format JSON
          </button>
        </div>
      </div>
      <div class="editor-body">
        <label class="sr-only" for="pipeline-json">Pipeline definition JSON</label>
        <textarea
          id="pipeline-json"
          class="textarea code-editor"
          bind:value={text}
          oninput={clearServerError}
          onkeydown={onEditorKeydown}
          spellcheck="false"
          autocapitalize="off"
          autocomplete="off"
          aria-invalid={analysis.ok ? 'false' : 'true'}
          aria-describedby="validation-status"
          disabled={submitting}
        ></textarea>
      </div>
    </section>

    <aside class="side-column">
      <section class="card card-pad" aria-labelledby="templates-title">
        <h2 id="templates-title" class="card-title">Templates</h2>
        <div class="template-list">
          {#each PIPELINE_TEMPLATES as template (template.id)}
            <button
              type="button"
              class="template-btn"
              aria-pressed={templateId === template.id}
              onclick={() => selectTemplate(template.id)}
              disabled={submitting}
            >
              <span class="template-radio" aria-hidden="true"></span>
              <span class="template-text">
                <span class="template-label">{template.label}</span>
                <span class="template-desc">{template.description}</span>
              </span>
            </button>
          {/each}
        </div>
      </section>

      <section class="card card-pad validation-card" aria-labelledby="validation-title" id="validation-status" aria-live="polite">
        <div class="validation-head">
          <h2 id="validation-title" class="card-title">Validation</h2>
          {#if analysis.ok}
            <span class="pill pill-success pill-sm"><span class="pill-dot" aria-hidden="true"></span>Valid</span>
          {:else}
            <span class="pill pill-danger pill-sm"><span class="pill-dot" aria-hidden="true"></span>Needs fixes</span>
          {/if}
        </div>

        {#if !analysis.ok}
          {#if analysis.parseError}
            <div class="issue-box" role="alert">
              <span class="issue-path mono">JSON</span>
              <span class="issue-msg">{analysis.parseError}</span>
            </div>
          {:else}
            <p class="issue-summary">
              {analysis.issues.length} {analysis.issues.length === 1 ? 'issue' : 'issues'} found — fix them to enable submission.
            </p>
            <ul class="issue-list">
              {#each analysis.issues.slice(0, 10) as issue, i (i)}
                <li class="issue-box">
                  <span class="issue-path mono">{issue.path || '$'}</span>
                  <span class="issue-msg">{issue.message}</span>
                </li>
              {/each}
              {#if analysis.issues.length > 10}
                <li class="issue-more">+ {analysis.issues.length - 10} more issues…</li>
              {/if}
            </ul>
          {/if}
        {:else if preview}
          <dl class="summary-list">
            <div><dt>Name</dt><dd>{preview.name}</dd></div>
            <div><dt>Tasks</dt><dd class="mono">{preview.taskCount}</dd></div>
            <div><dt>Concurrency</dt><dd class="mono">{preview.concurrency}</dd></div>
            <div><dt>Approval gates</dt><dd class="mono">{preview.approvalCount}</dd></div>
          </dl>
          {#if preview.description}
            <p class="preview-desc">{preview.description}</p>
          {/if}
          <div class="stage-preview">
            <span class="preview-label">Execution stages</span>
            {#each preview.stages as stage (stage.stage)}
              <div class="stage-preview-row">
                <span class="stage-num">S{stage.stage + 1}</span>
                <div class="chips">
                  {#each stage.keys as key (key)}
                    <span class="chip chip-mono">{key}</span>
                  {/each}
                </div>
              </div>
            {/each}
          </div>
        {/if}

        <div class="submit-area">
          <button
            type="button"
            class="btn btn-primary btn-lg btn-block"
            onclick={() => void submit()}
            disabled={!analysis.ok || submitting || !canOperate}
            title={!canOperate ? 'Requires operator or admin role' : undefined}
          >
            {#if submitting}
              <span class="spinner" aria-hidden="true"></span> Starting run…
            {:else}
              <Icon name="play" size={16} /> Start run
            {/if}
          </button>
          {#if !canOperate}
            <p class="submit-hint submit-hint-warn">Your API key has the viewer role. Operator or admin is required to create runs.</p>
          {:else if client.mode === 'demo'}
            <p class="submit-hint">Demo mode: the run is simulated entirely in this browser tab.</p>
          {:else}
            <p class="submit-hint">The run starts immediately and opens on its detail page.</p>
          {/if}
        </div>
      </section>
    </aside>
  </div>
</div>

<style>
  .editor-layout {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 350px;
    gap: 18px;
    align-items: start;
  }

  .editor-card {
    overflow: hidden;
    min-width: 0;
  }

  .editor-body {
    padding: 14px;
  }

  .code-editor {
    width: 100%;
    min-height: 600px;
    height: calc(100vh - 290px);
    max-height: 820px;
    resize: vertical;
    font-family: var(--font-mono);
    font-size: 12.5px;
    line-height: 1.6;
    tab-size: 2;
    white-space: pre;
    overflow: auto;
    background: var(--code-bg);
    border-radius: var(--radius-md);
  }

  .side-column {
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
    position: sticky;
    top: calc(var(--topbar-height) + 14px);
  }

  .template-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 12px;
  }

  .template-btn {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    width: 100%;
    padding: 10px 11px;
    border-radius: var(--radius-md);
    border: 1px solid var(--border);
    background: var(--bg-inset);
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    transition: border-color var(--transition-fast), background var(--transition-fast);
  }

  .template-btn:hover:not(:disabled) {
    border-color: var(--border-strong);
    background: var(--bg-hover);
  }

  .template-btn[aria-pressed='true'] {
    border-color: var(--accent-border);
    background: var(--accent-soft);
  }

  .template-btn:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .template-radio {
    flex: none;
    width: 15px;
    height: 15px;
    margin-top: 2px;
    border-radius: 50%;
    border: 1.5px solid var(--border-strong);
    background: var(--bg-surface);
    display: grid;
    place-items: center;
  }

  .template-btn[aria-pressed='true'] .template-radio {
    border-color: var(--accent);
  }

  .template-btn[aria-pressed='true'] .template-radio::after {
    content: '';
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--accent);
  }

  .template-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .template-label {
    font-size: var(--text-sm);
    font-weight: 650;
    color: var(--text-primary);
  }

  .template-desc {
    font-size: var(--text-xs);
    line-height: 1.45;
    color: var(--text-muted);
  }

  .validation-card {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .validation-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .issue-summary {
    font-size: var(--text-xs);
    color: var(--danger);
    line-height: 1.5;
  }

  .issue-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
    max-height: 260px;
    overflow-y: auto;
  }

  .issue-box {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 8px 10px;
    border-radius: var(--radius-sm);
    background: var(--danger-soft);
    border: 1px solid var(--danger-border);
    font-size: var(--text-xs);
    line-height: 1.45;
    color: var(--danger);
    word-break: break-word;
  }

  .issue-path {
    font-size: 11px;
    font-weight: 700;
    color: var(--danger);
    opacity: 0.9;
  }

  .issue-msg {
    color: var(--text-secondary);
  }

  .server-details {
    margin: 4px 0 0;
    padding-left: 18px;
    font-size: var(--text-xs);
    line-height: 1.6;
    color: inherit;
  }

  .summary-list {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 7px;
  }

  .summary-list > div {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
    font-size: var(--text-xs);
  }

  .summary-list dt {
    color: var(--text-muted);
  }

  .summary-list dd {
    margin: 0;
    color: var(--text-primary);
    font-weight: 600;
    text-align: right;
    word-break: break-word;
  }

  .preview-desc {
    font-size: var(--text-xs);
    line-height: 1.55;
    color: var(--text-secondary);
  }

  .stage-preview {
    display: flex;
    flex-direction: column;
    gap: 7px;
    padding-top: 10px;
    border-top: 1px solid var(--border-subtle);
  }

  .preview-label {
    font-size: 10.5px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-muted);
  }

  .stage-preview-row {
    display: flex;
    align-items: flex-start;
    gap: 8px;
  }

  .stage-num {
    flex: none;
    font-size: 10.5px;
    font-weight: 700;
    color: var(--text-muted);
    padding: 2px 5px;
    border-radius: 5px;
    background: var(--bg-inset);
    border: 1px solid var(--border);
    margin-top: 1px;
  }

  .submit-area {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-top: 12px;
    border-top: 1px solid var(--border-subtle);
  }

  .submit-hint {
    font-size: var(--text-xs);
    line-height: 1.5;
    color: var(--text-muted);
    text-align: center;
  }

  .submit-hint-warn {
    color: var(--warning);
  }

  @media (max-width: 1080px) {
    .editor-layout {
      grid-template-columns: minmax(0, 1fr);
    }

    .side-column {
      position: static;
    }

    .code-editor {
      min-height: 380px;
      height: 440px;
    }
  }
</style>
