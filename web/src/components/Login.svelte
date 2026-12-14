<script lang="ts">
  import Icon from './Icon.svelte';

  interface Props {
    onLogin: (key: string) => Promise<void> | void;
    error: string | null;
    busy: boolean;
  }

  let { onLogin, error, busy }: Props = $props();

  let key = $state('');
  let showKey = $state(false);
  let localError = $state<string | null>(null);

  const shownError = $derived(localError ?? error);

  async function submit() {
    if (busy) return;
    if (!key.trim()) {
      localError = 'Enter an API key to continue.';
      return;
    }
    localError = null;
    await onLogin(key);
  }

  function onInput() {
    if (localError) localError = null;
  }
</script>

<div class="login-shell">
  <div class="login-hero">
    <div class="hero-brand">
      <span class="brand-mark"><Icon name="logo" size={22} /></span>
      <div class="hero-brand-text">
        <strong>AEO</strong>
        <span>Autonomous Engineering Orchestrator</span>
      </div>
    </div>

    <div class="hero-copy">
      <span class="eyebrow"><Icon name="zap" size={13} /> Operations console</span>
      <h1>Durable orchestration for engineering pipelines.</h1>
      <p>
        Submit DAG pipelines, watch tasks execute in real time, approve risky steps, and verify a
        tamper-evident audit trail — all from one console.
      </p>
    </div>

    <ul class="hero-features">
      <li>
        <span class="feature-icon"><Icon name="layers" size={16} /></span>
        <div>
          <strong>Durable DAG scheduler</strong>
          <span>SQLite-backed state, leases, retries with backoff, and budgets.</span>
        </div>
      </li>
      <li>
        <span class="feature-icon"><Icon name="approvals" size={16} /></span>
        <div>
          <strong>Human approval gates</strong>
          <span>Pause tasks before execution until an operator approves or rejects.</span>
        </div>
      </li>
      <li>
        <span class="feature-icon"><Icon name="audit" size={16} /></span>
        <div>
          <strong>Hash-chained audit log</strong>
          <span>SHA-256 linked events for every run, decision, and completion.</span>
        </div>
      </li>
      <li>
        <span class="feature-icon"><Icon name="runs" size={16} /></span>
        <div>
          <strong>Live event streaming</strong>
          <span>Server-sent events refresh run details the moment state changes.</span>
        </div>
      </li>
    </ul>

    <div class="hero-foot">
      <a href="?demo=1" class="demo-link"><Icon name="play" size={13} /> Explore the interactive demo</a>
      <a href="https://github.com/worrrrrr/autonomous-engineering-orchestrator" target="_blank" rel="noopener noreferrer">
        <Icon name="github" size={15} /> GitHub
      </a>
    </div>
  </div>

  <div class="login-panel">
    <form class="login-card" onsubmit={(e) => { e.preventDefault(); void submit(); }}>
      <div class="login-card-head">
        <span class="lock-tile"><Icon name="lock" size={20} /></span>
        <h2>Connect to your orchestrator</h2>
        <p>Sign in with an AEO API key. It is stored only in this browser's local storage.</p>
      </div>

      {#if shownError}
        <div class="banner banner-danger" role="alert" aria-live="assertive">
          <span class="banner-icon"><Icon name="alert" size={16} /></span>
          <div class="banner-body">
            <span class="banner-title">Could not sign in</span>
            <span class="banner-text">{shownError}</span>
          </div>
        </div>
      {/if}

      <div class="field">
        <label class="field-label" for="api-key">API key</label>
        <div class="input-wrap">
          <input
            id="api-key"
            name="api-key"
            class="input mono"
            type={showKey ? 'text' : 'password'}
            bind:value={key}
            oninput={onInput}
            placeholder="aeo_admin_…"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            aria-invalid={shownError ? 'true' : undefined}
            aria-describedby="api-key-help"
            disabled={busy}
          />
          <button
            type="button"
            class="btn btn-ghost btn-icon btn-sm input-action"
            aria-label={showKey ? 'Hide API key' : 'Show API key'}
            aria-pressed={showKey}
            onclick={() => (showKey = !showKey)}
            disabled={busy}
          >
            <Icon name={showKey ? 'eye-off' : 'eye'} size={16} />
          </button>
        </div>
        <p class="field-hint" id="api-key-help">
          Use the admin key printed by <code>npm start</code> in <code>data/admin.key</code>, or create a
          scoped key with <code>aeo keys create</code>.
        </p>
      </div>

      <button type="submit" class="btn btn-primary btn-lg btn-block" disabled={busy}>
        {#if busy}
          <span class="spinner" aria-hidden="true"></span> Validating key…
        {:else}
          <Icon name="key" size={16} /> Sign in
        {/if}
      </button>

      <div class="login-divider"><span>or</span></div>

      <a href="?demo=1" class="btn btn-secondary btn-block">
        <Icon name="play" size={15} /> Open interactive demo — no server needed
      </a>

      <p class="login-foot">
        The demo runs entirely in your browser with simulated data. Run
        <code>npm start</code> locally to connect to the real orchestrator at
        <code>http://127.0.0.1:8787</code>.
      </p>
    </form>
  </div>
</div>

<style>
  .login-shell {
    min-height: 100vh;
    display: grid;
    grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr);
    gap: 32px;
    align-items: center;
    max-width: 1180px;
    margin: 0 auto;
    padding: 36px 28px;
  }

  .login-hero {
    display: flex;
    flex-direction: column;
    gap: 26px;
    min-width: 0;
  }

  .hero-brand {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .hero-brand-text {
    display: flex;
    flex-direction: column;
    line-height: 1.2;
  }

  .hero-brand-text strong {
    font-size: 19px;
    font-weight: 750;
    letter-spacing: 0.08em;
    color: var(--text-primary);
  }

  .hero-brand-text span {
    font-size: var(--text-xs);
    color: var(--text-muted);
    margin-top: 2px;
  }

  .hero-copy {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .hero-copy h1 {
    font-size: clamp(28px, 4vw, 42px);
    line-height: 1.1;
    letter-spacing: -0.035em;
    font-weight: 750;
    color: var(--text-primary);
    max-width: 15ch;
  }

  .hero-copy p {
    font-size: var(--text-md);
    line-height: 1.6;
    color: var(--text-secondary);
    max-width: 48ch;
  }

  .hero-features {
    list-style: none;
    padding: 0;
    margin: 0;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 14px 20px;
  }

  .hero-features li {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    min-width: 0;
  }

  .feature-icon {
    flex: none;
    width: 32px;
    height: 32px;
    border-radius: 10px;
    display: grid;
    place-items: center;
    background: var(--accent-soft);
    border: 1px solid var(--accent-border);
    color: var(--accent);
  }

  .hero-features strong {
    display: block;
    font-size: var(--text-sm);
    font-weight: 650;
    color: var(--text-primary);
  }

  .hero-features span {
    display: block;
    margin-top: 2px;
    font-size: var(--text-xs);
    line-height: 1.5;
    color: var(--text-muted);
  }

  .hero-foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 18px;
    font-size: var(--text-sm);
    padding-top: 4px;
  }

  .hero-foot a {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--text-secondary);
    font-weight: 550;
  }

  .hero-foot a:hover {
    color: var(--accent);
  }

  .hero-foot .demo-link {
    color: var(--accent);
  }

  .login-panel {
    display: flex;
    justify-content: center;
  }

  .login-card {
    width: 100%;
    max-width: 440px;
    display: flex;
    flex-direction: column;
    gap: 18px;
    padding: 28px;
    border-radius: var(--radius-xl);
    background: var(--card-bg);
    border: 1px solid var(--card-border);
    box-shadow: var(--shadow-lg);
  }

  .login-card-head {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .lock-tile {
    width: 42px;
    height: 42px;
    border-radius: 13px;
    display: grid;
    place-items: center;
    background: var(--accent-soft);
    border: 1px solid var(--accent-border);
    color: var(--accent);
    margin-bottom: 6px;
  }

  .login-card h2 {
    font-size: var(--text-xl);
    font-weight: 700;
    letter-spacing: -0.02em;
    color: var(--text-primary);
  }

  .login-card-head p {
    font-size: var(--text-sm);
    line-height: 1.55;
    color: var(--text-secondary);
  }

  .login-foot {
    font-size: var(--text-xs);
    line-height: 1.6;
    color: var(--text-muted);
    text-align: center;
  }

  .login-foot code,
  .field-hint code {
    padding: 1px 5px;
    border-radius: 5px;
    background: var(--bg-inset);
    border: 1px solid var(--border);
    color: var(--text-secondary);
    font-size: 11px;
  }

  .login-divider {
    display: flex;
    align-items: center;
    gap: 10px;
    color: var(--text-muted);
    font-size: var(--text-xs);
    text-transform: uppercase;
    letter-spacing: 0.08em;
  }

  .login-divider::before,
  .login-divider::after {
    content: '';
    flex: 1;
    height: 1px;
    background: var(--border);
  }

  @media (max-width: 920px) {
    .login-shell {
      grid-template-columns: minmax(0, 1fr);
      max-width: 560px;
      padding: 24px 16px 40px;
      gap: 22px;
    }

    .hero-features {
      display: none;
    }

    .hero-copy h1 {
      font-size: 28px;
      max-width: none;
    }

    .hero-copy p {
      font-size: var(--text-sm);
    }

    .login-card {
      padding: 22px;
    }
  }
</style>
