import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ALLOWED_BINARIES as EXECUTOR_DEFAULTS } from '../../src/core/executor.ts';
import { loadConfig } from '../../src/server/config.ts';

test('loadConfig uses the platform-aware executor default allowlist', () => {
  const config = loadConfig({ env: {} });
  assert.deepEqual(config.allowedBinaries, [...EXECUTOR_DEFAULTS]);
  assert.ok(config.allowedBinaries.includes('node'));
  if (process.platform === 'win32') {
    assert.equal(config.allowedBinaries.includes('npm'), false);
    assert.equal(config.allowedBinaries.includes('npx'), false);
    assert.equal(config.allowedBinaries.includes('npm.cmd'), false);
  } else {
    assert.ok(config.allowedBinaries.includes('npm'));
    assert.ok(config.allowedBinaries.includes('npx'));
  }
});

test('AEO_ALLOWED_BINARIES overrides the default allowlist', () => {
  const config = loadConfig({ env: { AEO_ALLOWED_BINARIES: 'node, git , python' } });
  assert.deepEqual(config.allowedBinaries, ['node', 'git', 'python']);
});
