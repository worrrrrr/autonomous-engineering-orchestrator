/**
 * Environment + option configuration for the AEO server.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OrchestratorConfig } from '../core/scheduler.ts';
import { DEFAULT_ALLOWED_BINARIES } from '../core/executor.ts';

export { DEFAULT_ALLOWED_BINARIES } from '../core/executor.ts';

export interface ServerConfig {
  dataDir: string;
  workspaceRoot: string;
  host: string;
  port: number;
  webDir: string;
  leaseMs: number;
  heartbeatMs: number;
  pollMs: number;
  maxConcurrency: number;
  allowedBinaries: string[];
  rateLimitPerMin: number;
  corsOrigin: string | null;
  env: NodeJS.ProcessEnv;
}

export interface ConfigOptions {
  dataDir?: string;
  workspaceRoot?: string;
  host?: string;
  port?: number;
  webDir?: string;
  env?: NodeJS.ProcessEnv;
  rateLimitPerMin?: number;
  configOverrides?: Partial<OrchestratorConfig>;
}

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_WEB_DIR = path.join(PACKAGE_ROOT, 'web', 'dist');

function parseIntValue(
  raw: string | number | undefined,
  name: string,
  opts: { min: number; max: number },
): number | undefined {
  if (raw === undefined) return undefined;
  const text = String(raw).trim();
  if (!/^-?\d+$/.test(text)) {
    throw new Error(`Invalid ${name}: expected an integer, got "${text}"`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < opts.min || value > opts.max) {
    throw new Error(`Invalid ${name}: must be an integer between ${opts.min} and ${opts.max}`);
  }
  return value;
}

function parseList(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return parts.length ? parts : undefined;
}

export function loadConfig(options: ConfigOptions = {}): ServerConfig {
  const env = options.env ?? process.env;

  const dataDirRaw = options.dataDir ?? env.AEO_DATA_DIR ?? './data';
  const dataDir = path.resolve(process.cwd(), dataDirRaw);

  const workspaceRaw = options.workspaceRoot ?? env.AEO_WORKSPACE_ROOT ?? process.cwd();
  const workspaceRoot = path.resolve(process.cwd(), workspaceRaw);

  const host = options.host ?? env.AEO_HOST ?? '127.0.0.1';

  const port =
    parseIntValue(options.port ?? env.AEO_PORT, 'port (AEO_PORT)', { min: 0, max: 65535 }) ?? 8787;

  const webDirOption = options.webDir ?? env.AEO_WEB_DIR;
  const webDir = webDirOption
    ? path.resolve(PACKAGE_ROOT, webDirOption)
    : path.resolve(DEFAULT_WEB_DIR);

  const overrides = options.configOverrides ?? {};

  const leaseMs =
    overrides.leaseMs ??
    parseIntValue(env.AEO_LEASE_MS, 'AEO_LEASE_MS', { min: 1, max: 86_400_000 }) ??
    30000;
  const heartbeatMs =
    overrides.heartbeatMs ??
    parseIntValue(env.AEO_HEARTBEAT_MS, 'AEO_HEARTBEAT_MS', { min: 1, max: 86_400_000 }) ??
    Math.max(50, Math.floor(leaseMs / 3));
  const pollMs =
    overrides.pollMs ??
    parseIntValue(env.AEO_POLL_MS, 'AEO_POLL_MS', { min: 1, max: 3_600_000 }) ??
    100;
  const maxConcurrency =
    overrides.maxConcurrency ??
    parseIntValue(env.AEO_MAX_CONCURRENCY, 'AEO_MAX_CONCURRENCY', { min: 1, max: 1024 }) ??
    8;
  const allowedBinaries =
    overrides.allowedBinaries ??
    parseList(env.AEO_ALLOWED_BINARIES) ??
    [...DEFAULT_ALLOWED_BINARIES];

  const rateLimitPerMin =
    parseIntValue(
      options.rateLimitPerMin ?? env.AEO_RATE_LIMIT_PER_MIN,
      'rateLimitPerMin (AEO_RATE_LIMIT_PER_MIN)',
      { min: 0, max: 1_000_000 },
    ) ?? 240;

  const corsRaw = env.AEO_CORS_ORIGIN?.trim();
  const corsOrigin = corsRaw ? corsRaw : null;

  return {
    dataDir,
    workspaceRoot: overrides.workspaceRoot ? path.resolve(process.cwd(), overrides.workspaceRoot) : workspaceRoot,
    host,
    port,
    webDir,
    leaseMs,
    heartbeatMs,
    pollMs,
    maxConcurrency,
    allowedBinaries,
    rateLimitPerMin,
    corsOrigin,
    env,
  };
}

export function orchestratorConfigFrom(config: ServerConfig): OrchestratorConfig {
  return {
    workspaceRoot: config.workspaceRoot,
    allowedBinaries: config.allowedBinaries,
    leaseMs: config.leaseMs,
    heartbeatMs: config.heartbeatMs,
    pollMs: config.pollMs,
    maxConcurrency: config.maxConcurrency,
    instanceId: `server-${process.pid}-${Math.random().toString(36).slice(2, 10)}`,
  };
}
