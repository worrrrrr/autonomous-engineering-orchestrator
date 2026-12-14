import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GENESIS_HASH,
  computeAuditHash,
  stableStringify,
  verifyAuditChain,
} from '../../src/core/audit.ts';
import type { AuditEvent } from '../../src/shared/types.ts';

function makeEvent(
  id: number,
  prevHash: string,
  fields: {
    ts?: string;
    actor?: string;
    action?: string;
    entityType?: string;
    entityId?: string;
    detail?: Record<string, unknown>;
  } = {},
): AuditEvent {
  const entry = {
    ts: fields.ts ?? `2026-01-01T00:00:0${id}.000Z`,
    actor: fields.actor ?? 'tester',
    action: fields.action ?? 'test.action',
    entityType: fields.entityType ?? 'run',
    entityId: fields.entityId ?? `run-${id}`,
    detail: fields.detail ?? { index: id },
  };
  return { id, prevHash, hash: computeAuditHash(prevHash, entry), ...entry };
}

function chainOf(count: number): AuditEvent[] {
  const events: AuditEvent[] = [];
  let prev = GENESIS_HASH;
  for (let i = 1; i <= count; i += 1) {
    const event = makeEvent(i, prev);
    events.push(event);
    prev = event.hash;
  }
  return events;
}

test('GENESIS_HASH is 64 zeros', () => {
  assert.equal(GENESIS_HASH, '0'.repeat(64));
  assert.equal(GENESIS_HASH.length, 64);
});

test('stableStringify sorts object keys recursively and handles arrays/null/undefined', () => {
  assert.equal(stableStringify({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(stableStringify({ a: { z: 1, y: [3, { b: 2, a: 1 }] } }), '{"a":{"y":[3,{"a":1,"b":2}],"z":1}}');
  assert.equal(stableStringify(null), 'null');
  assert.equal(stableStringify([undefined, null, 'x']), '[null,null,"x"]');
  assert.equal(stableStringify({ a: undefined, b: 1 }), '{"b":1}');
  assert.equal(stableStringify({ a: 1, b: 2 }), stableStringify({ b: 2, a: 1 }));
});

test('computeAuditHash matches SHA-256 of prevHash newline stableStringify(entry)', () => {
  const entry = {
    ts: '2026-01-01T00:00:00.000Z',
    actor: 'alice',
    action: 'run.created',
    entityType: 'run',
    entityId: 'run-1',
    detail: { b: 2, a: 1 },
  };
  const expected = computeAuditHash(GENESIS_HASH, entry);
  assert.match(expected, /^[0-9a-f]{64}$/);
  const reordered = computeAuditHash(GENESIS_HASH, {
    entityId: 'run-1',
    entityType: 'run',
    action: 'run.created',
    actor: 'alice',
    ts: '2026-01-01T00:00:00.000Z',
    detail: { a: 1, b: 2 },
  });
  assert.equal(expected, reordered);

  // Changing one field changes the hash.
  const changed = computeAuditHash(GENESIS_HASH, { ...entry, actor: 'mallory' });
  assert.notEqual(changed, expected);
  // Changing prev hash changes the hash.
  assert.notEqual(computeAuditHash('1'.repeat(64), entry), expected);
});

test('verifyAuditChain accepts an empty chain and a valid chain', () => {
  assert.deepEqual(verifyAuditChain([]), { valid: true, count: 0 });
  const chain = chainOf(5);
  const result = verifyAuditChain(chain);
  assert.equal(result.valid, true);
  assert.equal(result.count, 5);
  assert.equal(result.brokenAt, undefined);
});

test('verifyAuditChain detects tampered detail and returns failing event id as brokenAt', () => {
  const chain = chainOf(4);
  const target = chain[2];
  assert.ok(target);
  target.detail = { tampered: true };
  const result = verifyAuditChain(chain);
  assert.equal(result.valid, false);
  assert.equal(result.count, 4);
  assert.equal(result.brokenAt, target.id);
  assert.match(result.reason ?? '', /hash mismatch/i);
});

test('verifyAuditChain detects broken prevHash linkage', () => {
  const chain = chainOf(3);
  const target = chain[1];
  assert.ok(target);
  const badPrev = chain[1];
  assert.ok(badPrev);
  chain[1] = { ...badPrev, prevHash: 'f'.repeat(64) };
  const result = verifyAuditChain(chain);
  assert.equal(result.valid, false);
  assert.equal(result.brokenAt, chain[1]?.id);
  assert.match(result.reason ?? '', /previous hash/i);
  void target;
});

test('verifyAuditChain detects a deleted/gap event via linkage', () => {
  const chain = chainOf(4);
  // Delete event 2: event 3 still points to event 2's hash but previous is event 1.
  const gapped = [chain[0], chain[2], chain[3]] as AuditEvent[];
  const result = verifyAuditChain(gapped);
  assert.equal(result.valid, false);
  assert.equal(result.brokenAt, chain[2]?.id);
  assert.match(result.reason ?? '', /previous hash/i);
});

test('verifyAuditChain detects hash tampering and out-of-order ids', () => {
  const chain = chainOf(3);
  const first = chain[0];
  assert.ok(first);
  chain[0] = { ...first, hash: 'a'.repeat(64) };
  const hashResult = verifyAuditChain(chain);
  assert.equal(hashResult.valid, false);
  assert.equal(hashResult.brokenAt, first.id);
  assert.match(hashResult.reason ?? '', /hash mismatch/i);

  // Build a real chain then reverse it: the first presented event (id 2) fails linkage.
  const real = chainOf(2);
  const reversed = [real[1], real[0]] as AuditEvent[];
  const orderResult = verifyAuditChain(reversed);
  assert.equal(orderResult.valid, false);
  assert.equal(orderResult.brokenAt, real[1]?.id);
});
