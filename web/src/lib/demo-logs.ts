export type DemoOutcome = 'success' | 'fail' | 'timeout' | 'cancelled' | 'running';

export interface DemoLogs {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

function successLogs(k: string, key: string, header: string): DemoLogs {
  let stdout: string;
  if (k === 'plan' || k.includes('planning')) {
    stdout = `${header}
Analyzing repository layout and recent changes...
  package.json · src/ · tests/ · docs/ · examples/
Drafting implementation plan:
  1. Harden retry/backoff handling in the scheduler
  2. Cover lease recovery with a cross-instance test
  3. Document the operational runbook
Wrote plan with 3 steps (412ms)`;
  } else if (k.includes('implement')) {
    stdout = `${header}
Applying 3 planned changes...
  M src/core/scheduler.ts      (+48 -6)
  M tests/core/scheduler.test.ts (+62)
  M docs/runbook.md            (+18)
3 files changed, 128 insertions(+), 6 deletions(-)
Checked types with tsc --noEmit: 0 errors`;
  } else if (k === 'test' || k.includes('unit')) {
    stdout = `${header}
running test suite (node --test tests)...
✔ pipeline validates diamond DAG
✔ scheduler respects per-run and global concurrency limits
✔ retries honour exponential backoff
✔ approval gate blocks execution until approved
✔ lease recovery requeues orphaned attempts
✔ audit chain detects tampering
✔ idempotent run creation replays the original run
ℹ tests 18
ℹ pass 18
ℹ fail 0
ℹ duration_ms 1842`;
  } else if (k.includes('integration')) {
    stdout = `${header}
starting integration harness (sqlite :memory: + two orchestrators)...
✔ two workers coordinate on one database file
✔ expired lease is recovered by the second worker
✔ cancel aborts in-flight attempts without flipping state back
✔ rate limiter returns 429 with Retry-After
ℹ integration suites 4
ℹ pass 4
ℹ fail 0
ℹ duration_ms 22410`;
  } else if (k.includes('doc')) {
    stdout = `${header}
Reading README.md and docs/...
  Updated README.md (quickstart + approval flow)
  Updated docs/architecture.md (scheduler lifecycle diagram)
  Updated docs/runbook.md (lease recovery, metrics, audit verification)
Checked internal links: 0 broken`;
  } else if (k.includes('review')) {
    stdout = `${header}
Running final review checklist...
✔ diff scoped to declared task metadata
✔ tests and docs attached to run artifacts
✔ no secrets detected in changed files
✔ audit trail entry present for approval decision
Review complete — ready to publish`;
  } else if (k.includes('hello')) {
    stdout = `${header}
Hello from AEO demo-agent!
workspace: .
node: v26
status: ok`;
  } else if (k.includes('backup')) {
    stdout = `${header}
Snapshotting database before migration...
  data/aeo.db -> data/backups/pre-0042.sqlite (2.4 MiB)
  integrity_check: ok
Backup complete`;
  } else if (k.includes('migrat')) {
    stdout = `${header}
Applying schema migration 0042_add_run_budgets...
  ALTER TABLE runs ADD COLUMN budget_json TEXT
  CREATE INDEX idx_approvals_run ON approvals(run_id)
Migration 0042 applied successfully (1.2s)`;
  } else if (k.includes('verify')) {
    stdout = `${header}
Post-migration verification...
✔ row counts match source snapshot
✔ foreign keys intact (PRAGMA foreign_key_check)
✔ sample queries return expected results
Verification passed`;
  } else if (k.includes('link')) {
    stdout = `${header}
Crawling 128 internal links...
✔ 128 ok
✖ 0 broken
✖ 0 redirects to fix`;
  } else if (k.includes('deploy')) {
    stdout = `${header}
Uploading build artifact (aeo-docs-0.1.0.tar.gz)...
  uploading 42 files (1.8 MiB)
  invalidating CDN cache
Deployment live at https://docs.example.invalid`;
  } else if (k.includes('publish') || k.includes('build')) {
    stdout = `${header}
Building release bundle...
  compiling src/cli.ts + src/server/**
  bundling web/dist (assets hashed)
  creating aeo-orchestrator-0.1.0.zip
Artifact ready: dist/aeo-orchestrator-0.1.0.zip (486 KiB)`;
  } else if (k.includes('prepare')) {
    stdout = `${header}
Preparing nightly workspace...
  restoring cached node_modules
  seeding fixtures (12 runs, 4 pipelines)
Workspace ready`;
  } else if (k.includes('report')) {
    stdout = `${header}
Aggregating nightly results...
  scheduler.test.ts   18/18 passed
  store.test.ts       11/11 passed
  api.test.ts          9/9 passed
Report written to artifacts/nightly-report.md`;
  } else {
    stdout = `${header}
starting task "${key}"...
  loading workspace context
  executing step
✓ "${key}" completed successfully`;
  }
  return { stdout, stderr: '', exitCode: 0 };
}

function failLogs(k: string, key: string, header: string): DemoLogs {
  if (k.includes('flaky')) {
    return {
      stdout: `${header}
probing telemetry endpoint...`,
      stderr: `Error: request to telemetry.collect timed out after 2000ms (simulated transient failure)
    at probe (examples/demo-agent.mjs:84:11)
    at async runStep (examples/demo-agent.mjs:41:5)
Exit code: 1`,
      exitCode: 1,
    };
  }
  if (k === 'test' || k.includes('unit')) {
    return {
      stdout: `${header}
running test suite (node --test tests)...
✔ pipeline validates diamond DAG
✔ scheduler respects per-run and global concurrency limits
✖ scheduler keeps waiting tasks stable across ticks
ℹ tests 18
ℹ pass 16
ℹ fail 2`,
      stderr: `AssertionError [ERR_ASSERTION]: expected task "review" to stay in waiting_approval, got "failed"
    at TestContext.<anonymous> (tests/core/scheduler.test.ts:142:5)
  actual: 'failed',
  expected: 'waiting_approval',
  operator: 'strictEqual'
Exit code: 1`,
      exitCode: 1,
    };
  }
  if (k.includes('migrat')) {
    return {
      stdout: `${header}
Acquiring advisory lock...`,
      stderr: `Error: migration 0042 failed: column "budget_json" already exists
    at applyMigration (src/core/store.ts:221:9)
Exit code: 1`,
      exitCode: 1,
    };
  }
  return {
    stdout: `${header}
starting task "${key}"...`,
    stderr: `Error: task "${key}" failed with exit code 1 (simulated failure)
Exit code: 1`,
    exitCode: 1,
  };
}

function runningLogs(k: string, key: string, header: string): DemoLogs {
  let stdout: string;
  if (k === 'test' || k.includes('unit')) {
    stdout = `${header}
running test suite (node --test tests)...
✔ pipeline validates diamond DAG
✔ scheduler respects per-run and global concurrency limits
✔ retries honour exponential backoff
… running test 12/18 (lease recovery)`;
  } else if (k.includes('doc')) {
    stdout = `${header}
Reading README.md and docs/...
  Updated README.md (quickstart + approval flow)
… drafting docs/architecture.md changes`;
  } else if (k.includes('implement')) {
    stdout = `${header}
Applying planned changes...
  M src/core/scheduler.ts (+18 -2)
… patching tests/core/scheduler.test.ts`;
  } else {
    stdout = `${header}
starting task "${key}"...
… still running`;
  }
  return { stdout, stderr: '', exitCode: null };
}

function cancelledLogs(k: string, key: string, header: string): DemoLogs {
  let stdout: string;
  if (k.includes('implement')) {
    stdout = `${header}
Applying planned changes...
  M src/core/scheduler.ts (+22 -4)
  M src/core/store.ts (+9 -1)
… applying patch 3/12
received SIGTERM — stopping gracefully`;
  } else {
    stdout = `${header}
starting task "${key}"...
… interrupted
received SIGTERM — stopping gracefully`;
  }
  return { stdout, stderr: '', exitCode: null };
}

export function demoLogs(key: string, attemptNo: number, outcome: DemoOutcome): DemoLogs {
  const k = key.toLowerCase();
  const header = `[demo-agent] step=${key} (attempt ${attemptNo})`;
  if (outcome === 'running') return runningLogs(k, key, header);
  if (outcome === 'cancelled') return cancelledLogs(k, key, header);
  if (outcome === 'timeout') {
    return {
      stdout: `${header}\nstarting task "${key}"...\n… still executing after 15s timeout window`,
      stderr: `Error: task "${key}" timed out after 15000ms and was terminated\nExit code: 124`,
      exitCode: 124,
    };
  }
  if (outcome === 'fail') return failLogs(k, key, header);
  return successLogs(k, key, header);
}
