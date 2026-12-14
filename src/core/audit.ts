import { createHash } from 'node:crypto';
import type { AuditEvent, AuditVerification } from '../shared/types.ts';

export const GENESIS_HASH = '0'.repeat(64);

export interface AuditHashEntry {
  ts: string;
  actor: string;
  action: string;
  entityType: string;
  entityId: string;
  detail: Record<string, unknown>;
}

/** Deterministic JSON serialization with recursively sorted object keys. */
export function stableStringify(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean') {
    return JSON.stringify(value);
  }
  if (t === 'bigint') {
    return JSON.stringify((value as bigint).toString());
  }
  if (t === 'undefined' || t === 'function' || t === 'symbol') {
    return 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined && typeof obj[key] !== 'function' && typeof obj[key] !== 'symbol')
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`).join(',')}}`;
}

/**
 * SHA-256 hex of `prevHash + "\n" + stableStringify(entry)` where entry contains
 * exactly ts, actor, action, entityType, entityId and detail.
 */
export function computeAuditHash(prevHash: string, entry: AuditHashEntry): string {
  const payload = stableStringify({
    ts: entry.ts,
    actor: entry.actor,
    action: entry.action,
    entityType: entry.entityType,
    entityId: entry.entityId,
    detail: entry.detail ?? {},
  });
  return createHash('sha256').update(`${prevHash}\n${payload}`, 'utf8').digest('hex');
}

/**
 * Verify an audit chain given in ascending order.
 * `brokenAt` is the failing event's `id` field (per docs/contracts.md).
 */
export function verifyAuditChain(events: AuditEvent[]): AuditVerification {
  let prevHash = GENESIS_HASH;
  let previousId: number | null = null;

  for (const event of events) {
    if (previousId !== null && event.id <= previousId) {
      return {
        valid: false,
        count: events.length,
        brokenAt: event.id,
        reason: `Audit event id ${event.id} is not strictly increasing`,
      };
    }

    if (event.prevHash !== prevHash) {
      return {
        valid: false,
        count: events.length,
        brokenAt: event.id,
        reason: `Previous hash mismatch at audit event ${event.id}`,
      };
    }

    const expected = computeAuditHash(event.prevHash, {
      ts: event.ts,
      actor: event.actor,
      action: event.action,
      entityType: event.entityType,
      entityId: event.entityId,
      detail: event.detail,
    });

    if (event.hash !== expected) {
      return {
        valid: false,
        count: events.length,
        brokenAt: event.id,
        reason: `Hash mismatch at audit event ${event.id}`,
      };
    }

    prevHash = event.hash;
    previousId = event.id;
  }

  return { valid: true, count: events.length };
}
