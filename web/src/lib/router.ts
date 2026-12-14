export type Route =
  | { name: 'overview' }
  | { name: 'runs' }
  | { name: 'run'; id: string }
  | { name: 'approvals' }
  | { name: 'audit' }
  | { name: 'new' }
  | { name: 'docs' };

export function parseHash(raw: string): Route {
  const hash = raw.replace(/^#/, '');
  const path = hash.split('?')[0] ?? '';
  const parts = path.split('/').filter(Boolean);
  const head = parts[0];
  if (!head) return { name: 'overview' };
  if (head === 'runs') {
    if (parts[1]) {
      try {
        return { name: 'run', id: decodeURIComponent(parts[1]) };
      } catch {
        return { name: 'run', id: parts[1] };
      }
    }
    return { name: 'runs' };
  }
  if (head === 'approvals') return { name: 'approvals' };
  if (head === 'audit') return { name: 'audit' };
  if (head === 'new') return { name: 'new' };
  if (head === 'docs') return { name: 'docs' };
  return { name: 'overview' };
}

export function runHref(id: string): string {
  return `#/runs/${encodeURIComponent(id)}`;
}

export function isDemoMode(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('demo') === '1') return true;
    return window.location.hostname.endsWith('github.io');
  } catch {
    return false;
  }
}

export function readStoredKey(): string {
  try {
    return window.localStorage.getItem('aeo.key') ?? '';
  } catch {
    return '';
  }
}

export function writeStoredKey(key: string): void {
  try {
    window.localStorage.setItem('aeo.key', key);
  } catch {
    /* storage unavailable (private mode) — keep in memory only */
  }
}

export function removeStoredKey(): void {
  try {
    window.localStorage.removeItem('aeo.key');
  } catch {
    /* ignore */
  }
}
