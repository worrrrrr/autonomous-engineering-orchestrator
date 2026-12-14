import type { PipelineDefinition } from './types';

export interface PipelineTemplate {
  id: string;
  label: string;
  description: string;
  pipeline: PipelineDefinition;
}

/**
 * Mirrors examples/engineering-pipeline.json exactly (the default sample pipeline referenced by
 * docs/contracts.md). Keep this constant in sync with that file.
 */
const engineeringPipeline: PipelineDefinition = {
  name: 'autonomous-engineering-demo',
  version: '1.0',
  description:
    'End-to-end demo pipeline: plan, implement, test and document a small module, then require human approval before review.',
  concurrency: 2,
  budget: {
    maxDurationMs: 120000,
    maxTaskAttempts: 20,
  },
  metadata: {
    notes:
      'Deterministic demo pipeline for AEO. Commands run through the ShellAdapter allowlist (node) with no shell. Artifacts are written under ./workspace/aeo-demo relative to the workspace root. The review task is approval-gated: inspect the artifacts, approve with `aeo approve <approval-id>`, and the scheduler finishes the run.',
    owner: 'aeo-demo',
    tags: ['demo', 'engineering', 'approval-gate'],
  },
  tasks: [
    {
      key: 'plan',
      name: 'Plan the work',
      description: 'Analyze requirements and write workspace/aeo-demo/PLAN.md.',
      command: {
        command: 'node',
        args: ['examples/demo-agent.mjs', 'plan'],
        cwd: '.',
        env: {},
      },
      maxAttempts: 1,
      backoffMs: 250,
      timeoutMs: 30000,
    },
    {
      key: 'implement',
      name: 'Implement module',
      description: 'Create the todo-list module under workspace/aeo-demo/app/todo.mjs.',
      command: {
        command: 'node',
        args: ['examples/demo-agent.mjs', 'implement'],
        cwd: '.',
        env: {},
      },
      dependsOn: ['plan'],
      maxAttempts: 2,
      backoffMs: 250,
      timeoutMs: 30000,
    },
    {
      key: 'test',
      name: 'Run tests',
      description: 'Run built-in assertions against the module and write test-report.md.',
      command: {
        command: 'node',
        args: ['examples/demo-agent.mjs', 'test'],
        cwd: '.',
        env: {},
      },
      dependsOn: ['implement'],
      maxAttempts: 1,
      backoffMs: 250,
      timeoutMs: 30000,
    },
    {
      key: 'docs',
      name: 'Write documentation',
      description: 'Document the module public API in workspace/aeo-demo/DOCS.md.',
      command: {
        command: 'node',
        args: ['examples/demo-agent.mjs', 'docs'],
        cwd: '.',
        env: {},
      },
      dependsOn: ['implement'],
      maxAttempts: 1,
      backoffMs: 250,
      timeoutMs: 30000,
    },
    {
      key: 'review',
      name: 'Review deliverables',
      description: 'Verify artifacts, re-run checks and write REVIEW.md. Requires operator approval first.',
      command: {
        command: 'node',
        args: ['examples/demo-agent.mjs', 'review'],
        cwd: '.',
        env: {},
      },
      dependsOn: ['test', 'docs'],
      approvalRequired: true,
      maxAttempts: 1,
      backoffMs: 250,
      timeoutMs: 30000,
    },
  ],
};

const minimalHello: PipelineDefinition = {
  name: 'minimal-hello',
  description: 'A single task that prints a greeting and exits.',
  concurrency: 1,
  tasks: [
    {
      key: 'hello',
      name: 'Say hello',
      command: { command: 'node', args: ['-e', "console.log('Hello from AEO')"], cwd: '.' },
      timeoutMs: 30000,
    },
  ],
};

const failureRetryDemo: PipelineDefinition = {
  name: 'failure-retry-demo',
  description:
    'A flaky task that fails on the first attempt, retries with backoff, then succeeds; a dependent verify task runs afterwards. The task writes .aeo-demo-flaky in the workspace so attempt 1 fails once (delete the file to replay).',
  concurrency: 2,
  tasks: [
    {
      key: 'flaky',
      name: 'Flaky check',
      description: 'Fails on the first attempt, succeeds on the next.',
      command: {
        command: 'node',
        args: [
          '-e',
          "const fs=require('node:fs');const f='.aeo-demo-flaky';let n=0;try{n=Number(fs.readFileSync(f,'utf8'))||0}catch{};if(!n){fs.writeFileSync(f,'1');console.error('flaky check failed on attempt 1 (simulated transient error)');process.exit(1)}console.log('flaky check passed on attempt '+(n+1));",
        ],
        cwd: '.',
      },
      maxAttempts: 3,
      backoffMs: 500,
      timeoutMs: 15000,
    },
    {
      key: 'verify',
      name: 'Verify output',
      description: 'Runs only after the flaky check succeeds.',
      dependsOn: ['flaky'],
      command: {
        command: 'node',
        args: ['-e', "console.log('verification passed: flaky check is green');"],
        cwd: '.',
      },
      timeoutMs: 15000,
    },
  ],
};

export const PIPELINE_TEMPLATES: PipelineTemplate[] = [
  {
    id: 'engineering',
    label: 'Engineering pipeline',
    description: 'plan → implement → test + docs → review (approval required) — mirrors examples/engineering-pipeline.json',
    pipeline: engineeringPipeline,
  },
  {
    id: 'minimal',
    label: 'Minimal hello',
    description: 'One tiny node -e task — handy for a first smoke run',
    pipeline: minimalHello,
  },
  {
    id: 'failure',
    label: 'Failure + retry demo',
    description: 'Flaky task retries with backoff, then a dependent task verifies',
    pipeline: failureRetryDemo,
  },
];

export function getTemplate(id: string): PipelineTemplate {
  return PIPELINE_TEMPLATES.find((t) => t.id === id) ?? PIPELINE_TEMPLATES[0]!;
}

export function templateJson(id: string): string {
  return JSON.stringify(getTemplate(id).pipeline, null, 2);
}

export const DEFAULT_PIPELINE_JSON = templateJson('engineering');
