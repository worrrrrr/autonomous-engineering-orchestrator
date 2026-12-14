import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  createApiKey,
  ensureAdminKey,
  listApiKeys,
  revokeApiKey,
  verifyApiKey,
} from '../../src/server/auth.ts';

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'aeo-auth-'));
}

test('ensureAdminKey writes admin.key and only hashes in api-keys.json', async () => {
  const dir = await tempDir();
  try {
    const first = ensureAdminKey(dir);
    assert.equal(first.created, true);
    assert.match(first.key, /^aeo_admin_[0-9a-f]{48}$/);
    assert.equal(first.path, path.join(dir, 'admin.key'));
    assert.equal(await readFile(first.path, 'utf8').then((s) => s.trim()), first.key);

    const raw = await readFile(path.join(dir, 'api-keys.json'), 'utf8');
    assert.ok(!raw.includes(first.key), 'api-keys.json must not contain plaintext key');
    const parsed = JSON.parse(raw) as { keys: Array<Record<string, unknown>> };
    assert.equal(parsed.keys.length, 1);
    const record = parsed.keys[0]!;
    assert.equal(record.role, 'admin');
    assert.match(String(record.keyHash), /^[0-9a-f]{64}$/);
    assert.equal('key' in record, false);

    const second = ensureAdminKey(dir);
    assert.equal(second.created, false);
    assert.equal(second.key, first.key);
    assert.equal(second.id, first.id);

    const verified = verifyApiKey(dir, first.key, {});
    assert.deepEqual(verified, { id: first.id, name: 'Local admin', role: 'admin' });
    assert.equal(verifyApiKey(dir, 'nope', {}), null);
    assert.equal(verifyApiKey(dir, '', {}), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('createApiKey, listApiKeys, verifyApiKey and revokeApiKey', async () => {
  const dir = await tempDir();
  try {
    const viewer = createApiKey(dir, { name: 'viewer-key', role: 'viewer' });
    const operator = createApiKey(dir, { name: 'operator-key', role: 'operator' });
    assert.match(viewer.key, /^aeo_viewer_[0-9a-f]{48}$/);
    assert.match(operator.key, /^aeo_operator_[0-9a-f]{48}$/);

    const listed = listApiKeys(dir);
    assert.equal(listed.length, 2);
    assert.ok(listed.every((k) => !('key' in k) && !('keyHash' in k)));

    const storedRaw = await readFile(path.join(dir, 'api-keys.json'), 'utf8');
    assert.ok(!storedRaw.includes(viewer.key));
    assert.ok(!storedRaw.includes(operator.key));

    assert.deepEqual(verifyApiKey(dir, viewer.key, {}), {
      id: viewer.id,
      name: 'viewer-key',
      role: 'viewer',
    });
    assert.deepEqual(verifyApiKey(dir, operator.key, {}), {
      id: operator.id,
      name: 'operator-key',
      role: 'operator',
    });
    assert.equal(verifyApiKey(dir, 'aeo_viewer_deadbeef', {}), null);

    assert.throws(() => createApiKey(dir, { name: '', role: 'viewer' }));
    assert.throws(() => createApiKey(dir, { name: 'bad', role: 'root' as unknown as 'viewer' }));

    assert.equal(revokeApiKey(dir, viewer.id), true);
    assert.equal(verifyApiKey(dir, viewer.key, {}), null);
    assert.equal(verifyApiKey(dir, operator.key, {})?.role, 'operator');
    assert.equal(revokeApiKey(dir, viewer.id), false);

    // Prefix revoke works when unique.
    const prefix = operator.id.slice(0, 10);
    assert.equal(revokeApiKey(dir, prefix), true);
    assert.equal(verifyApiKey(dir, operator.key, {}), null);
    assert.equal(listApiKeys(dir).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('AEO_API_KEYS env overrides file-backed keys', async () => {
  const dir = await tempDir();
  try {
    const admin = ensureAdminKey(dir);
    const envKey = 'aeo_operator_env_test_key';
    const env = {
      AEO_API_KEYS: JSON.stringify([
        { id: 'env-op', name: 'Env Operator', role: 'operator', key: envKey },
      ]),
    };
    assert.deepEqual(verifyApiKey(dir, envKey, env), {
      id: 'env-op',
      name: 'Env Operator',
      role: 'operator',
    });
    // File-backed admin key is not accepted while env override is present.
    assert.equal(verifyApiKey(dir, admin.key, env), null);
    // Malformed env fails closed.
    assert.equal(verifyApiKey(dir, envKey, { AEO_API_KEYS: 'not-json' }), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
