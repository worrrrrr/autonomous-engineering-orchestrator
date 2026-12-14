/**
 * Secret redaction helpers used before writing logs, events and audit records.
 */

const REDACTED = '[REDACTED]';

// JSON `"password": "..."` style secret fields. Runs before generic key/value rules.
const JSON_SECRET_RE =
  /("(?:password|passwd|pwd|secret|token|access_token|refresh_token|id_token|api_?key|client_secret|private_key|authorization)"\s*:\s*")((?:\\.|[^"\\])*)(")/gi;

// URL query parameters: `?token=...&key=...`.
const QUERY_SECRET_RE =
  /([?&](?:token|access_token|refresh_token|key|api_key|apikey|secret|password)=)([^&#\s]*)/gi;

const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;

const SENSITIVE_KEY_RE =
  /^(?:password|passwd|pwd|secret|token|access_token|refresh_token|id_token|api_?key|apikey|client_secret|private_key|authorization)$/i;

const TOKEN_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{4,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{8,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{6,}/g,
  /\bAIza[0-9A-Za-z_-]{8,}/g,
  /\bxox[a-z]?-[A-Za-z0-9-]{4,}/g,
  /\bAKIA[0-9A-Z]{8,}/g,
];

// Non-JSON `password=...` / `token: ...` pairs.
const KV_SECRET_RE =
  /\b(password|passwd|token|secret|api_key|apikey|access_token)\b(\s*[:=]\s*)(?!"?\[REDACTED\]"?)(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([^\s,;&"']+))/gi;

/** Redact secrets from a single string. Idempotent. */
export function redactString(input: string): string {
  if (typeof input !== 'string' || input.length === 0) return input;
  let out = input;

  out = out.replace(JSON_SECRET_RE, (_match, prefix: string, _value: string, suffix: string) => {
    return `${prefix}${REDACTED}${suffix}`;
  });

  out = out.replace(QUERY_SECRET_RE, (_match, prefix: string, _value: string) => {
    return `${prefix}${REDACTED}`;
  });

  out = out.replace(BEARER_RE, 'Bearer [REDACTED]');

  for (const pattern of TOKEN_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, REDACTED);
  }

  out = out.replace(
    KV_SECRET_RE,
    (_match, key: string, sep: string, _dquote: string, _squote: string, _bare: string) => {
      return `${key}${sep}${REDACTED}`;
    },
  );

  return out;
}

function redactValue(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value !== 'object') return value;

  const cached = seen.get(value);
  if (cached !== undefined) return cached;

  if (Array.isArray(value)) {
    const arr: unknown[] = [];
    seen.set(value, arr);
    for (const item of value) arr.push(redactValue(item, seen));
    return arr;
  }

  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof Error) {
    const err = new Error(redactString(value.message));
    err.name = value.name;
    return err;
  }

  const obj: Record<string, unknown> = {};
  seen.set(value, obj);
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (typeof val === 'string' && SENSITIVE_KEY_RE.test(key)) {
      obj[key] = REDACTED;
    } else {
      obj[key] = redactValue(val, seen);
    }
  }
  return obj;
}

/** Deep-redact every string value in an object/array graph. */
export function redactObject<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return (typeof value === 'string' ? redactString(value) : value) as T;
  }
  return redactValue(value, new WeakMap()) as T;
}
