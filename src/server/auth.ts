/**
 * File-backed API key store for AEO.
 *
 * Only SHA-256 hashes are persisted in `api-keys.json`. The local bootstrap
 * admin key is written in plaintext to `admin.key` so the CLI can read it.
 * `AEO_API_KEYS` (JSON array of {id,name,role,key}) can override the file for
 * tests and operations; env keys are never written to disk.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Role } from '../shared/types.ts';

export interface ApiKeyRecord {
  id: string;
  name: string;
  role: Role;
  keyHash: string;
  createdAt: string;
}

export interface PublicApiKey {
  id: string;
  name: string;
  role: Role;
  createdAt: string;
}

export interface CreatedApiKey extends PublicApiKey {
  key: string;
}

interface ApiKeysFile {
  keys: ApiKeyRecord[];
}

const VALID_ROLES: readonly Role[] = ['admin', 'operator', 'viewer'];

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (VALID_ROLES as readonly string[]).includes(value);
}

function assertRole(role: unknown): Role {
  if (!isRole(role)) {
    throw new Error(`Invalid role "${String(role)}". Expected one of: admin, operator, viewer`);
  }
  return role;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function keysFilePath(dataDir: string): string {
  return path.join(dataDir, 'api-keys.json');
}

function adminKeyPath(dataDir: string): string {
  return path.join(dataDir, 'admin.key');
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

function readKeysFile(dataDir: string): ApiKeyRecord[] {
  const file = keysFilePath(dataDir);
  if (!existsSync(file)) return [];
  const raw = readFileSync(file, 'utf8');
  if (!raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`API keys file is not valid JSON: ${file}`);
  }
  if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as ApiKeysFile).keys)) {
    throw new Error(`API keys file has an invalid shape: ${file}`);
  }
  const keys: ApiKeyRecord[] = [];
  for (const entry of (parsed as ApiKeysFile).keys) {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      typeof entry.id !== 'string' ||
      typeof entry.name !== 'string' ||
      !isRole(entry.role) ||
      typeof entry.keyHash !== 'string' ||
      typeof entry.createdAt !== 'string'
    ) {
      throw new Error(`API keys file contains an invalid key record: ${file}`);
    }
    keys.push({
      id: entry.id,
      name: entry.name,
      role: entry.role,
      keyHash: entry.keyHash,
      createdAt: entry.createdAt,
    });
  }
  return keys;
}

function writeKeysFile(dataDir: string, keys: ApiKeyRecord[]): void {
  ensureDir(dataDir);
  const file = keysFilePath(dataDir);
  const body: ApiKeysFile = { keys };
  const payload = `${JSON.stringify(body, null, 2)}\n`;
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
  try {
    renameSync(tmp, file);
  } catch {
    // Windows can refuse rename over an existing file in some edge cases.
    writeFileSync(file, payload, { encoding: 'utf8', mode: 0o600 });
    try {
      // Best-effort cleanup of the temp file.
      unlinkSync(tmp);
    } catch {
      // ignore
    }
  }
}

function generateKey(role: Role): string {
  return `aeo_${role}_${randomBytes(24).toString('hex')}`;
}

function parseEnvKeys(env: NodeJS.ProcessEnv): ApiKeyRecord[] | null {
  const raw = env.AEO_API_KEYS;
  if (raw === undefined || raw.trim() === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const records: ApiKeyRecord[] = [];
  for (const entry of parsed) {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      typeof (entry as Record<string, unknown>).id !== 'string' ||
      typeof (entry as Record<string, unknown>).name !== 'string' ||
      !isRole((entry as Record<string, unknown>).role) ||
      typeof (entry as Record<string, unknown>).key !== 'string'
    ) {
      continue;
    }
    const e = entry as { id: string; name: string; role: Role; key: string };
    records.push({
      id: e.id,
      name: e.name,
      role: e.role,
      keyHash: sha256Hex(e.key),
      createdAt: new Date(0).toISOString(),
    });
  }
  return records;
}

/**
 * Ensure a local bootstrap admin key exists. Returns the plaintext key when it
 * can be recovered/created (created=true when a new key was generated).
 */
