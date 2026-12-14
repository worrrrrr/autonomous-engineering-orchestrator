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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkCwd(cwd: string): string | null {
  if (cwd.includes('\0')) return 'cwd must not contain null bytes';
  if (/^[A-Za-z]:/.test(cwd) || cwd.startsWith('/') || cwd.startsWith('\\')) {
    return 'cwd must be a relative path inside the workspace root';
  }
  let depth = 0;
  for (const segment of cwd.split(/[\\/]+/)) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      depth -= 1;
      if (depth < 0) return 'cwd must not escape the workspace root';
    } else {
      depth += 1;
    }
  }
  return null;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((item) => typeof item === 'string');
}

/**
 * Validate and normalize a pipeline definition. Mirrors the server-side contract rules so the
 * New Run form can give friendly errors before submitting.
 */
export function validatePipeline(input: unknown): ValidationResult {
  const errors: ValidationIssue[] = [];
  const push = (path: string, message: string) => errors.push({ path, message });

  if (!isRecord(input)) {
    return { ok: false, errors: [{ path: '$', message: 'Pipeline must be a JSON object.' }] };
  }

  const name = input.name;
  if (typeof name !== 'string' || name.trim().length === 0) {
    push('name', 'Pipeline name must be a non-empty string.');
  }

  let version: string | undefined;
  if (input.version !== undefined) {
    if (typeof input.version !== 'string') push('version', 'version must be a string.');
    else version = input.version;
  }

  let description: string | undefined;
  if (input.description !== undefined) {
    if (typeof input.description !== 'string') push('description', 'description must be a string.');
    else description = input.description;
  }

  let concurrency = 2;
  if (input.concurrency !== undefined) {
    if (typeof input.concurrency !== 'number' || !Number.isInteger(input.concurrency) || input.concurrency < 1 || input.concurrency > 32) {
      push('concurrency', 'concurrency must be an integer between 1 and 32.');
    } else {
      concurrency = input.concurrency;
    }
  }

  let budget: Budget = {};
  if (input.budget !== undefined) {
    if (!isRecord(input.budget)) {
      push('budget', 'budget must be an object.');
    } else {
      const b = input.budget;
      const normalized: Budget = {};
      for (const field of ['maxDurationMs', 'maxTaskAttempts', 'maxCostUsd'] as const) {
        if (b[field] !== undefined) {
          const v = b[field];
          if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
            push(`budget.${field}`, `${field} must be a non-negative number.`);
          } else {
            normalized[field] = v;
          }
        }
      }
      budget = normalized;
    }
  }

  let metadata: Record<string, unknown> = {};
  if (input.metadata !== undefined) {
    if (!isRecord(input.metadata)) push('metadata', 'metadata must be an object.');
    else metadata = input.metadata;
  }

  const rawTasks = input.tasks;
  if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
    push('tasks', 'tasks must be a non-empty array.');
    return { ok: false, errors };
  }
  if (rawTasks.length > 200) {
    push('tasks', 'tasks must contain at most 200 entries.');
  }

  interface ParsedTask {
    index: number;
    key: string | null;
    dependsOn: string[];
    def: TaskDefinition;
  }

  const parsed: ParsedTask[] = [];
  const seenKeys = new Map<string, number>();

  rawTasks.forEach((raw, index) => {
    const path = `tasks[${index}]`;
    if (!isRecord(raw)) {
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

    let taskName: string | undefined;
    if (raw.name !== undefined) {
      if (typeof raw.name !== 'string') push(`${path}.name`, 'name must be a string.');
      else taskName = raw.name;
    }

    let taskDescription: string | undefined;
    if (raw.description !== undefined) {
      if (typeof raw.description !== 'string') push(`${path}.description`, 'description must be a string.');
      else taskDescription = raw.description;
    }

    let command: CommandSpec | null = null;
    if (!isRecord(raw.command)) {
      push(`${path}.command`, 'command must be an object with a command string.');
    } else {
      const cmd = raw.command;
      let commandName: string | null = null;
      if (typeof cmd.command !== 'string' || cmd.command.trim().length === 0) {
        push(`${path}.command.command`, 'command.command must be a non-empty string.');
      } else {
        commandName = cmd.command;
      }
      let args: string[] = [];
      if (cmd.args !== undefined) {
        if (!isStringArray(cmd.args)) push(`${path}.command.args`, 'command.args must be an array of strings.');
        else args = cmd.args;
      }
      let cwd = '.';
      if (cmd.cwd !== undefined) {
        if (typeof cmd.cwd !== 'string') {
          push(`${path}.command.cwd`, 'command.cwd must be a string.');
        } else {
          const cwdError = checkCwd(cmd.cwd);
          if (cwdError) push(`${path}.command.cwd`, cwdError);
          else cwd = cmd.cwd;
        }
      }
      let env: Record<string, string> = {};
      if (cmd.env !== undefined) {
        if (!isStringRecord(cmd.env)) push(`${path}.command.env`, 'command.env must be an object of string values.');
        else env = cmd.env;
      }
      if (commandName !== null) {
        command = { command: commandName, args, cwd, env };
      }
    }

    let dependsOn: string[] = [];
    if (raw.dependsOn !== undefined) {
      if (!isStringArray(raw.dependsOn)) {
        push(`${path}.dependsOn`, 'dependsOn must be an array of task keys.');
      } else {
        const unique: string[] = [];
        for (const dep of raw.dependsOn) {
          if (typeof dep !== 'string' || dep.length === 0) {
            push(`${path}.dependsOn`, 'dependsOn entries must be non-empty strings.');
            continue;
          }
          if (!unique.includes(dep)) unique.push(dep);
        }
        dependsOn = unique;
      }
    }

    let maxAttempts = 1;
    if (raw.maxAttempts !== undefined) {
      if (typeof raw.maxAttempts !== 'number' || !Number.isInteger(raw.maxAttempts) || raw.maxAttempts < 1 || raw.maxAttempts > 10) {
        push(`${path}.maxAttempts`, 'maxAttempts must be an integer between 1 and 10.');
      } else {
        maxAttempts = raw.maxAttempts;
      }
    }

    let backoffMs = 250;
    if (raw.backoffMs !== undefined) {
      if (typeof raw.backoffMs !== 'number' || !Number.isFinite(raw.backoffMs) || raw.backoffMs < 0) {
        push(`${path}.backoffMs`, 'backoffMs must be a non-negative number.');
      } else {
        backoffMs = raw.backoffMs;
      }
    }

    let timeoutMs = 60_000;
    if (raw.timeoutMs !== undefined) {
      if (typeof raw.timeoutMs !== 'number' || !Number.isFinite(raw.timeoutMs) || raw.timeoutMs <= 0) {
        push(`${path}.timeoutMs`, 'timeoutMs must be a positive number.');
      } else {
        timeoutMs = raw.timeoutMs;
      }
    }

    let approvalRequired = false;
    if (raw.approvalRequired !== undefined) {
      if (typeof raw.approvalRequired !== 'boolean') push(`${path}.approvalRequired`, 'approvalRequired must be a boolean.');
      else approvalRequired = raw.approvalRequired;
    }

    let idempotencyKey: string | undefined;
    if (raw.idempotencyKey !== undefined) {
      if (typeof raw.idempotencyKey !== 'string') push(`${path}.idempotencyKey`, 'idempotencyKey must be a string.');
      else idempotencyKey = raw.idempotencyKey;
    }

    let taskMetadata: Record<string, unknown> = {};
    if (raw.metadata !== undefined) {
      if (!isRecord(raw.metadata)) push(`${path}.metadata`, 'metadata must be an object.');
      else taskMetadata = raw.metadata;
    }

    const def: TaskDefinition = {
      key: key ?? `task_${index}`,
      name: taskName ?? key ?? `task_${index}`,
      description: taskDescription,
      command: command ?? { command: '', args: [], cwd: '.', env: {} },
      dependsOn,
      maxAttempts,
      backoffMs,
      timeoutMs,
      approvalRequired,
      idempotencyKey,
      metadata: taskMetadata,
    };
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
    if (item.key) graph.set(item.key, item.dependsOn.filter((dep) => keySet.has(dep)));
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

  const tasks: TaskDefinition[] = parsed.map((item) => ({
    key: item.def.key,
    name: item.def.name ?? item.def.key,
    ...(item.def.description !== undefined ? { description: item.def.description } : {}),
    command: {
      command: item.def.command.command,
      args: item.def.command.args ?? [],
      cwd: item.def.command.cwd ?? '.',
      env: item.def.command.env ?? {},
    },
    dependsOn: item.def.dependsOn ?? [],
    maxAttempts: item.def.maxAttempts ?? 1,
    backoffMs: item.def.backoffMs ?? 250,
    timeoutMs: item.def.timeoutMs ?? 60_000,
    approvalRequired: item.def.approvalRequired ?? false,
    ...(item.def.idempotencyKey !== undefined ? { idempotencyKey: item.def.idempotencyKey } : {}),
    metadata: item.def.metadata ?? {},
  }));

  const pipeline: PipelineDefinition = {
    name: (name as string).trim(),
    ...(version !== undefined ? { version } : {}),
    ...(description !== undefined ? { description } : {}),
    concurrency,
    budget,
    tasks,
    metadata,
  };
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
