import { ApiError } from './errors';
import type {
  Budget,
  CommandSpec,
  PipelineDefinition,
  TaskDefinition,
} from './types';

export interface ValidationIssue {
  path: string;
  message: string;
}

export type ValidationResult =
  | { ok: true; pipeline: PipelineDefinition }
  | { ok: false; errors: ValidationIssue[] };

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_BACKOFF_MS = 3_600_000;
const MAX_TIMEOUT_MS = 86_400_000;
const BUDGET_FIELDS = new Set(['maxDurationMs', 'maxTaskAttempts', 'maxCostUsd']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Mirrors src/core/pipeline.ts cwd validation: non-empty, relative, and inside the workspace root. */
function checkCwd(value: string): string | null {
  if (value.length === 0 || value.trim().length === 0) return 'must not be empty';
  if (value.includes('\0')) return 'must not contain null bytes';
  if (/^[A-Za-z]:/.test(value) || value.startsWith('/') || value.startsWith('\\')) {
    return 'must be a relative path inside the workspace root';
  }
  let depth = 0;
  for (const part of value.replace(/\\/g, '/').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      depth -= 1;
      if (depth < 0) return 'must not escape the workspace root';
    } else {
      depth += 1;
    }
  }
  return null;
}

function validateStringArray(
  value: unknown,
  path: string,
  push: (path: string, message: string) => void,
  label: string,
): string[] {
  if (!Array.isArray(value)) {
    push(path, `${label} must be an array of strings.`);
    return [];
  }
  const out: string[] = [];
  value.forEach((item, index) => {
    if (typeof item !== 'string') {
      push(`${path}[${index}]`, 'must be a string.');
      return;
    }
    if (item.includes('\0')) {
      push(`${path}[${index}]`, 'must not contain null bytes.');
      return;
    }
    out.push(item);
  });
  return out;
}

function validateEnv(
  value: unknown,
  path: string,
  push: (path: string, message: string) => void,
): Record<string, string> {
  if (!isPlainObject(value)) {
    push(path, 'env must be an object with string values.');
    return {};
  }
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(value)) {
    if (key.length === 0 || key.includes('=') || key.includes('\0')) {
      push(path, `Invalid environment variable name "${key}".`);
      continue;
    }
    if (typeof val !== 'string') {
      push(`${path}.${key}`, 'must be a string.');
      continue;
    }
    if (val.includes('\0')) {
      push(`${path}.${key}`, 'must not contain null bytes.');
      continue;
    }
    out[key] = val;
  }
  return out;
}

function normalizeJsonObject(
  value: unknown,
  path: string,
  label: string,
  push: (path: string, message: string) => void,
): Record<string, unknown> {
  if (!isPlainObject(value)) {
    push(path, `${label} must be an object.`);
    return {};
  }
  try {
    const json = JSON.stringify(value);
    if (json === undefined) {
      push(path, `${label} must be JSON-serializable.`);
      return {};
    }
    const parsed: unknown = JSON.parse(json);
    if (!isPlainObject(parsed)) {
      push(path, `${label} must be a JSON object.`);
      return {};
    }
    return parsed;
  } catch {
    push(path, `${label} must be JSON-serializable.`);
    return {};
  }
}

function readInteger(
  value: unknown,
  path: string,
  min: number,
  max: number,
  fallback: number,
  push: (path: string, message: string) => void,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    push(path, `must be an integer between ${min} and ${max}.`);
    return fallback;
  }
  if (value < min || value > max) {
    push(path, `must be between ${min} and ${max}.`);
    return fallback;
  }
  return value;
}

function validateBudgetValue(
  value: Record<string, unknown>,
  push: (path: string, message: string) => void,
): Budget {
  const budget: Budget = {};
  for (const key of Object.keys(value)) {
    if (!BUDGET_FIELDS.has(key)) push(`budget.${key}`, 'is an unknown budget field.');
  }
  if (value.maxDurationMs !== undefined) {
    const n = value.maxDurationMs;
    if (typeof n !== 'number' || !Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
      push('budget.maxDurationMs', 'must be a positive integer (milliseconds).');
    } else {
      budget.maxDurationMs = n;
    }
  }
  if (value.maxTaskAttempts !== undefined) {
    const n = value.maxTaskAttempts;
    if (typeof n !== 'number' || !Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
      push('budget.maxTaskAttempts', 'must be a positive integer.');
    } else {
      budget.maxTaskAttempts = n;
    }
  }
  if (value.maxCostUsd !== undefined) {
    const n = value.maxCostUsd;
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) {
      push('budget.maxCostUsd', 'must be a positive finite number.');
    } else {
      budget.maxCostUsd = n;
    }
  }
  return budget;
}

/**
 * Validate and normalize a pipeline definition. Mirrors the server-side rules in
 * src/core/pipeline.ts so the New Run editor and demo mode accept/reject the same inputs.
 */
