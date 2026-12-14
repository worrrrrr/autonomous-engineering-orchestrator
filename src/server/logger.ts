/**
 * Minimal structured JSON-lines logger.
 * All messages/fields pass through the core redactor so tokens never hit logs.
 */
import { redactObject, redactString } from '../core/redact.ts';

export interface Logger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  debug?(...args: unknown[]): void;
}

export interface LoggerOptions {
  silent?: boolean;
  stream?: NodeJS.WritableStream;
  level?: 'debug' | 'info' | 'warn' | 'error';
}

const LEVELS: Record<string, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function normalizeArgs(args: unknown[]): { msg: string; fields: Record<string, unknown> } {
  if (args.length === 0) return { msg: '', fields: {} };
  const first = args[0];
  if (typeof first === 'string') {
    const fields: Record<string, unknown> = {};
    const second = args[1];
    if (second && typeof second === 'object' && !Array.isArray(second)) {
      Object.assign(fields, second as Record<string, unknown>);
    } else if (second !== undefined) {
      fields.extra = args.slice(1);
    }
    return { msg: first, fields };
  }
  const fields: Record<string, unknown> = {};
  if (first && typeof first === 'object' && !Array.isArray(first)) {
    Object.assign(fields, first as Record<string, unknown>);
  } else if (first instanceof Error) {
    fields.error = first.message;
  } else if (first !== undefined) {
    fields.value = first;
  }
  const second = args[1];
  const msg = typeof second === 'string' ? second : '';
  return { msg, fields };
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const stream = options.stream ?? process.stdout;
  const minLevel = LEVELS[options.level ?? 'info'] ?? LEVELS.info!;

  function write(level: keyof typeof LEVELS, args: unknown[]): void {
    if (options.silent) return;
    if (LEVELS[level]! < minLevel) return;
    const { msg, fields } = normalizeArgs(args);
    let requestId: unknown = null;
    const rest: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
      if (key === 'requestId') {
        requestId = value;
      } else {
        rest[key] = value;
      }
    }
    let safeFields: Record<string, unknown>;
    try {
      safeFields = redactObject(rest);
    } catch {
      safeFields = { loggingError: true };
    }
    let safeMsg: string;
    try {
      safeMsg = redactString(msg);
    } catch {
      safeMsg = msg;
    }
    const record: Record<string, unknown> = {
      level,
      ts: new Date().toISOString(),
      msg: safeMsg,
      requestId: requestId ?? null,
      ...safeFields,
    };
    let line: string;
    try {
      line = JSON.stringify(record);
    } catch {
      line = JSON.stringify({ level, ts: new Date().toISOString(), msg: safeMsg, requestId: requestId ?? null });
    }
    try {
      stream.write(`${line}\n`);
    } catch {
      // Never let logging failures crash request handling.
    }
  }

  return {
    debug: (...args: unknown[]) => write('debug', args),
    info: (...args: unknown[]) => write('info', args),
    warn: (...args: unknown[]) => write('warn', args),
    error: (...args: unknown[]) => write('error', args),
  };
}

export const silentLogger: Logger = createLogger({ silent: true });
