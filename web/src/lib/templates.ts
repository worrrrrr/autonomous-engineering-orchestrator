import type { PipelineDefinition } from './types';

export interface PipelineTemplate {
  id: string;
  label: string;
  description: string;
  pipeline: PipelineDefinition;
}

const engineeringPipeline: PipelineDefinition = {
  name: 'engineering-pipeline',
  version: '1',
  description:
    'Plan, implement, test, document, and review a change, with a human approval gate before the final review.',
  concurrency: 2,
  budget: {
    maxDurationMs: 300000,
    maxTaskAttempts: 12,
  },
  tasks: [
    {
      key: 'plan',
      name: 'Planning',
      description: 'Break the goal into a concrete implementation plan.',
      command: { command: 'node', args: ['examples/demo-agent.mjs', 'plan'], cwd: '.' },
      timeoutMs: 30000,
    },
    {
      key: 'implement',
      name: 'Implementation',
      description: 'Write the code changes described by the plan.',
      dependsOn: ['plan'],
      command: { command: 'node', args: ['examples/demo-agent.mjs', 'implement'], cwd: '.' },
      maxAttempts: 2,
      backoffMs: 500,
      timeoutMs: 60000,
    },
    {
      key: 'test',
      name: 'Tests',
      description: 'Run the test suite and report results.',
      dependsOn: ['implement'],
      command: { command: 'node', args: ['examples/demo-agent.mjs', 'test'], cwd: '.' },
      maxAttempts: 2,
      backoffMs: 500,
      timeoutMs: 60000,
    },
    {
      key: 'docs',
      name: 'Documentation',
      description: 'Update README and docs for the change.',
      dependsOn: ['implement'],
      command: { command: 'node', args: ['examples/demo-agent.mjs', 'docs'], cwd: '.' },
      timeoutMs: 30000,
    },
    {
      key: 'review',
      name: 'Release review',
      description: 'Human approval gate before publishing the change.',
      dependsOn: ['test', 'docs'],
      approvalRequired: true,
      command: { command: 'node', args: ['examples/demo-agent.mjs', 'review'], cwd: '.' },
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
      command: { command: 'node', args: ['examples/demo-agent.mjs', 'hello'], cwd: '.' },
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
    description: 'plan → implement → test + docs → review (approval required)',
    pipeline: engineeringPipeline,
  },
  {
    id: 'minimal',
    label: 'Minimal hello',
    description: 'One tiny task — handy for a first smoke run',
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