export function validatePipeline(input: unknown): ValidationResult {
  const errors: ValidationIssue[] = [];
  const push = (path: string, message: string) => errors.push({ path, message });

  if (!isPlainObject(input)) {
    return { ok: false, errors: [{ path: '$', message: 'Pipeline must be a JSON object.' }] };
  }

  const rawName = input.name;
  if (typeof rawName !== 'string' || rawName.trim().length === 0) {
    push('name', 'Pipeline name must be a non-empty string.');
  } else if (rawName.includes('\0')) {
    push('name', 'Pipeline name must not contain null bytes.');
  }

  let version: string | undefined;
  if (input.version !== undefined && input.version !== null) {
    if (typeof input.version !== 'string') push('version', 'version must be a string.');
    else version = input.version;
  }

  let description: string | undefined;
  if (input.description !== undefined && input.description !== null) {
    if (typeof input.description !== 'string') push('description', 'description must be a string.');
    else description = input.description;
  }

  const concurrency = readInteger(input.concurrency, 'concurrency', 1, 32, 2, push);

  let budget: Budget | undefined;
  if (input.budget !== undefined) {
    if (!isPlainObject(input.budget)) push('budget', 'budget must be an object.');
    else budget = validateBudgetValue(input.budget, push);
  }

  let metadata: Record<string, unknown> = {};
  if (input.metadata !== undefined) {
    metadata = normalizeJsonObject(input.metadata, 'metadata', 'metadata', push);
  }

  const rawTasks = input.tasks;
  if (!Array.isArray(rawTasks)) {
    push('tasks', 'tasks must be an array.');
    return { ok: false, errors };
  }
  if (rawTasks.length === 0) {
    push('tasks', 'tasks must contain at least one task.');
    return { ok: false, errors };
  }

  const parsed: Array<{ index: number; key: string | null; dependsOn: string[]; def: TaskDefinition }> = [];
  const seenKeys = new Map<string, number>();

  rawTasks.forEach((raw, index) => {
    const path = `tasks[${index}]`;
    if (!isPlainObject(raw)) {
      push(path, 'Task must be an object.');
      return;
    }

    let key: string | null = null;
    if (typeof raw.key !== 'string' || !KEY_RE.test(raw.key)) {
      push(`${path}.key`, 'Task key must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$.');
    } else {
      key = raw.key;
      const existing = seenKeys.get(key);
      if (existing !== undefined) {
        push(`${path}.key`, `Duplicate task key "${key}" (already defined at tasks[${existing}]).`);
      } else {
        seenKeys.set(key, index);
      }
    }

    let taskName = key ?? `task_${index}`;
    if (raw.name !== undefined && raw.name !== null) {
      if (typeof raw.name !== 'string' || raw.name.trim().length === 0) {
        push(`${path}.name`, 'name must be a non-empty string.');
      } else {
        taskName = raw.name;
      }
    }

    let taskDescription: string | undefined;
    if (raw.description !== undefined && raw.description !== null) {
      if (typeof raw.description !== 'string') push(`${path}.description`, 'description must be a string.');
      else if (raw.description.includes('\0')) push(`${path}.description`, 'description must not contain null bytes.');
      else taskDescription = raw.description;
    }

    let command: CommandSpec = { command: '', args: [], cwd: '.', env: {} };
    if (!isPlainObject(raw.command)) {
      push(`${path}.command`, 'command must be an object with a command string.');
    } else {
      const cmd = raw.command;
      let commandName = '';
      if (typeof cmd.command !== 'string' || cmd.command.trim().length === 0) {
        push(`${path}.command.command`, 'command.command must be a non-empty string.');
      } else if (cmd.command.includes('\0')) {
        push(`${path}.command.command`, 'command.command must not contain null bytes.');
      } else {
        commandName = cmd.command;
      }

      let args: string[] = [];
      if (cmd.args !== undefined) {
        args = validateStringArray(cmd.args, `${path}.command.args`, push, 'command.args');
      }

      let cwd = '.';
      if (cmd.cwd !== undefined) {
        if (typeof cmd.cwd !== 'string') {
          push(`${path}.command.cwd`, 'command.cwd must be a string.');
        } else {
          const cwdError = checkCwd(cmd.cwd);
          if (cwdError) push(`${path}.command.cwd`, `command.cwd ${cwdError}.`);
          else cwd = cmd.cwd;
        }
      }

      let env: Record<string, string> = {};
      if (cmd.env !== undefined) {
        env = validateEnv(cmd.env, `${path}.command.env`, push);
      }

      command = { command: commandName, args, cwd, env };
    }

    let dependsOn: string[] = [];
    if (raw.dependsOn !== undefined) {
      const deps = validateStringArray(raw.dependsOn, `${path}.dependsOn`, push, 'dependsOn');
      const seen = new Set<string>();
      for (const dep of deps) {
        if (dep.length === 0) {
          push(`${path}.dependsOn`, 'Dependency keys must not be empty.');
          continue;
        }
        if (!seen.has(dep)) {
          seen.add(dep);
          dependsOn.push(dep);
        }
      }
    }

    const maxAttempts = readInteger(raw.maxAttempts, `${path}.maxAttempts`, 1, 10, 1, push);
    const backoffMs = readInteger(raw.backoffMs, `${path}.backoffMs`, 0, MAX_BACKOFF_MS, 250, push);
    const timeoutMs = readInteger(raw.timeoutMs, `${path}.timeoutMs`, 1, MAX_TIMEOUT_MS, 60_000, push);

    let approvalRequired = false;
    if (raw.approvalRequired !== undefined) {
      if (typeof raw.approvalRequired !== 'boolean') {
        push(`${path}.approvalRequired`, 'approvalRequired must be a boolean.');
      } else {
        approvalRequired = raw.approvalRequired;
      }
    }

    let idempotencyKey: string | undefined;
    if (raw.idempotencyKey !== undefined && raw.idempotencyKey !== null) {
      if (typeof raw.idempotencyKey !== 'string' || raw.idempotencyKey.trim().length === 0) {
        push(`${path}.idempotencyKey`, 'idempotencyKey must be a non-empty string.');
      } else {
        idempotencyKey = raw.idempotencyKey;
      }
    }

    let taskMetadata: Record<string, unknown> = {};
    if (raw.metadata !== undefined) {
      taskMetadata = normalizeJsonObject(raw.metadata, `${path}.metadata`, 'metadata', push);
    }

    const def: TaskDefinition = {
      key: key ?? `task_${index}`,
      name: taskName,
      command,
      dependsOn,
      maxAttempts,
      backoffMs,
      timeoutMs,
      approvalRequired,
      metadata: taskMetadata,
    };
    if (taskDescription !== undefined) def.description = taskDescription;
    if (idempotencyKey !== undefined) def.idempotencyKey = idempotencyKey;
    parsed.push({ index, key, dependsOn, def });
  });

  // Dependency checks (unknown, self, cycles) once all keys are known.
  const keySet = new Set<string>();
  for (const item of parsed) {
    if (item.key) keySet.add(item.key);
  }
  const graph = new Map<string, string[]>();
  for (const item of parsed) {
    const path = `tasks[${item.index}].dependsOn`;
    for (const dep of item.dependsOn) {
      if (item.key && dep === item.key) {
        push(path, `Task "${item.key}" cannot depend on itself.`);
        continue;
      }
      if (!keySet.has(dep)) {
        push(path, `Unknown dependency "${dep}"${item.key ? ` in task "${item.key}"` : ''}.`);
      }
    }
    if (item.key) graph.set(item.key, item.dependsOn.filter((dep) => keySet.has(dep) && dep !== item.key));
  }

  // Cycle detection with DFS (0 = unvisited, 1 = visiting, 2 = done).
  const state = new Map<string, number>();
  const stack: string[] = [];
  const visit = (node: string): string[] | null => {
    state.set(node, 1);
    stack.push(node);
    for (const dep of graph.get(node) ?? []) {
      const s = state.get(dep) ?? 0;
      if (s === 1) {
        const start = stack.indexOf(dep);
        return [...stack.slice(start), dep];
      }
      if (s === 0) {
        const cycle = visit(dep);
        if (cycle) return cycle;
      }
    }
    stack.pop();
    state.set(node, 2);
    return null;
  };
  let foundCycle: string[] | null = null;
  for (const key of graph.keys()) {
    if ((state.get(key) ?? 0) === 0) {
      foundCycle = visit(key);
      if (foundCycle) break;
    }
  }
  if (foundCycle) {
    push('tasks', `Dependency cycle detected: ${foundCycle.join(' → ')}.`);
  }

  if (errors.length > 0) return { ok: false, errors };

  const tasks: TaskDefinition[] = parsed.map((item) => item.def);
  const pipeline: PipelineDefinition = {
    name: rawName as string,
    concurrency,
    tasks,
    metadata,
  };
  if (version !== undefined) pipeline.version = version;
  if (description !== undefined) pipeline.description = description;
  if (budget !== undefined && input.budget !== undefined) pipeline.budget = budget;
  return { ok: true, pipeline };
}

export function validatePipelineOrThrow(input: unknown): PipelineDefinition {
  const result = validatePipeline(input);
  if (!result.ok) {
    const first = result.errors[0];
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      first ? `${first.path}: ${first.message}` : 'Invalid pipeline definition.',
      { errors: result.errors },
    );
  }
  return result.pipeline;
}