export function ensureAdminKey(dataDir: string): { key: string; id: string; created: boolean; path: string } {
  const dir = path.resolve(dataDir);
  ensureDir(dir);
  const filePath = adminKeyPath(dir);
  const keys = readKeysFile(dir);

  if (existsSync(filePath)) {
    const existing = readFileSync(filePath, 'utf8').trim();
    if (existing) {
      const hash = sha256Hex(existing);
      const match = keys.find((k) => k.role === 'admin' && safeHashEqual(k.keyHash, hash));
      if (match) {
        return { key: existing, id: match.id, created: false, path: filePath };
      }
    }
  }

  const key = generateKey('admin');
  const record: ApiKeyRecord = {
    id: `key_${randomUUID()}`,
    name: 'Local admin',
    role: 'admin',
    keyHash: sha256Hex(key),
    createdAt: new Date().toISOString(),
  };
  keys.push(record);
  writeKeysFile(dir, keys);
  writeFileSync(filePath, `${key}\n`, { encoding: 'utf8', mode: 0o600 });
  return { key, id: record.id, created: true, path: filePath };
}

export function createApiKey(dataDir: string, input: { name: string; role: Role }): CreatedApiKey {
  const dir = path.resolve(dataDir);
  const role = assertRole(input.role);
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name) throw new Error('API key name is required');
  const keys = readKeysFile(dir);
  const key = generateKey(role);
  const record: ApiKeyRecord = {
    id: `key_${randomUUID()}`,
    name,
    role,
    keyHash: sha256Hex(key),
    createdAt: new Date().toISOString(),
  };
  keys.push(record);
  writeKeysFile(dir, keys);
  return {
    id: record.id,
    name: record.name,
    role: record.role,
    key,
    createdAt: record.createdAt,
  };
}

export function listApiKeys(dataDir: string): PublicApiKey[] {
  return readKeysFile(path.resolve(dataDir))
    .slice()
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((k) => ({ id: k.id, name: k.name, role: k.role, createdAt: k.createdAt }));
}

export function revokeApiKey(dataDir: string, id: string): boolean {
  const dir = path.resolve(dataDir);
  const keys = readKeysFile(dir);
  if (!keys.length) return false;
  const needle = typeof id === 'string' ? id.trim() : '';
  if (!needle) return false;
  let index = keys.findIndex((k) => k.id === needle);
  if (index < 0) {
    const matches = keys.filter((k) => k.id.startsWith(needle));
    if (matches.length === 1) {
      index = keys.findIndex((k) => k.id === matches[0]?.id);
    }
  }
  if (index < 0) return false;
  keys.splice(index, 1);
  writeKeysFile(dir, keys);
  return true;
}

function safeHashEqual(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length) return false;
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

/**
 * Verify a presented API token. Returns the public identity or null.
 * Env `AEO_API_KEYS` overrides the file-backed keys entirely.
 */
export function verifyApiKey(
  dataDir: string,
  token: string,
  env: NodeJS.ProcessEnv = process.env,
): { id: string; name: string; role: Role } | null {
  if (typeof token !== 'string' || token.length === 0) return null;
  let keys: ApiKeyRecord[];
  const envKeys = parseEnvKeys(env);
  if (envKeys !== null) {
    keys = envKeys;
  } else {
    try {
      keys = readKeysFile(path.resolve(dataDir));
    } catch {
      return null;
    }
  }
  if (!keys.length) return null;
  const inputHash = Buffer.from(sha256Hex(token), 'hex');
  let matched: ApiKeyRecord | null = null;
  // Iterate all records and use timingSafeEqual to avoid early-exit timing leaks.
  for (const record of keys) {
    if (record.keyHash.length !== 64) continue;
    const stored = Buffer.from(record.keyHash, 'hex');
    if (stored.length !== inputHash.length) continue;
    if (timingSafeEqual(stored, inputHash) && matched === null) {
      matched = record;
    }
  }
  if (!matched) return null;
  return { id: matched.id, name: matched.name, role: matched.role };
}

export function adminKeyFilePath(dataDir: string): string {
  return adminKeyPath(path.resolve(dataDir));
}
