import path from 'node:path';
import { ValidationError } from './errors.ts';
import type {
  Budget,
  CommandSpec,
  PipelineDefinition,
  TaskDefinition,
} from '../shared/types.ts';

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_BACKOFF_MS = 3_600_000;
const MAX_TIMEOUT_MS = 86_400_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(where: string, message: string, details?: Record<string, unknown>): never {
  throw new ValidationError(`${where}: ${message}`, { path: where, ...details });
}

function cloneJsonObject(value: unknown, where: string): Record<string, unknown> {
  if (!isPlainObject(value)) fail(where, 'must be an object');
  try {
    const json = JSON.stringify(value);
    if (json === undefined) fail(where, 'must be JSON-serializable');
    const parsed: unknown = JSON.parse(json);
    if (!isPlainObject(parsed)) fail(where, 'must be a JSON object');
    return parsed;
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    fail(where, 'must be JSON-serializable');
  }
}

function validateRelativeCwd(value: unknown, where: string): string {
  if (typeof value !== 'string') fail(where, 'must be a string');
  if (value.length === 0 || value.trim().length === 0) fail(where, 'must not be empty');
  if (value.includes('\0')) fail(where, 'must not contain null bytes');
  if (
    path.isAbsolute(value) ||
    path.win32.isAbsolute(value) ||
    path.posix.isAbsolute(value) ||
    /^[A-Za-z]:/.test(value)
  ) {
    fail(where, 'must be a relative path inside the workspace root', { value });
  }
  let depth = 0;
  for (const part of value.replace(/\\/g, '/').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      depth -= 1;
      if (depth < 0) {
        fail(where, 'escapes the workspace root', { value });
      }
    } else {
      depth += 1;
    }
  }
  return value;
}

function validateStringArray(value: unknown, where: string): string[] {
  if (!Array.isArray(value)) fail(where, 'must be an array of strings');
  const out: string[] = [];
  value.forEach((item, index) => {
    if (typeof item !== 'string') fail(`${where}[${index}]`, 'must be a string');
    if (item.includes('\0')) fail(`${where}[${index}]`, 'must not contain null bytes');
    out.push(item);
  });
  return out;
}

function validateEnv(value: unknown, where: string): Record<string, string> {
  if (!isPlainObject(value)) fail(where, 'must be an object with string values');
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(value)) {
    if (key.length === 0 || key.includes('=') || key.includes('\0')) {
      fail(where, `invalid environment variable name "${key}"`);
    }
    if (typeof val !== 'string') {
      fail(`${where}.${key}`, 'must be a string');
    }
    if (val.includes('\0')) fail(`${where}.${key}`, 'must not contain null bytes');
    out[key] = val;
  }
  return out;
}

function validateBudget(value: unknown): Budget {
  if (!isPlainObject(value)) fail('pipeline.budget', 'must be an object');
  const allowed = new Set(['maxDurationMs', 'maxTaskAttempts', 'maxCostUsd']);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`pipeline.budget.${key}`, 'is an unknown budget field');
  }
  const budget: Budget = {};
  if (value.maxDurationMs !== undefined) {
    const n = value.maxDurationMs;
    if (typeof n !== 'number' || !Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
      fail('pipeline.budget.maxDurationMs', 'must be a positive integer (milliseconds)');
    }
    budget.maxDurationMs = n;
  }
  if (value.maxTaskAttempts !== undefined) {
    const n = value.maxTaskAttempts;
    if (typeof n !== 'number' || !Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
      fail('pipeline.budget.maxTaskAttempts', 'must be a positive integer');
    }
    budget.maxTaskAttempts = n;
  }
  if (value.maxCostUsd !== undefined) {
    const n = value.maxCostUsd;
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) {
      fail('pipeline.budget.maxCostUsd', 'must be a positive finite number');
    }
    budget.maxCostUsd = n;
  }
  return budget;
}

function validatePositiveInteger(
  value: unknown,
  where: string,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    fail(where, 'must be an integer');
  }
  if (value < min || value > max) {
    fail(where, `must be between ${min} and ${max}`, { value });
  }
  return value;
}

function validateTaskCommand(value: unknown, where: string): CommandSpec {
  if (!isPlainObject(value)) fail(where, 'must be an object');
  const command = value.command;
  if (typeof command !== 'string') fail(`${where}.command`, 'must be a non-empty string');
  if (command.trim().length === 0) fail(`${where}.command`, 'must not be empty');
  if (command.includes('\0')) fail(`${where}.command`, 'must not contain null bytes');

  const out: CommandSpec = { command };
  if (value.args !== undefined) {
    out.args = validateStringArray(value.args, `${where}.args`);
  } else {
    out.args = [];
  }
  if (value.cwd !== undefined) {
    out.cwd = validateRelativeCwd(value.cwd, `${where}.cwd`);
  } else {
    out.cwd = '.';
  }
  if (value.env !== undefined) {
    out.env = validateEnv(value.env, `${where}.env`);
  } else {
    out.env = {};
  }
  return out;
}

