import test from 'node:test';
import assert from 'node:assert/strict';
import { topologicalOrder, validatePipeline } from '../../src/core/pipeline.ts';
import { ValidationError } from '../../src/core/errors.ts';

function minimal(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'test-pipeline',
    tasks: [{ key: 'build', command: { command: 'node', args: ['-e', 'console.log(1)'] } }],
    ...overrides,
  };
}

function rejectsWithValidation(fn: () => unknown, pattern?: RegExp): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof ValidationError, `expected ValidationError, got ${String(err)}`);
    assert.equal(err.code, 'VALIDATION_ERROR');
    assert.equal(err.status, 400);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

test('validatePipeline normalizes all defaults', () => {
  const pipeline = validatePipeline(minimal());
  assert.equal(pipeline.name, 'test-pipeline');
  assert.equal(pipeline.concurrency, 2);
  assert.deepEqual(pipeline.metadata, {});
  assert.equal(pipeline.budget, undefined);
  assert.equal(pipeline.tasks.length, 1);
  const task = pipeline.tasks[0];
  assert.ok(task);
  assert.equal(task.key, 'build');
  assert.equal(task.name, 'build');
  assert.equal(task.description, undefined);
  assert.equal(task.maxAttempts, 1);
  assert.equal(task.backoffMs, 250);
  assert.equal(task.timeoutMs, 60000);
  assert.equal(task.approvalRequired, false);
  assert.deepEqual(task.dependsOn, []);
  assert.deepEqual(task.command.args, ['-e', 'console.log(1)']);
  assert.equal(task.command.cwd, '.');
  assert.deepEqual(task.command.env, {});
  assert.deepEqual(task.metadata, {});
  assert.equal(task.idempotencyKey, undefined);
});

test('validatePipeline preserves explicit values and budgets', () => {
  const pipeline = validatePipeline({
    name: 'full',
    version: '1.2.3',
    description: 'desc',
    concurrency: 4,
    budget: { maxDurationMs: 5000, maxTaskAttempts: 10, maxCostUsd: 1.25 },
    metadata: { env: 'test' },
    tasks: [
      {
        key: 'a',
        name: 'Task A',
        description: 'first',
        command: {
          command: 'node',
          args: ['-e', '0'],
          cwd: 'sub/dir',
          env: { FOO: 'bar' },
        },
        maxAttempts: 3,
        backoffMs: 10,
        timeoutMs: 500,
        approvalRequired: true,
        idempotencyKey: 'task-key-1',
        metadata: { x: 1 },
      },
    ],
  });
  assert.equal(pipeline.version, '1.2.3');
  assert.equal(pipeline.description, 'desc');
  assert.equal(pipeline.concurrency, 4);
  assert.deepEqual(pipeline.budget, { maxDurationMs: 5000, maxTaskAttempts: 10, maxCostUsd: 1.25 });
  assert.deepEqual(pipeline.metadata, { env: 'test' });
  const task = pipeline.tasks[0];
  assert.ok(task);
  assert.equal(task.name, 'Task A');
  assert.equal(task.description, 'first');
  assert.equal(task.command.cwd, 'sub/dir');
  assert.deepEqual(task.command.env, { FOO: 'bar' });
  assert.equal(task.maxAttempts, 3);
  assert.equal(task.backoffMs, 10);
  assert.equal(task.timeoutMs, 500);
  assert.equal(task.approvalRequired, true);
  assert.equal(task.idempotencyKey, 'task-key-1');
  assert.deepEqual(task.metadata, { x: 1 });
});

test('validatePipeline rejects malformed top-level input', () => {
  rejectsWithValidation(() => validatePipeline(null), /object/i);
  rejectsWithValidation(() => validatePipeline([]), /object/i);
  rejectsWithValidation(() => validatePipeline('x'), /object/i);
  rejectsWithValidation(() => validatePipeline(minimal({ name: '' })), /name/);
  rejectsWithValidation(() => validatePipeline(minimal({ name: '   ' })), /name/);
  rejectsWithValidation(() => validatePipeline(minimal({ name: 42 })), /name/);
  rejectsWithValidation(() => validatePipeline(minimal({ tasks: [] })), /at least one task/);
  rejectsWithValidation(() => validatePipeline(minimal({ tasks: 'nope' })), /tasks/);
  rejectsWithValidation(() => validatePipeline(minimal({ version: 3 })), /version/);
  rejectsWithValidation(() => validatePipeline(minimal({ description: 3 })), /description/);
  rejectsWithValidation(() => validatePipeline(minimal({ metadata: [] })), /metadata/);
});

