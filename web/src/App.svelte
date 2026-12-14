<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { DemoClient } from './lib/demo';
  import { ApiError, errorMessage } from './lib/errors';
  import { LiveClient } from './lib/live';
  import type { ApiClient } from './lib/client';
  import {
    isDemoMode,
    parseHash,
    readStoredKey,
    removeStoredKey,
    writeStoredKey,
    type Route,
  } from './lib/router';
  import type { Me, Toast, ToastKind } from './lib/types';
  import Icon from './components/Icon.svelte';
  import Login from './components/Login.svelte';
  import ToastHost from './components/ToastHost.svelte';
  import Approvals from './pages/Approvals.svelte';
  import Audit from './pages/Audit.svelte';
  import Docs from './pages/Docs.svelte';
  import NewRun from './pages/NewRun.svelte';
  import Overview from './pages/Overview.svelte';
  import RunDetail from './pages/RunDetail.svelte';
  import Runs from './pages/Runs.svelte';

  const REPO_URL = 'https://github.com/worrrrrr/autonomous-engineering-orchestrator';
  const demo = isDemoMode();
  const demoUser: Me = { id: 'demo-operator', name: 'Demo Operator', role: 'admin' };

  function initialTheme(): 'dark' | 'light' {
    try {
      return window.localStorage.getItem('aeo.theme') === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  }

  function applyTheme(value: 'dark' | 'light') {
    try {
      document.documentElement.dataset.theme = value;
    } catch {
      /* ignore */
    }
  }

  const demoClient = demo ? new DemoClient() : null;

  let theme = $state<'dark' | 'light'>(initialTheme());
  let apiKey = $state<string>(demo ? '' : readStoredKey());
  let user = $state<Me | null>(demo ? demoUser : null);
  let booting = $state<boolean>(!demo);
  let loginBusy = $state(false);
  let loginError = $state<string | null>(null);
  let route = $state<Route>(parseHash(window.location.hash));
  let toasts = $state<Toast[]>([]);
  let pendingCount = $state(0);

  let toastSeq = 0;
  const toastTimers = new Map<number, ReturnType<typeof setTimeout>>();

  function handleUnauthorized() {
    if (demo) return;
    const hadUser = user !== null;
    apiKey = '';
    removeStoredKey();
    if (hadUser) {
      user = null;
      loginError = 'Your session expired or the API key was rejected. Please sign in again.';
    }
  }

  const liveClient = new LiveClient({
    getKey: () => apiKey,
    onUnauthorized: handleUnauthorized,
  });

  const client: ApiClient = demo && demoClient ? demoClient : liveClient;

  const canOperate = $derived(demo || user?.role === 'admin' || user?.role === 'operator');
  const routeId = $derived(route.name === 'run' ? route.id : '');
  const displayName = $derived(user?.name ?? 'User');
  const displayRole = $derived(user?.role ?? 'viewer');

  const initials = $derived.by(() => {
    const name = user?.name ?? '';
    const parts = name.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return 'A';
    return (
      parts
        .slice(0, 2)
        .map((part) => part[0]?.toUpperCase() ?? '')
        .join('') || 'A'
    );
  });

  const navItems = [
    { key: 'overview', href: '#/', label: 'Overview', icon: 'overview' },
    { key: 'runs', href: '#/runs', label: 'Runs', icon: 'runs' },
    { key: 'approvals', href: '#/approvals', label: 'Approvals', icon: 'approvals' },
    { key: 'audit', href: '#/audit', label: 'Audit', icon: 'audit' },
    { key: 'new', href: '#/new', label: 'New Run', icon: 'plus' },
    { key: 'docs', href: '#/docs', label: 'Docs', icon: 'docs' },
  ] as const;

  function navActive(key: string): boolean {
    if (key === 'runs') return route.name === 'runs' || route.name === 'run';
    return route.name === key;
  }

  function notify(kind: ToastKind, message: string) {
    const id = ++toastSeq;
    toasts = [...toasts, { id, kind, message }];
    const timer = setTimeout(() => dismissToast(id), kind === 'error' ? 7000 : 4200);
    toastTimers.set(id, timer);
  }

  function dismissToast(id: number) {
    const timer = toastTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      toastTimers.delete(id);
    }
    toasts = toasts.filter((toast) => toast.id !== id);
  }

  function toggleTheme() {
    theme = theme === 'dark' ? 'light' : 'dark';
    applyTheme(theme);
    try {
      window.localStorage.setItem('aeo.theme', theme);
    } catch {
      /* storage unavailable */
    }
  }

  function navigate(path: string) {
    const target = path.startsWith('#') ? path : `#${path}`;
    if (window.location.hash === target) {
      route = parseHash(target);
    } else {
      window.location.hash = target;
    }
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  async function refreshPendingCount() {
    if (!user) return;
    try {
      const list = await client.listApprovals({ status: 'pending', limit: 1000 });
      pendingCount = list.length;
    } catch {
      /* badge refresh errors are ignored */
    }
  }

  $effect(() => {
    if (user && route) {
      void refreshPendingCount();
    }
  });

  async function handleLogin(key: string) {
    if (loginBusy) return;
    const trimmed = key.trim();
    if (!trimmed) {
      loginError = 'Enter an API key to continue.';
      return;
    }
    loginBusy = true;
    loginError = null;
    apiKey = trimmed;
    try {
      const me = await liveClient.getMe();
      writeStoredKey(trimmed);
      user = me;
      loginError = null;
      notify('success', `Signed in as ${me.name} (${me.role}).`);
    } catch (err) {
      apiKey = '';
      removeStoredKey();
      if (err instanceof ApiError && err.status === 401) {
        loginError = 'Invalid API key. Check data/admin.key or create a key with the CLI.';
      } else {
        loginError = errorMessage(err);
      }
    } finally {
      loginBusy = false;
    }
  }

  function handleLogout() {
    if (demo) return;
    apiKey = '';
    removeStoredKey();
    user = null;
    loginError = null;
    pendingCount = 0;
    if (window.location.hash && window.location.hash !== '#/') {
      window.location.hash = '#/';
    }
    notify('info', 'Signed out.');
  }

  onMount(() => {
    applyTheme(theme);
    const onHash = () => {
      route = parseHash(window.location.hash);
      window.scrollTo({ top: 0, behavior: 'auto' });
    };
    window.addEventListener('hashchange', onHash);

    let cancelled = false;
    if (demo) {
      booting = false;
    } else if (apiKey) {
      void (async () => {
        try {
          const me = await liveClient.getMe();
          if (cancelled) return;
          user = me;
          loginError = null;
        } catch (err) {
          if (cancelled) return;
          apiKey = '';
          removeStoredKey();
          if (err instanceof ApiError && err.status === 401) {
            loginError = 'Your saved API key was rejected. Enter a valid key to continue.';
          } else {
            loginError = errorMessage(err);
          }
        } finally {
          if (!cancelled) booting = false;
        }
      })();
    } else {
      booting = false;
    }

    const pendingTimer = setInterval(() => {
      void refreshPendingCount();
    }, 6000);

    return () => {
      cancelled = true;
      window.removeEventListener('hashchange', onHash);
      clearInterval(pendingTimer);
    };
  });

  onDestroy(() => {
    if (demoClient) demoClient.cleanup();
    for (const timer of toastTimers.values()) clearTimeout(timer);
    toastTimers.clear();
  });
</script>

{#if booting}
  <div class="boot-screen">
    <span class="brand-mark"><Icon name="logo" size={22} /></span>
    <div class="boot-row"><span class="spinner" aria-hidden="true"></span> Connecting to AEO server…</div>
  </div>
{:else if !user}
  <Login onLogin={handleLogin} error={loginError} busy={loginBusy} />
{:else}
  <a
    class="skip-link"
    href="#main-content"
    onclick={(e) => {
      e.preventDefault();
      document.getElementById('main-content')?.focus();
    }}
  >
    Skip to content
  </a>
  <div class="app-shell">
    <aside class="sidebar" aria-label="Sidebar">
      <a class="brand" href="#/" aria-label="AEO home">
        <span class="brand-mark"><Icon name="logo" size={21} /></span>
        <span class="brand-text">
          <span class="brand-name">AEO</span>
          <span class="brand-sub">Autonomous Engineering Orchestrator</span>
        </span>
      </a>
      <div class="nav-label">Console</div>
      <nav class="nav" aria-label="Primary navigation">
        {#each navItems as item (item.key)}
          <a
            class="nav-link"
            class:active={navActive(item.key)}
            href={item.href}
            aria-current={navActive(item.key) ? 'page' : undefined}
          >
            <Icon name={item.icon} size={17} />
            <span>{item.label}</span>
            {#if item.key === 'approvals' && pendingCount > 0}
              <span class="nav-badge" aria-label="{pendingCount} pending approvals">{pendingCount}</span>
            {/if}
          </a>
        {/each}
      </nav>
      <div class="sidebar-foot">
        <div class="side-card">
          <div class="side-card-title">
            <Icon name={demo ? 'play' : 'shield'} size={14} />
            {demo ? 'Interactive demo' : 'Connected live'}
          </div>
          <p>
            {#if demo}
              Simulated data lives in this browser tab and resets on reload. No network calls are made.
            {:else}
              Signed in as {displayName} ({displayRole}). Runs, approvals, and events stream from your AEO server.
            {/if}
          </p>
        </div>
        <div class="side-links">
          <a href={REPO_URL} target="_blank" rel="noopener noreferrer"><Icon name="github" size={14} /> GitHub</a>
          <span>v0.1.0</span>
        </div>
      </div>
    </aside>

    <div class="main-col">
      <header class="topbar">
        <div class="topbar-spacer"></div>
        <span
          class="mode-badge"
          class:mode-live={!demo}
          class:mode-demo={demo}
          title={demo ? 'Demo mode — simulated in your browser' : 'Live mode — connected to the AEO server'}
        >
          <span class="mode-dot" aria-hidden="true"></span>{demo ? 'DEMO' : 'LIVE'}
        </span>
        <a
          class="icon-btn"
          href={REPO_URL}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="AEO on GitHub"
          title="GitHub repository"
        >
          <Icon name="github" size={17} />
        </a>
        <button
          type="button"
          class="icon-btn"
          onclick={toggleTheme}
          aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
        >
          <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={17} />
        </button>
        <div class="user-chip" title={demo ? 'Demo Operator (admin, simulated)' : `${displayName} · ${displayRole}`}>
          <span class="avatar" aria-hidden="true">{initials}</span>
          <span class="user-meta">
            <span class="user-name">{displayName}</span>
            <span class="user-role">{displayRole}</span>
          </span>
        </div>
        {#if !demo}
          <button type="button" class="btn btn-secondary btn-sm" onclick={handleLogout} title="Sign out">
            <Icon name="logout" size={14} /> <span class="logout-label">Sign out</span>
          </button>
        {/if}
      </header>

      {#if demo}
        <div class="demo-strip" role="note">
          <span class="demo-strip-icon"><Icon name="info" size={14} /></span>
          <span>Interactive demo — simulated data in your browser. Run locally for real execution.</span>
          <a href="#/docs">Install &amp; quickstart →</a>
        </div>
      {/if}

      <main id="main-content" class="content" tabindex="-1">
        {#if route.name === 'overview'}
          <Overview {client} />
        {:else if route.name === 'runs'}
          <Runs {client} />
        {:else if route.name === 'run'}
          {#key routeId}
            <RunDetail {client} id={routeId} {canOperate} {notify} />
          {/key}
        {:else if route.name === 'approvals'}
          <Approvals {client} {canOperate} {notify} />
        {:else if route.name === 'audit'}
          <Audit {client} />
        {:else if route.name === 'new'}
          <NewRun {client} {canOperate} {notify} {navigate} />
        {:else if route.name === 'docs'}
          <Docs {demo} />
        {/if}
      </main>

      <footer class="app-footer">
        <span>AEO v0.1.0 — Autonomous Engineering Orchestrator</span>
        <span>
          <a href={REPO_URL} target="_blank" rel="noopener noreferrer">GitHub</a> ·
          <a href={`${REPO_URL}/releases`} target="_blank" rel="noopener noreferrer">Releases</a> ·
          <a href={`${REPO_URL}#readme`} target="_blank" rel="noopener noreferrer">README</a>
        </span>
      </footer>
    </div>
  </div>
  <ToastHost {toasts} onDismiss={dismissToast} />
{/if}

<style>
  .boot-row {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  @media (max-width: 620px) {
    .logout-label {
      display: none;
    }
  }
</style>