function validateTask(raw: unknown, index: number): TaskDefinition {
  const where = `pipeline.tasks[${index}]`;
  if (!isPlainObject(raw)) fail(where, 'must be an object');

  const key = raw.key;
  if (typeof key !== 'string' || !KEY_RE.test(key)) {
    fail(
      `${where}.key`,
      'must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$',
      typeof key === 'string' ? { key } : undefined,
    );
  }

  let name = key;
  if (raw.name !== undefined && raw.name !== null) {
    if (typeof raw.name !== 'string' || raw.name.trim().length === 0) {
      fail(`${where}.name`, 'must be a non-empty string');
    }
    name = raw.name;
  }

  let description: string | undefined;
  if (raw.description !== undefined && raw.description !== null) {
    if (typeof raw.description !== 'string') fail(`${where}.description`, 'must be a string');
    if (raw.description.includes('\0')) fail(`${where}.description`, 'must not contain null bytes');
    description = raw.description;
  }

  const command = validateTaskCommand(raw.command, `${where}.command`);

  let dependsOn: string[] = [];
  if (raw.dependsOn !== undefined) {
    const deps = validateStringArray(raw.dependsOn, `${where}.dependsOn`);
    const seen = new Set<string>();
    dependsOn = [];
    for (const dep of deps) {
      if (dep.length === 0) fail(`${where}.dependsOn`, 'dependency keys must not be empty');
      if (!seen.has(dep)) {
        seen.add(dep);
        dependsOn.push(dep);
      }
    }
  }

  const maxAttempts = validatePositiveInteger(raw.maxAttempts, `${where}.maxAttempts`, 1, 10, 1);
  const backoffMs = validatePositiveInteger(
    raw.backoffMs,
    `${where}.backoffMs`,
    0,
    MAX_BACKOFF_MS,
    250,
  );
  const timeoutMs = validatePositiveInteger(
    raw.timeoutMs,
    `${where}.timeoutMs`,
    1,
    MAX_TIMEOUT_MS,
    60_000,
  );

  let approvalRequired = false;
  if (raw.approvalRequired !== undefined) {
    if (typeof raw.approvalRequired !== 'boolean') {
      fail(`${where}.approvalRequired`, 'must be a boolean');
    }
    approvalRequired = raw.approvalRequired;
  }

  let idempotencyKey: string | undefined;
  if (raw.idempotencyKey !== undefined && raw.idempotencyKey !== null) {
    if (typeof raw.idempotencyKey !== 'string' || raw.idempotencyKey.trim().length === 0) {
      fail(`${where}.idempotencyKey`, 'must be a non-empty string');
    }
    idempotencyKey = raw.idempotencyKey;
  }

  const metadata =
    raw.metadata === undefined ? {} : cloneJsonObject(raw.metadata, `${where}.metadata`);

  const task: TaskDefinition = {
    key,
    name,
    command,
    dependsOn,
    maxAttempts,
    backoffMs,
    timeoutMs,
    approvalRequired,
    metadata,
  };
  if (description !== undefined) task.description = description;
  if (idempotencyKey !== undefined) task.idempotencyKey = idempotencyKey;
  return task;
}

/**
 * Validate an untrusted pipeline definition and normalize all defaults.
 * Throws ValidationError with a useful `details.path` on any issue.
 */