test('validatePipeline rejects bad concurrency and budgets', () => {
  rejectsWithValidation(() => validatePipeline(minimal({ concurrency: 0 })), /concurrency/);
  rejectsWithValidation(() => validatePipeline(minimal({ concurrency: 33 })), /concurrency/);
  rejectsWithValidation(() => validatePipeline(minimal({ concurrency: 1.5 })), /concurrency/);
  rejectsWithValidation(() => validatePipeline(minimal({ concurrency: '2' })), /concurrency/);
  rejectsWithValidation(() => validatePipeline(minimal({ budget: 'x' })), /budget/);
  rejectsWithValidation(() => validatePipeline(minimal({ budget: [] })), /budget/);
  rejectsWithValidation(
    () => validatePipeline(minimal({ budget: { maxDurationMs: 0 } })),
    /maxDurationMs/,
  );
  rejectsWithValidation(
    () => validatePipeline(minimal({ budget: { maxDurationMs: -1 } })),
    /maxDurationMs/,
  );
  rejectsWithValidation(
    () => validatePipeline(minimal({ budget: { maxDurationMs: Number.NaN } })),
    /maxDurationMs/,
  );
  rejectsWithValidation(
    () => validatePipeline(minimal({ budget: { maxDurationMs: '100' } })),
    /maxDurationMs/,
  );
  rejectsWithValidation(
    () => validatePipeline(minimal({ budget: { maxTaskAttempts: 0 } })),
    /maxTaskAttempts/,
  );
  rejectsWithValidation(
    () => validatePipeline(minimal({ budget: { maxTaskAttempts: 1.2 } })),
    /maxTaskAttempts/,
  );
  rejectsWithValidation(
    () => validatePipeline(minimal({ budget: { maxCostUsd: -5 } })),
    /maxCostUsd/,
  );
  rejectsWithValidation(
    () => validatePipeline(minimal({ budget: { maxCostUsd: Number.POSITIVE_INFINITY } })),
    /maxCostUsd/,
  );
  rejectsWithValidation(
    () => validatePipeline(minimal({ budget: { unknownBudget: 1 } })),
    /unknown budget/i,
  );
});

test('validatePipeline rejects bad keys, duplicates and command specs', () => {
  rejectsWithValidation(() => validatePipeline(minimal({ tasks: [{ command: { command: 'node' } }] })), /key/);
  rejectsWithValidation(
    () => validatePipeline(minimal({ tasks: [{ key: '-bad', command: { command: 'node' } }] })),
    /key/,
  );
  rejectsWithValidation(
    () => validatePipeline(minimal({ tasks: [{ key: 'has space', command: { command: 'node' } }] })),
    /key/,
  );
  rejectsWithValidation(
    () =>
      validatePipeline(
        minimal({
          tasks: [
            { key: 'a', command: { command: 'node' } },
            { key: 'a', command: { command: 'node' } },
          ],
        }),
      ),
    /duplicate/i,
  );
  rejectsWithValidation(
    () => validatePipeline(minimal({ tasks: [{ key: 'a' }] })),
    /command/,
  );
  rejectsWithValidation(
    () => validatePipeline(minimal({ tasks: [{ key: 'a', command: 'node' }] })),
    /command/,
  );
  rejectsWithValidation(
    () => validatePipeline(minimal({ tasks: [{ key: 'a', command: { command: '' } }] })),
    /command/,
  );
  rejectsWithValidation(
    () => validatePipeline(minimal({ tasks: [{ key: 'a', command: { command: '   ' } }] })),
    /command/,
  );
  rejectsWithValidation(
    () => validatePipeline(minimal({ tasks: [{ key: 'a', command: { command: 'node', args: 'x' } }] })),
    /args/,
  );
  rejectsWithValidation(
    () => validatePipeline(minimal({ tasks: [{ key: 'a', command: { command: 'node', args: [1] } }] })),
    /args/,
  );
  rejectsWithValidation(
    () =>
      validatePipeline(
        minimal({ tasks: [{ key: 'a', command: { command: 'node', env: { FOO: 1 } } }] }),
      ),
    /env/,
  );
  rejectsWithValidation(
    () =>
      validatePipeline(
        minimal({ tasks: [{ key: 'a', command: { command: 'node', env: [] } }] }),
      ),
    /env/,
  );
  rejectsWithValidation(
    () => validatePipeline(minimal({ tasks: [{ key: 'a', command: { command: 'node' }, maxAttempts: 11 }] })),
    /maxAttempts/,
  );
  rejectsWithValidation(
    () => validatePipeline(minimal({ tasks: [{ key: 'a', command: { command: 'node' }, maxAttempts: 0 }] })),
    /maxAttempts/,
  );
  rejectsWithValidation(
    () => validatePipeline(minimal({ tasks: [{ key: 'a', command: { command: 'node' }, maxAttempts: 2.5 }] })),
    /maxAttempts/,
  );
  rejectsWithValidation(
    () => validatePipeline(minimal({ tasks: [{ key: 'a', command: { command: 'node' }, backoffMs: -1 }] })),
    /backoffMs/,
  );
  rejectsWithValidation(
    () => validatePipeline(minimal({ tasks: [{ key: 'a', command: { command: 'node' }, timeoutMs: 0 }] })),
    /timeoutMs/,
  );
  rejectsWithValidation(
    () => validatePipeline(minimal({ tasks: [{ key: 'a', command: { command: 'node' }, timeoutMs: '10' }] })),
    /timeoutMs/,
  );
  rejectsWithValidation(
    () =>
      validatePipeline(
        minimal({ tasks: [{ key: 'a', command: { command: 'node' }, approvalRequired: 'yes' }] }),
      ),
    /approvalRequired/,
  );
});

