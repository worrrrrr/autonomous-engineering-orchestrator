#!/usr/bin/env node
/**
 * Build a standalone, zero-install release archive for AEO.
 *
 * Output:
 *   dist-release/stage/                      staging tree (fresh each run)
 *   dist-release/aeo-orchestrator-v<ver>.zip  release archive
 *
 * The staged app runs with Node >= 26 and needs no `npm install`.
 * Run with: npm run package  (or: node scripts/package-release.mjs)
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const releaseDir = path.join(rootDir, 'dist-release');
const stageDir = path.join(releaseDir, 'stage');

const EXCLUDED_NAMES = new Set([
  'node_modules',
  '.git',
  'data',
  'tests',
  'workspace',
  'dist-release',
  'coverage',
  '.DS_Store',
  'Thumbs.db',
]);

function fail(message) {
  process.stderr.write(`[package-release] error: ${message}\n`);
  process.exit(1);
}

function info(message) {
  process.stdout.write(`[package-release] ${message}\n`);
}

function copyDir(sourceRel, destRel) {
  const source = path.join(rootDir, sourceRel);
  const dest = path.join(stageDir, destRel);
  mkdirSync(path.dirname(dest), { recursive: true });
  cpSync(source, dest, {
    recursive: true,
    filter: (src) => {
      const base = path.basename(src);
      if (EXCLUDED_NAMES.has(base)) return false;
      if (base.endsWith('.log')) return false;
      return true;
    },
  });
}

function copyFile(sourceRel, destRel) {
  const source = path.join(rootDir, sourceRel);
  const dest = path.join(stageDir, destRel);
  mkdirSync(path.dirname(dest), { recursive: true });
  cpSync(source, dest);
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

/**
 * PowerShell single-quoted string literal escaping.
 */
function psQuote(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

function createZip(zipPath) {
  if (existsSync(zipPath)) {
    rmSync(zipPath, { force: true });
  }

  if (process.platform === 'win32') {
    const script =
      `$ErrorActionPreference = 'Stop'; ` +
      `Compress-Archive -Path ${psQuote(path.join(stageDir, '*'))} ` +
      `-DestinationPath ${psQuote(zipPath)} -Force`;
    const result = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { encoding: 'utf8' },
    );
    if (result.error) {
      fail(`failed to launch powershell.exe for Compress-Archive: ${result.error.message}`);
    }
    if (result.status !== 0) {
      fail(
        `Compress-Archive failed (exit ${result.status}): ${(result.stderr || result.stdout || '').trim()}`,
      );
    }
    return;
  }

  const result = spawnSync('zip', ['-r', '-q', '-X', zipPath, '.'], {
    cwd: stageDir,
    encoding: 'utf8',
  });
  if (result.error) {
    fail(
      `failed to launch "zip" (${result.error.message}); install zip (e.g. apt-get install zip) and re-run`,
    );
  }
  if (result.status !== 0) {
    fail(`zip failed (exit ${result.status}): ${(result.stderr || result.stdout || '').trim()}`);
  }
}

function main() {
  const pkgPath = path.join(rootDir, 'package.json');
  if (!existsSync(pkgPath)) fail(`package.json not found at ${pkgPath}`);

  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch (error) {
    fail(`could not parse package.json: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!pkg.name || !pkg.version || !pkg.bin?.aeo) {
    fail('root package.json must define name, version and bin.aeo');
  }

  const required = [
    ['src', 'directory'],
    ['src/cli.ts', 'file'],
    ['web/dist', 'directory'],
    ['web/dist/index.html', 'file'],
    ['examples', 'directory'],
    ['examples/demo-agent.mjs', 'file'],
    ['examples/engineering-pipeline.json', 'file'],
    ['docs', 'directory'],
    ['scripts/install.ps1', 'file'],
    ['scripts/install.sh', 'file'],
    ['README.md', 'file'],
    ['LICENSE', 'file'],
    ['SECURITY.md', 'file'],
  ];
  const missing = required.filter(([rel]) => !existsSync(path.join(rootDir, rel)));
  if (missing.length > 0) {
    const details = missing
      .map(([rel, kind]) => `  - ${rel} (${kind})`)
      .join('\n');
    fail(
      `cannot build release; missing required inputs:\n${details}\n` +
        'Build the web dashboard first with `npm run web:build` (and make sure src/ exists), then re-run.',
    );
  }

  info(`staging AEO v${pkg.version} from ${rootDir}`);
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });

  // Minimal standalone package.json: no workspaces, no devDependencies.
  const standalonePkg = {
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    license: pkg.license,
    type: 'module',
    private: true,
    engines: pkg.engines ?? { node: '>=26.0.0' },
    bin: pkg.bin,
    scripts: {
      start: 'node src/cli.ts serve',
      serve: 'node src/cli.ts serve',
      cli: 'node src/cli.ts',
    },
  };
  writeFileSync(
    path.join(stageDir, 'package.json'),
    `${JSON.stringify(standalonePkg, null, 2)}\n`,
    'utf8',
  );

  // Core payload — never ship node_modules, .git, data, tests or workspace artifacts.
  copyDir('src', 'src');
  copyDir('web/dist', path.join('web', 'dist'));
  copyDir('examples', 'examples');
  copyDir('docs', 'docs');
  copyFile('scripts/install.ps1', path.join('scripts', 'install.ps1'));
  copyFile('scripts/install.sh', path.join('scripts', 'install.sh'));
  copyFile('README.md', 'README.md');
  copyFile('LICENSE', 'LICENSE');
  copyFile('SECURITY.md', 'SECURITY.md');
  if (existsSync(path.join(rootDir, 'CONTRIBUTING.md'))) {
    copyFile('CONTRIBUTING.md', 'CONTRIBUTING.md');
  }

  // Windows launcher. Uses %~dp0 so it works from any current directory and
  // deliberately does NOT change the caller's cwd (workspace root defaults to cwd).
  writeFileSync(
    path.join(stageDir, 'aeo.cmd'),
    `@echo off\r\nnode "%~dp0src\\cli.ts" %*\r\n`,
    'ascii',
  );

  // POSIX launcher.
  const shLauncher = [
    '#!/usr/bin/env sh',
    'set -eu',
    'DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
    'exec node "$DIR/src/cli.ts" "$@"',
    '',
  ].join('\n');
  writeFileSync(path.join(stageDir, 'aeo.sh'), shLauncher, 'utf8');

  for (const rel of ['aeo.sh', path.join('scripts', 'install.sh')]) {
    try {
      chmodSync(path.join(stageDir, rel), 0o755);
    } catch {
      // chmod is best-effort on Windows.
    }
  }

  const zipPath = path.join(releaseDir, `aeo-orchestrator-v${pkg.version}.zip`);
  info('creating zip archive');
  createZip(zipPath);

  if (!existsSync(zipPath)) fail(`zip was not created at ${zipPath}`);
  const size = statSync(zipPath).size;
  if (size <= 0) fail(`zip is empty: ${zipPath}`);
  const sha256 = createHash('sha256').update(readFileSync(zipPath)).digest('hex');

  info('done');
  process.stdout.write(
    [
      `Stage:  ${stageDir}`,
      `Zip:    ${zipPath}`,
      `Size:   ${formatBytes(size)} (${size} bytes)`,
      `SHA256: ${sha256}`,
      '',
    ].join('\n'),
  );
}

try {
  main();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