export function validatePipeline(input: unknown): PipelineDefinition {
  if (!isPlainObject(input)) fail('pipeline', 'must be a JSON object');

  const name = input.name;
  if (typeof name !== 'string' || name.trim().length === 0) {
    fail('pipeline.name', 'must be a non-empty string');
  }
  if (name.includes('\0')) fail('pipeline.name', 'must not contain null bytes');

  let version: string | undefined;
  if (input.version !== undefined && input.version !== null) {
    if (typeof input.version !== 'string') fail('pipeline.version', 'must be a string');
    version = input.version;
  }

  let description: string | undefined;
  if (input.description !== undefined && input.description !== null) {
    if (typeof input.description !== 'string') {
      fail('pipeline.description', 'must be a string');
    }
    description = input.description;
  }

  const concurrency = validatePositiveInteger(input.concurrency, 'pipeline.concurrency', 1, 32, 2);
  const budget = input.budget === undefined ? undefined : validateBudget(input.budget);

  if (!Array.isArray(input.tasks)) fail('pipeline.tasks', 'must be an array');
  if (input.tasks.length === 0) fail('pipeline.tasks', 'must contain at least one task');

  const tasks: TaskDefinition[] = [];
  const keys = new Set<string>();
  input.tasks.forEach((raw, index) => {
    const task = validateTask(raw, index);
    if (keys.has(task.key)) {
      fail(`pipeline.tasks[${index}].key`, `duplicate task key "${task.key}"`, { key: task.key });
    }
    keys.add(task.key);
    tasks.push(task);
  });

  for (let i = 0; i < tasks.length; i += 1) {
    const task = tasks[i];
    if (!task) continue;
    for (const dep of task.dependsOn ?? []) {
      if (dep === task.key) {
        fail(`pipeline.tasks[${i}].dependsOn`, `task "${task.key}" cannot depend on itself`, {
          key: task.key,
        });
      }
      if (!keys.has(dep)) {
        fail(
          `pipeline.tasks[${i}].dependsOn`,
          `task "${task.key}" depends on unknown task "${dep}"`,
          { key: task.key, dependency: dep },
        );
      }
    }
  }

  // Cycle detection via stable topological sort.
  const order = topologicalOrder(tasks);
  if (order.length !== tasks.length) {
    const ordered = new Set(order);
    const remaining = tasks.map((t) => t.key).filter((k) => !ordered.has(k));
    fail('pipeline.tasks', 'dependency cycle detected', { tasks: remaining });
  }

  const metadata =
    input.metadata === undefined ? {} : cloneJsonObject(input.metadata, 'pipeline.metadata');

  const pipeline: PipelineDefinition = {
    name,
    concurrency,
    tasks,
    metadata,
  };
  if (version !== undefined) pipeline.version = version;
  if (description !== undefined) pipeline.description = description;
  if (budget !== undefined) pipeline.budget = budget;
  return pipeline;
}

/**
 * Stable topological order (input order as tie-breaker among ready tasks).
 * Throws ValidationError when a dependency is unknown or a cycle exists.
 */
export function topologicalOrder(tasks: TaskDefinition[]): string[] {
  const list = Array.isArray(tasks) ? tasks : [];
  const indexByKey = new Map<string, number>();
  const keyByKey = new Map<string, string>();

  list.forEach((task, index) => {
    if (typeof task?.key === 'string') {
      indexByKey.set(task.key, index);
      keyByKey.set(task.key, task.key);
    }
  });

  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const key of keyByKey.keys()) {
    indegree.set(key, 0);
    dependents.set(key, []);
  }

  for (const task of list) {
    if (typeof task?.key !== 'string' || !keyByKey.has(task.key)) continue;
    const deps = Array.isArray(task.dependsOn) ? task.dependsOn : [];
    const seen = new Set<string>();
    for (const dep of deps) {
      if (seen.has(dep)) continue;
      seen.add(dep);
      if (!keyByKey.has(dep)) {
        throw new ValidationError(
          `Task "${task.key}" depends on unknown task "${dep}"`,
          { path: 'tasks', key: task.key, dependency: dep },
        );
      }
      if (dep === task.key) {
        throw new ValidationError(`Task "${task.key}" cannot depend on itself`, {
          path: 'tasks',
          key: task.key,
        });
      }
      indegree.set(task.key, (indegree.get(task.key) ?? 0) + 1);
      dependents.get(dep)?.push(task.key);
    }
  }

  const ready: string[] = [];
  for (const [key, deg] of indegree) {
    if (deg === 0) ready.push(key);
  }
  const indexOf = (key: string): number => indexByKey.get(key) ?? Number.MAX_SAFE_INTEGER;
  ready.sort((a, b) => indexOf(a) - indexOf(b));

  const result: string[] = [];
  while (ready.length > 0) {
    const key = ready.shift();
    if (key === undefined) break;
    result.push(key);
    for (const next of dependents.get(key) ?? []) {
      const deg = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, deg);
      if (deg === 0) {
        // Insert keeping input-index order for deterministic tie-breaking.
        let pos = ready.length;
        for (let i = 0; i < ready.length; i += 1) {
          const candidate = ready[i];
          if (candidate !== undefined && indexOf(next) < indexOf(candidate)) {
            pos = i;
            break;
          }
        }
        ready.splice(pos, 0, next);
      }
    }
  }

  if (result.length !== keyByKey.size) {
    const done = new Set(result);
    const remaining = [...keyByKey.keys()].filter((key) => !done.has(key));
    throw new ValidationError('Pipeline contains a dependency cycle', {
      path: 'tasks',
      tasks: remaining,
    });
  }

  return result;
}
