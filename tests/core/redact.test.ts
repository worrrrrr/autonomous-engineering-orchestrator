import test from 'node:test';
import assert from 'node:assert/strict';
import { redactObject, redactString } from '../../src/core/redact.ts';

test('redactString masks bearer tokens', () => {
  const out = redactString('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def');
  assert.ok(out.includes('[REDACTED]'));
  assert.ok(!out.includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.equal(out, 'Authorization: Bearer [REDACTED]');

  const lower = redactString('bearer super-secret-token');
  assert.ok(!lower.includes('super-secret-token'));
  assert.ok(lower.includes('[REDACTED]'));
});

test('redactString masks provider tokens', () => {
  const sk = redactString('key sk-1234567890abcdefXYZ done');
  assert.equal(sk, 'key [REDACTED] done');

  const skProj = redactString('sk-proj-abcDEF123456789');
  assert.ok(!skProj.includes('abcDEF123456789'));

  for (const token of [
    'ghp_1234567890abcdefABCDEF',
    'gho_abcdef1234567890',
    'github_pat_11ABCDEFG_1234567890abcdef',
    'AIzaSyA1234567890abcdefghijk',
    'xoxb-1234567890-abcdefghij',
    'xoxp-9876543210-zyxwvuts',
    'AKIAIOSFODNN7EXAMPLE',
  ]) {
    const out = redactString(`token=${token}`);
    assert.ok(out.includes('[REDACTED]'), `expected redaction for ${token}, got ${out}`);
    assert.ok(!out.includes(token), `token leaked: ${out}`);
  }
});

test('redactString masks URL query params', () => {
  const url = 'https://example.com/cb?token=abc123&key=secretkey&secret=s3cr3t&password=pw&api_key=myapi&ok=1';
  const out = redactString(url);
  assert.ok(!out.includes('abc123'));
  assert.ok(!out.includes('secretkey'));
  assert.ok(!out.includes('s3cr3t'));
  assert.ok(!out.includes('pw&'));
  assert.ok(!out.includes('myapi'));
  assert.ok(out.includes('ok=1'));
  assert.equal(
    out,
    'https://example.com/cb?token=[REDACTED]&key=[REDACTED]&secret=[REDACTED]&password=[REDACTED]&api_key=[REDACTED]&ok=1',
  );
});

test('redactString masks JSON secret fields and key/value pairs', () => {
  const json = JSON.stringify({
    user: 'alice',
    password: 'hunter2',
    token: 'tok-123',
    nested: { apiKey: 'k-1', client_secret: 'cs-1' },
  });
  const out = redactString(json);
  assert.ok(!out.includes('hunter2'));
  assert.ok(!out.includes('tok-123'));
  assert.ok(!out.includes('cs-1'));
  assert.ok(out.includes('"user":"alice"'));
  assert.ok(out.includes('"password":"[REDACTED]"'));

  const kv = redactString('password=abc123 token: xyz789 api_key="quoted"');
  assert.ok(!kv.includes('abc123'));
  assert.ok(!kv.includes('xyz789'));
  assert.ok(!kv.includes('quoted'));
  assert.ok(kv.includes('password=[REDACTED]'));
});

test('redactString is idempotent and leaves benign text alone', () => {
  const input =
    'Authorization: Bearer abc.def password="secret" https://x.test/?token=abc sk-abcdefgh12345';
  const once = redactString(input);
  const twice = redactString(once);
  assert.equal(twice, once);
  assert.ok(!once.includes('secret'));
  assert.ok(!once.includes('abc.def'));
  assert.ok(!once.includes('abcdefgh12345'));

  const benign = 'task-key is fine; the tokenizer counted 3 tokens; monkey-business';
  assert.equal(redactString(benign), benign);
});

test('redactObject deep-redacts strings in objects and arrays', () => {
  const input = {
    name: 'ok',
    headers: { authorization: 'Bearer abc123', other: 'plain' },
    urls: ['https://x.test/?api_key=secret', 'safe'],
    nested: { password: 'p@ss', count: 3, flag: true, none: null },
  };
  const out = redactObject(input);
  assert.equal(out.name, 'ok');
  assert.equal(out.headers.authorization, '[REDACTED]');
  assert.equal(out.headers.other, 'plain');
  assert.ok(!out.urls[0]?.includes('secret'));
  assert.equal(out.urls[1], 'safe');
  assert.equal(out.nested.password, '[REDACTED]');
  assert.equal(out.nested.count, 3);
  assert.equal(out.nested.flag, true);
  assert.equal(out.nested.none, null);
  // Input not mutated.
  assert.equal(input.headers.authorization, 'Bearer abc123');
  // Idempotent.
  assert.deepEqual(redactObject(out), out);
});

test('redactObject handles arrays, primitives and circular references', () => {
  assert.equal(redactObject('sk-abcdefgh12345'), '[REDACTED]');
  assert.equal(redactObject(42), 42);
  assert.equal(redactObject(null), null);
  assert.deepEqual(redactObject(['Bearer xyz', { token: 'ghp_1234567890' }]), [
    'Bearer [REDACTED]',
    { token: '[REDACTED]' },
  ]);

  const circular: Record<string, unknown> = { name: 'loop' };
  circular.self = circular;
  const redacted = redactObject(circular) as Record<string, unknown>;
  assert.equal(redacted.self, redacted);
  assert.equal(redacted.name, 'loop');
});
