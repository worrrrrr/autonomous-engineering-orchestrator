<script lang="ts">
  import CodeBlock from '../components/CodeBlock.svelte';
  import Icon from '../components/Icon.svelte';

  interface Props {
    demo: boolean;
  }

  let { demo }: Props = $props();

  const REPO_URL = 'https://github.com/worrrrrr/autonomous-engineering-orchestrator';
  const RELEASES_URL = 'https://github.com/worrrrrr/autonomous-engineering-orchestrator/releases';
  const README_URL = 'https://github.com/worrrrrr/autonomous-engineering-orchestrator#readme';

  interface EnvRow {
    name: string;
    defaultValue: string;
    description: string;
  }

  const envRows: EnvRow[] = [
    { name: 'AEO_HOST', defaultValue: '127.0.0.1', description: 'Bind address for the HTTP server.' },
    { name: 'AEO_PORT', defaultValue: '8787', description: 'Port for the REST API, SSE stream, and dashboard.' },
    { name: 'AEO_DATA_DIR', defaultValue: './data', description: 'SQLite database, api-keys.json, and admin.key location.' },
    { name: 'AEO_WORKSPACE_ROOT', defaultValue: 'process.cwd()', description: 'Root directory that task working directories are resolved inside.' },
    { name: 'AEO_WEB_DIR', defaultValue: 'web/dist', description: 'Static dashboard build served with SPA fallback.' },
    { name: 'AEO_LEASE_MS', defaultValue: '30000', description: 'Worker lease duration before an attempt is considered orphaned.' },
    { name: 'AEO_HEARTBEAT_MS', defaultValue: 'lease / 3', description: 'How often a running attempt extends its lease.' },
    { name: 'AEO_POLL_MS', defaultValue: '100', description: 'Scheduler polling interval.' },
    { name: 'AEO_MAX_CONCURRENCY', defaultValue: '8', description: 'Global cap on task attempts running across all runs.' },
    {
      name: 'AEO_ALLOWED_BINARIES',
      defaultValue: 'Windows: node, git, python, python3 · Linux/macOS: node, npm, npx, git, python, python3',
      description:
        'Comma-separated executable allowlist for the shell adapter. Windows defaults omit npm/npx because they are .cmd shims; .cmd/.bat shims are rejected on Windows (spawned without a shell).',
    },
    { name: 'AEO_RATE_LIMIT_PER_MIN', defaultValue: '240', description: 'Per-key API request limit per minute (0 disables).' },
    { name: 'AEO_API_KEYS', defaultValue: '—', description: 'Optional JSON array of {id,name,role,key} keys overriding the key file.' },
    { name: 'AEO_CORS_ORIGIN', defaultValue: 'disabled', description: 'Optional single origin allowed to call /api/* cross-origin.' },
    { name: 'AEO_SERVER', defaultValue: 'http://127.0.0.1:8787', description: 'CLI default server URL.' },
    { name: 'AEO_TOKEN', defaultValue: 'data/admin.key', description: 'CLI default API key (falls back to the admin key file).' },
  ];

  const roles = [
    {
      role: 'viewer',
      tone: 'neutral',
      allow: 'Read runs, tasks, attempts, events, approvals, and /metrics.',
      deny: 'Cannot create, cancel, approve, reject, or read the audit log.',
    },
    {
      role: 'operator',
      tone: 'info',
      allow: 'Everything a viewer can do, plus create runs, cancel runs, approve, and reject.',
      deny: 'Cannot read or verify the audit log.',
    },
    {
      role: 'admin',
      tone: 'accent',
      allow: 'Full access, including the audit log and chain verification.',
      deny: '—',
    },
  ];

  function scrollToQuickstart() {
    document.getElementById('quickstart')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
</script>

<div class="page docs-page">
  <div class="page-head">
    <div class="page-head-main">
      <span class="eyebrow"><Icon name="docs" size={13} /> Documentation & about</span>
      <h1 class="page-title">AEO — Autonomous Engineering Orchestrator</h1>
      <p class="page-sub">
        A durable DAG scheduler with approval gates, hash-chained auditing, REST + SSE API, CLI, and this
        operations console — running on Node 26 with zero runtime dependencies.
      </p>
    </div>
    <div class="page-actions">
      <a class="btn btn-secondary btn-sm" href={REPO_URL} target="_blank" rel="noopener noreferrer">
        <Icon name="github" size={15} /> GitHub
      </a>
      <a class="btn btn-primary btn-sm" href={RELEASES_URL} target="_blank" rel="noopener noreferrer">
        <Icon name="external" size={14} /> Releases
      </a>
    </div>
  </div>

  {#if demo}
    <div class="demo-callout" role="note">
      <div class="demo-callout-main">
        <span class="icon-tile icon-tile-warning"><Icon name="info" size={18} /></span>
        <div>
          <p class="demo-callout-title">Interactive demo — simulated data in your browser. Run locally for real execution.</p>
          <p class="demo-callout-text">
            This build is a static SPA. Runs, tasks, approvals, and timers live only in this tab and reset on
            reload; no network requests are made. Install AEO locally to execute real commands, persist state in
            SQLite, and stream real server-sent events.
          </p>
        </div>
      </div>
      <div class="demo-callout-actions">
        <button type="button" class="btn btn-primary btn-sm" onclick={scrollToQuickstart}>
          <Icon name="terminal" size={14} /> Local quickstart
        </button>
        <a class="btn btn-secondary btn-sm" href={README_URL} target="_blank" rel="noopener noreferrer">
          <Icon name="docs" size={14} /> Read the README
        </a>
      </div>
    </div>
  {/if}

  <section class="card card-pad" id="quickstart" aria-labelledby="quickstart-title">
    <div class="section-head">
      <span class="icon-tile"><Icon name="terminal" size={18} /></span>
      <div>
        <h2 id="quickstart-title" class="card-title">Quickstart</h2>
        <p class="card-sub">From a fresh checkout to an approved run in about a minute.</p>
      </div>
    </div>

    <ol class="steps">
      <li class="step">
        <div class="step-num">1</div>
        <div class="step-body">
          <h3>Install dependencies</h3>
          <p>Requires Node 26+ (native TypeScript execution and <code>node:sqlite</code>). There are no runtime dependencies.</p>
          <CodeBlock code="npm install" label="Terminal" compact />
        </div>
      </li>
      <li class="step">
        <div class="step-num">2</div>
        <div class="step-body">
          <h3>Start the orchestrator</h3>
          <p>
            Serves the dashboard and API at <code>http://127.0.0.1:8787</code>, prints the admin key location, and
            writes the admin key to <code>data/admin.key</code>. Paste that key into the sign-in screen.
          </p>
          <CodeBlock code="npm start" label="Terminal" compact />
        </div>
      </li>
      <li class="step">
        <div class="step-num">3</div>
        <div class="step-body">
          <h3>Submit a pipeline</h3>
          <p>The engineering pipeline runs plan → implement → test + docs, then pauses at the approval-gated review task.</p>
          <CodeBlock code="node src/cli.ts run examples/engineering-pipeline.json" label="Terminal" compact />
        </div>
      </li>
      <li class="step">
        <div class="step-num">4</div>
        <div class="step-body">
          <h3>Approve the review gate</h3>
          <p>Decide from this dashboard's Approvals page or from the CLI. Approving queues the task; rejecting fails the run.</p>
          <CodeBlock code={'node src/cli.ts approvals\nnode src/cli.ts approve <approval-id> --note "Looks good"'} label="Terminal" compact />
        </div>
      </li>
      <li class="step">
        <div class="step-num">5</div>
        <div class="step-body">
          <h3>Verify the audit trail</h3>
          <p>Recomputes every SHA-256 hash link. The same check is available on the Audit page.</p>
          <CodeBlock code="node src/cli.ts audit --verify" label="Terminal" compact />
        </div>
      </li>
    </ol>
  </section>

  <section class="card card-pad" aria-labelledby="architecture-title">
    <div class="section-head">
      <span class="icon-tile icon-tile-info"><Icon name="layers" size={18} /></span>
      <div>
        <h2 id="architecture-title" class="card-title">Architecture at a glance</h2>
        <p class="card-sub">Single-process orchestrator, durable SQLite state, static SPA client.</p>
      </div>
    </div>

    <div class="arch-grid">
      <div class="arch-card">
        <span class="arch-step">Client</span>
        <h3>Operations console</h3>
        <p>Svelte 5 + Vite SPA. Live mode authenticates with a Bearer API key and streams run events over fetch-based SSE; demo mode simulates everything in the browser.</p>
      </div>
      <div class="arch-card">
        <span class="arch-step">Interface</span>
        <h3>REST API + SSE</h3>
        <p>Role-based keys (viewer, operator, admin), JSON error envelopes, rate limiting, request IDs, Prometheus metrics, and a replayable per-run event stream.</p>
      </div>
      <div class="arch-card">
        <span class="arch-step">Engine</span>
        <h3>Durable scheduler</h3>
        <p>SQLite WAL state with leases and heartbeats, retries with exponential backoff, per-run and global concurrency caps, budgets, dependency cascades, and approval gates.</p>
      </div>
      <div class="arch-card">
        <span class="arch-step">Execution</span>
        <h3>Allowlisted shell adapter</h3>
        <p>Spawns commands without a shell, restricts binaries to an allowlist, resolves cwd inside the workspace root, caps output, and kills process trees on cancel or timeout.</p>
      </div>
    </div>

    <div class="arch-notes">
      <div class="note-box">
        <h3><Icon name="shield" size={15} /> Hash-chained audit</h3>
        <p>
          Each audit entry stores <code>prevHash</code> and a SHA-256 hash over the previous hash plus the stable
          JSON of the entry. Editing, removing, or reordering an event breaks the chain; verify from the Audit page.
          The console pages history with a newest-first id cursor
          (<code>GET /api/audit?limit=100&amp;beforeId=&lt;id&gt;</code>), and the response <code>total</code> is the
          exact number of events in the chain.
        </p>
      </div>
      <div class="note-box">
        <h3><Icon name="lock" size={15} /> Approval lifecycle</h3>
        <p>
          A task with <code>approvalRequired</code> moves to <code>waiting_approval</code> before its first attempt
          and creates exactly one pending approval. Approving returns it to <code>pending</code>; rejecting fails
          the task and cascades cancellation to the rest of the run.
        </p>
      </div>
    </div>
  </section>

  <div class="two-col">
    <section class="card card-pad" aria-labelledby="roles-title">
      <div class="section-head">
        <span class="icon-tile icon-tile-success"><Icon name="key" size={18} /></span>
        <div>
          <h2 id="roles-title" class="card-title">API key roles</h2>
          <p class="card-sub">Keys are stored as SHA-256 hashes in <code>data/api-keys.json</code>.</p>
        </div>
      </div>
      <div class="role-list">
        {#each roles as item (item.role)}
          <div class="role-row">
            <span class="pill pill-{item.tone} pill-sm"><span class="pill-dot" aria-hidden="true"></span>{item.role}</span>
            <div class="role-text">
              <span>{item.allow}</span>
              {#if item.deny !== '—'}<span class="role-deny">{item.deny}</span>{/if}
            </div>
          </div>
        {/each}
      </div>
      <CodeBlock code={'node src/cli.ts keys create --role operator --name dashboard\nnode src/cli.ts keys list'} label="Create scoped keys" compact />
    </section>

    <section class="card card-pad" aria-labelledby="links-title">
      <div class="section-head">
        <span class="icon-tile"><Icon name="docs" size={18} /></span>
        <div>
          <h2 id="links-title" class="card-title">Project links</h2>
          <p class="card-sub">Source, release notes, and deeper documentation.</p>
        </div>
      </div>
      <ul class="link-list">
        <li>
          <a href={REPO_URL} target="_blank" rel="noopener noreferrer">
            <span class="link-icon"><Icon name="github" size={17} /></span>
            <span class="link-text"><strong>GitHub repository</strong><span>worrrrrr/autonomous-engineering-orchestrator</span></span>
            <Icon name="external" size={14} />
          </a>
        </li>
        <li>
          <a href={RELEASES_URL} target="_blank" rel="noopener noreferrer">
            <span class="link-icon"><Icon name="zap" size={17} /></span>
            <span class="link-text"><strong>Releases</strong><span>Download the v0.1.0 bundle and installers</span></span>
            <Icon name="external" size={14} />
          </a>
        </li>
        <li>
          <a href={README_URL} target="_blank" rel="noopener noreferrer">
            <span class="link-icon"><Icon name="docs" size={17} /></span>
            <span class="link-text"><strong>README</strong><span>Quickstart, CLI reference, and configuration</span></span>
            <Icon name="external" size={14} />
          </a>
        </li>
        <li>
          <a href={`${REPO_URL}/tree/main/docs`} target="_blank" rel="noopener noreferrer">
            <span class="link-icon"><Icon name="layers" size={17} /></span>
            <span class="link-text"><strong>Documentation folder</strong><span>Architecture, runbook, threat model, ADRs</span></span>
            <Icon name="external" size={14} />
          </a>
        </li>
      </ul>
    </section>
  </div>

  <section class="card table-card" aria-labelledby="env-title">
    <div class="card-head">
      <div>
        <h2 id="env-title" class="card-title">Environment variables</h2>
        <p class="card-sub">Server and CLI configuration — all optional with sensible local defaults.</p>
      </div>
    </div>
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th scope="col">Variable</th>
            <th scope="col">Default</th>
            <th scope="col">Purpose</th>
          </tr>
        </thead>
        <tbody>
          {#each envRows as row (row.name)}
            <tr>
              <td><code class="env-name">{row.name}</code></td>
              <td><code class="env-default">{row.defaultValue}</code></td>
              <td>{row.description}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </section>
</div>

<style>
  .docs-page {
    max-width: 1180px;
  }

  .section-head {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-bottom: 16px;
  }

  .demo-callout {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 14px;
    padding: 16px 18px;
    border-radius: var(--radius-lg);
    border: 1px solid var(--warning-border);
    background: var(--warning-soft);
  }

  .demo-callout-main {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    flex: 1 1 420px;
    min-width: 0;
  }

  .demo-callout-title {
    font-size: var(--text-sm);
    font-weight: 700;
    color: var(--warning);
    line-height: 1.45;
  }

  .demo-callout-text {
    margin-top: 4px;
    font-size: var(--text-xs);
    line-height: 1.6;
    color: var(--text-secondary);
  }

  .demo-callout-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  .steps {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }

  .step {
    display: flex;
    gap: 13px;
    align-items: flex-start;
  }

  .step-num {
    flex: none;
    width: 28px;
    height: 28px;
    border-radius: 9px;
    display: grid;
    place-items: center;
    background: var(--accent-soft);
    border: 1px solid var(--accent-border);
    color: var(--accent);
    font-size: var(--text-xs);
    font-weight: 750;
  }

  .step-body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 7px;
  }

  .step-body h3 {
    font-size: var(--text-sm);
    font-weight: 650;
    color: var(--text-primary);
  }

  .step-body p {
    font-size: var(--text-sm);
    line-height: 1.6;
    color: var(--text-secondary);
  }

  .step-body code,
  .section-head code,
  .note-box code {
    padding: 1px 5px;
    border-radius: 5px;
    background: var(--bg-inset);
    border: 1px solid var(--border);
    font-size: 11.5px;
    color: var(--text-secondary);
  }

  .arch-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 12px;
  }

  .arch-card {
    padding: 14px;
    border-radius: var(--radius-md);
    background: var(--bg-inset);
    border: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .arch-step {
    align-self: flex-start;
    width: fit-content;
    font-size: 10px;
    font-weight: 750;
    letter-spacing: 0.09em;
    text-transform: uppercase;
    color: var(--accent);
  }

  .arch-card h3 {
    font-size: var(--text-sm);
    font-weight: 650;
    color: var(--text-primary);
  }

  .arch-card p {
    font-size: var(--text-xs);
    line-height: 1.6;
    color: var(--text-secondary);
  }

  .arch-notes {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
    gap: 12px;
    margin-top: 12px;
  }

  .note-box {
    padding: 13px 14px;
    border-radius: var(--radius-md);
    border: 1px dashed var(--border-strong);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .note-box h3 {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: var(--text-xs);
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--text-primary);
  }

  .note-box h3 :global(svg) {
    color: var(--accent);
  }

  .note-box p {
    font-size: var(--text-xs);
    line-height: 1.65;
    color: var(--text-secondary);
  }

  .two-col {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
    gap: 16px;
    align-items: start;
  }

  .role-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin-bottom: 14px;
  }

  .role-row {
    display: flex;
    align-items: flex-start;
    gap: 10px;
  }

  .role-row > :global(.pill) {
    flex: none;
    width: 78px;
    justify-content: center;
    margin-top: 1px;
  }

  .role-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    font-size: var(--text-xs);
    line-height: 1.55;
    color: var(--text-secondary);
  }

  .role-deny {
    color: var(--text-muted);
  }

  .link-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .link-list a {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 11px;
    border-radius: var(--radius-md);
    border: 1px solid var(--border);
    background: var(--bg-inset);
    color: var(--text-secondary);
    transition: border-color var(--transition-fast), background var(--transition-fast);
  }

  .link-list a:hover {
    border-color: var(--accent-border);
    background: var(--bg-hover);
    color: var(--text-primary);
  }

  .link-icon {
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

  .link-text {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .link-text strong {
    font-size: var(--text-sm);
    font-weight: 650;
    color: var(--text-primary);
  }

  .link-text span {
    font-size: var(--text-xs);
    color: var(--text-muted);
  }

  .env-name {
    font-size: 12px;
    font-weight: 600;
    color: var(--accent);
    white-space: nowrap;
  }

  .env-default {
    font-size: 11.5px;
    color: var(--text-secondary);
    white-space: nowrap;
  }

  @media (max-width: 560px) {
    .demo-callout {
      padding: 14px;
    }

    .step {
      gap: 10px;
    }

    .arch-card {
      padding: 12px;
    }
  }
</style>