test('validatePipeline rejects absolute and escaping cwd values', () => {
  for (const cwd of ['/etc', 'C:\\Windows', '\\\\server\\share', '../outside', 'a/../../b', '..']) {
    rejectsWithValidation(
      () => validatePipeline(minimal({ tasks: [{ key: 'a', command: { command: 'node', cwd } }] })),
      /cwd/,
    );
  }
  rejectsWithValidation(
    () => validatePipeline(minimal({ tasks: [{ key: 'a', command: { command: 'node', cwd: '' } }] })),
    /cwd/,
  );
  // Nested relative cwd that stays inside is accepted.
  const ok = validatePipeline(
    minimal({ tasks: [{ key: 'a', command: { command: 'node', cwd: 'a/../b' } }] }),
  );
  assert.equal(ok.tasks[0]?.command.cwd, 'a/../b');
});

test('validatePipeline rejects unknown deps, self deps and cycles', () => {
  rejectsWithValidation(
    () =>
      validatePipeline(
        minimal({ tasks: [{ key: 'a', command: { command: 'node' }, dependsOn: ['missing'] }] }),
      ),
    /unknown/i,
  );
  rejectsWithValidation(
    () =>
      validatePipeline(
        minimal({ tasks: [{ key: 'a', command: { command: 'node' }, dependsOn: ['a'] }] }),
      ),
    /itself/i,
  );
  rejectsWithValidation(
    () =>
      validatePipeline(
        minimal({
          tasks: [
            { key: 'a', command: { command: 'node' }, dependsOn: ['b'] },
            { key: 'b', command: { command: 'node' }, dependsOn: ['a'] },
          ],
        }),
      ),
    /cycle/i,
  );
  rejectsWithValidation(
    () =>
      validatePipeline(
        minimal({
          tasks: [
            { key: 'a', command: { command: 'node' }, dependsOn: ['c'] },
            { key: 'b', command: { command: 'node' }, dependsOn: ['a'] },
            { key: 'c', command: { command: 'node' }, dependsOn: ['b'] },
          ],
        }),
      ),
    /cycle/i,
  );
});

test('duplicate dependsOn entries are normalized without rejecting valid DAG', () => {
  const pipeline = validatePipeline(
    minimal({
      tasks: [
        { key: 'a', command: { command: 'node' } },
        { key: 'b', command: { command: 'node' }, dependsOn: ['a', 'a'] },
      ],
    }),
  );
  assert.deepEqual(pipeline.tasks[1]?.dependsOn, ['a']);
});

test('validatePipeline output is detached from later input mutation', () => {
  const input = minimal({ metadata: { keep: true } });
  const pipeline = validatePipeline(input);
  const tasks = input.tasks as Array<Record<string, unknown>>;
  const firstTask = tasks[0] as Record<string, unknown>;
  const command = firstTask.command as Record<string, unknown>;
  (input.metadata as Record<string, unknown>).x = 1;
  (command.args as string[]).push('mutated');
  assert.deepEqual(pipeline.metadata, { keep: true });
  assert.deepEqual(pipeline.tasks[0]?.command.args, ['-e', 'console.log(1)']);
});

test('topologicalOrder returns stable topological order with input-order tie-breaker', () => {
  const diamond = [
    { key: 'a', command: { command: 'node' } },
    { key: 'b', command: { command: 'node' }, dependsOn: ['a'] },
    { key: 'c', command: { command: 'node' }, dependsOn: ['a'] },
    { key: 'd', command: { command: 'node' }, dependsOn: ['b', 'c'] },
  ];
  assert.deepEqual(topologicalOrder(diamond), ['a', 'b', 'c', 'd']);

  const reordered = [
    { key: 'd', command: { command: 'node' }, dependsOn: ['b', 'c'] },
    { key: 'c', command: { command: 'node' }, dependsOn: ['a'] },
    { key: 'b', command: { command: 'node' }, dependsOn: ['a'] },
    { key: 'a', command: { command: 'node' } },
  ];
  assert.deepEqual(topologicalOrder(reordered), ['a', 'c', 'b', 'd']);

  const independent = [
    { key: 'z', command: { command: 'node' } },
    { key: 'a', command: { command: 'node' } },
    { key: 'm', command: { command: 'node' } },
  ];
  assert.deepEqual(topologicalOrder(independent), ['z', 'a', 'm']);
});

test('topologicalOrder throws ValidationError on cycles and unknown deps', () => {
  rejectsWithValidation(
    () =>
      topologicalOrder([
        { key: 'a', command: { command: 'node' }, dependsOn: ['b'] },
        { key: 'b', command: { command: 'node' }, dependsOn: ['a'] },
      ]),
    /cycle/i,
  );
  rejectsWithValidation(
    () =>
      topologicalOrder([{ key: 'a', command: { command: 'node' }, dependsOn: ['ghost'] }]),
    /unknown/i,
  );
});
