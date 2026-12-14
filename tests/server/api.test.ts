import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../../src/server/app.ts';
import type { StartedServer } from '../../src/server/app.ts';
import type { RunDetail } from '../../src/shared/types.ts';

const KEYS = [
  { id: 'admin-1', name: 'Admin', role: 'admin', key: 'aeo_admin_test_admin_0001' },
  { id: 'operator-1', name: 'Operator', role: 'operator', key: 'aeo_operator_test_operator_0002' },
  { id: 'viewer-1', name: 'Viewer', role: 'viewer', key: 'aeo_viewer_test_viewer_0003' },
];

const ADMIN = KEYS[0]!.key;
const OPERATOR = KEYS[1]!.key;
const VIEWER = KEYS[2]!.key;

interface Fixture {
  dir: string;
  dataDir: string;
  workspaceRoot: string;
  webDir: string;
  started: StartedServer;
  url: string;
  close: () => Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  fn: () => Promise<T | false | null | undefined>,
  timeoutMs = 12_000,
  intervalMs = 80,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition');
    await sleep(intervalMs);
  }
}

async function makeFixture(
  overrides: {
    rateLimitPerMin?: number;
    corsOrigin?: string;
    webDir?: string | null;
  } = {},
): Promise<Fixture> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aeo-api-'));
  const dataDir = path.join(dir, 'data');
  const workspaceRoot = path.join(dir, 'workspace');
  const webDir = path.join(dir, 'web');
  await mkdir(workspaceRoot, { recursive: true });
  await mkdir(path.join(webDir, 'assets'), { recursive: true });
  await writeFile(
    path.join(webDir, 'index.html'),
    '<!doctype html><html><body><div id="app">AEO dashboard</div></body></html>',
  );
  await writeFile(path.join(webDir, 'assets', 'app.js'), 'console.log("asset-loaded");\n');

  const env: NodeJS.ProcessEnv = {
    AEO_API_KEYS: JSON.stringify(KEYS),
  };
  if (overrides.corsOrigin) env.AEO_CORS_ORIGIN = overrides.corsOrigin;

  const effectiveWebDir = overrides.webDir === null ? path.join(dir, 'missing-web') : (overrides.webDir ?? webDir);
  const started = await startServer({
    dataDir,
    workspaceRoot,
    webDir: effectiveWebDir,
    host: '127.0.0.1',
    port: 0,
    env,
    rateLimitPerMin: overrides.rateLimitPerMin ?? 1000,
    logger: 'silent',
  });
  const fixture: Fixture = {
    dir,
    dataDir,
    workspaceRoot,
    webDir,
    started,
    url: started.url,
    close: async () => {
      await started.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
  return fixture;
}

interface JsonResponse {
  status: number;
  headers: Headers;
  body: any;
  text: string;
}

async function request(
  url: string,
  options: { method?: string; token?: string; body?: unknown; rawBody?: string; headers?: Record<string, string> } = {},
): Promise<JsonResponse> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body: string | undefined;
  if (options.rawBody !== undefined) {
    body = options.rawBody;
    headers['Content-Type'] ??= 'application/json';
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers['Content-Type'] ??= 'application/json';
  }
  const res = await fetch(url, { method: options.method ?? 'GET', headers, body });
  const text = await res.text();
  let parsed: any = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  return { status: res.status, headers: res.headers, body: parsed, text };
}

function runPipeline(name: string, withApproval = false): unknown {
  if (withApproval) {
    return {
      name,
      tasks: [
        {
          key: 'gated',
          name: 'Gated Task',
          command: { command: 'node', args: ['-e', 'console.log("approved-ok")'] },
          approvalRequired: true,
        },
      ],
    };
  }
  return {
    name,
    tasks: [
      {
        key: 'a',
        name: 'Task A',
        command: { command: 'node', args: ['-e', 'console.log("hello-a")'] },
      },
      {
        key: 'b',
        name: 'Task B',
        dependsOn: ['a'],
        command: { command: 'node', args: ['-e', 'console.log("hello-b")'] },
      },
    ],
  };
}

test('health, auth, RBAC, /api/me, metrics and security headers', async () => {
  const fx = await makeFixture();
  try {
    const health = await request(`${fx.url}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(health.body, { status: 'ok' });
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(health.headers.get('x-frame-options'), 'DENY');
    assert.equal(health.headers.get('referrer-policy'), 'no-referrer');
    assert.ok(health.headers.get('x-request-id'));

    const ready = await request(`${fx.url}/readyz`);
    assert.equal(ready.status, 200);
    assert.deepEqual(ready.body, { status: 'ready' });

    const noAuth = await request(`${fx.url}/api/runs`);
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.body.error.code, 'UNAUTHORIZED');

    const badAuth = await request(`${fx.url}/api/runs`, { token: 'aeo_wrong_token' });
    assert.equal(badAuth.status, 401);

    const viewerGet = await request(`${fx.url}/api/runs`, { token: VIEWER });
    assert.equal(viewerGet.status, 200);
    assert.deepEqual(viewerGet.body.runs, []);

    const viewerPost = await request(`${fx.url}/api/runs`, {
      method: 'POST',
      token: VIEWER,
      body: { pipeline: runPipeline('viewer-should-fail') },
    });
    assert.equal(viewerPost.status, 403);
    assert.equal(viewerPost.body.error.code, 'FORBIDDEN');

    const me = await request(`${fx.url}/api/me`, { token: OPERATOR });
    assert.equal(me.status, 200);
    assert.deepEqual(me.body, { name: 'Operator', role: 'operator', id: 'operator-1' });

    const auditViewer = await request(`${fx.url}/api/audit`, { token: VIEWER });
    assert.equal(auditViewer.status, 403);
    const auditOperator = await request(`${fx.url}/api/audit`, { token: OPERATOR });
    assert.equal(auditOperator.status, 403);
    const auditAdmin = await request(`${fx.url}/api/audit`, { token: ADMIN });
    assert.equal(auditAdmin.status, 200);
    assert.ok(Array.isArray(auditAdmin.body.events));
    assert.equal(typeof auditAdmin.body.total, 'number');

    const verifyAdmin = await request(`${fx.url}/api/audit/verify`, { token: ADMIN });
    assert.equal(verifyAdmin.status, 200);
    assert.equal(verifyAdmin.body.valid, true);
    assert.equal(verifyAdmin.body.count, 0);

    const metricsNoAuth = await request(`${fx.url}/metrics`);
    assert.equal(metricsNoAuth.status, 401);

    const metrics = await request(`${fx.url}/metrics`, { token: VIEWER });
    assert.equal(metrics.status, 200);
    assert.match(metrics.headers.get('content-type') ?? '', /^text\/plain; version=0\.0\.4; charset=utf-8/);
    for (const metricName of [
      'aeo_runs_by_status',
      'aeo_tasks_by_status',
      'aeo_attempts_total',
      'aeo_http_requests_total',
      'aeo_tasks_in_flight',
      '# HELP',
      '# TYPE',
    ]) {
      assert.ok(metrics.text.includes(metricName), `metrics missing ${metricName}`);
    }
  } finally {
    await fx.close();
  }
});

test('create run, idempotent replay, execution, detail, events and attempts', async () => {
  const fx = await makeFixture();
  try {
    const created = await request(`${fx.url}/api/runs`, {
      method: 'POST',
      token: OPERATOR,
      headers: { 'Idempotency-Key': 'idem-api-test-1' },
      body: { pipeline: runPipeline('api-smoke') },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.replayed, false);
    assert.equal(created.body.run.status, 'running');
    const runId = created.body.run.id as string;
    assert.ok(runId);

    const replay = await request(`${fx.url}/api/runs`, {
      method: 'POST',
      token: OPERATOR,
      headers: { 'Idempotency-Key': 'idem-api-test-1' },
      body: { pipeline: runPipeline('api-smoke') },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.replayed, true);
    assert.equal(replay.body.run.id, runId);

    const detail = await waitFor(async () => {
      const res = await request(`${fx.url}/api/runs/${runId}`, { token: VIEWER });
      if (res.status !== 200) return false;
      return res.body.run.status === 'succeeded' ? (res.body as RunDetail) : false;
    });

    assert.equal(detail.tasks.length, 2);
    assert.deepEqual(detail.tasks.map((t: RunDetail['tasks'][number]) => t.key).sort(), ['a', 'b']);
    assert.ok(detail.tasks.every((t: RunDetail['tasks'][number]) => t.status === 'succeeded'));
    assert.equal(detail.attempts.length, 2);
    assert.ok(detail.attempts.some((a: RunDetail['attempts'][number]) => a.stdout.includes('hello-a')));
    assert.ok(detail.attempts.some((a: RunDetail['attempts'][number]) => a.stdout.includes('hello-b')));
    assert.ok(Array.isArray(detail.approvals));

    const runs = await request(`${fx.url}/api/runs`, { token: VIEWER });
    assert.equal(runs.body.runs.filter((r: { id: string }) => r.id === runId).length, 1);

    const events = await request(`${fx.url}/api/runs/${runId}/events?after=0&limit=500`, {
      token: VIEWER,
    });
    assert.equal(events.status, 200);
    assert.ok(events.body.events.some((e: { type: string }) => e.type === 'run.created'));
    assert.ok(events.body.events.some((e: { type: string }) => e.type === 'task.succeeded'));

    const taskB = detail.tasks.find((t) => t.key === 'b')!;
    const attempts = await request(
      `${fx.url}/api/runs/${runId}/tasks/${encodeURIComponent(taskB.id)}/attempts`,
      { token: VIEWER },
    );
    assert.equal(attempts.status, 200);
    assert.equal(attempts.body.attempts.length, 1);
    assert.ok(attempts.body.attempts[0].stdout.includes('hello-b'));

    const missingTask = await request(`${fx.url}/api/runs/${runId}/tasks/not-a-task/attempts`, {
      token: VIEWER,
    });
    assert.equal(missingTask.status, 404);

    const audit = await request(`${fx.url}/api/audit`, { token: ADMIN });
    assert.equal(audit.status, 200);
    assert.ok(audit.body.total >= 2);
    const runCreatedAudit = audit.body.events.find(
      (e: { action: string; entityId: string }) =>
        e.action === 'run.created' && e.entityId === runId,
    );
    assert.ok(runCreatedAudit);
    assert.equal(runCreatedAudit.actor, 'key:operator-1 (Operator)');

    const verify = await request(`${fx.url}/api/audit/verify`, { token: ADMIN });
    assert.equal(verify.status, 200);
    assert.equal(verify.body.valid, true);
  } finally {
    await fx.close();
  }
});

test('approval flow: wait, list, approve -> succeeded; reject -> failed', async () => {
  const fx = await makeFixture();
  try {
    const created = await request(`${fx.url}/api/runs`, {
      method: 'POST',
      token: OPERATOR,
      body: { pipeline: runPipeline('approval-flow', true) },
    });
    assert.equal(created.status, 201);
    const runId = created.body.run.id as string;

    const waiting = await waitFor(async () => {
      const res = await request(`${fx.url}/api/runs/${runId}`, { token: VIEWER });
      return res.body.run.status === 'waiting_approval' ? (res.body as RunDetail) : false;
    });
    const pending = waiting.approvals.find((a: RunDetail['approvals'][number]) => a.status === 'pending');
    assert.ok(pending, 'expected a pending approval');

    const pendingList = await request(
      `${fx.url}/api/approvals?status=pending&runId=${encodeURIComponent(runId)}`,
      { token: VIEWER },
    );
    assert.equal(pendingList.status, 200);
    assert.ok(pendingList.body.approvals.some((a: { id: string }) => a.id === pending.id));

    const viewerApprove = await request(`${fx.url}/api/approvals/${pending.id}/approve`, {
      method: 'POST',
      token: VIEWER,
      body: {},
    });
    assert.equal(viewerApprove.status, 403);

    const approved = await request(`${fx.url}/api/approvals/${pending.id}/approve`, {
      method: 'POST',
      token: OPERATOR,
      body: { note: 'looks good' },
    });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.approval.status, 'approved');
    assert.equal(approved.body.run.id, runId);

    const again = await request(`${fx.url}/api/approvals/${pending.id}/approve`, {
      method: 'POST',
      token: OPERATOR,
      body: {},
    });
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, 'CONFLICT');

    const succeeded = await waitFor(async () => {
      const res = await request(`${fx.url}/api/runs/${runId}`, { token: VIEWER });
      return res.body.run.status === 'succeeded' ? (res.body as RunDetail) : false;
    });
    const gated = succeeded.tasks[0]!;
    assert.equal(gated.status, 'succeeded');
    assert.ok(gated.approvedAt);
    assert.ok(succeeded.attempts.some((a: RunDetail['attempts'][number]) => a.stdout.includes('approved-ok')));

    // Rejection path
    const created2 = await request(`${fx.url}/api/runs`, {
      method: 'POST',
      token: OPERATOR,
      body: { pipeline: runPipeline('approval-reject', true) },
    });
    const runId2 = created2.body.run.id as string;
    const waiting2 = await waitFor(async () => {
      const res = await request(`${fx.url}/api/runs/${runId2}`, { token: VIEWER });
      return res.body.run.status === 'waiting_approval' ? (res.body as RunDetail) : false;
    });
    const pending2 = waiting2.approvals.find((a: RunDetail['approvals'][number]) => a.status === 'pending')!;
    const rejected = await request(`${fx.url}/api/approvals/${pending2.id}/reject`, {
      method: 'POST',
      token: OPERATOR,
      body: { note: 'not now' },
    });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.body.approval.status, 'rejected');
    assert.equal(rejected.body.run.status, 'failed');

    const failedDetail = await request(`${fx.url}/api/runs/${runId2}`, { token: VIEWER });
    assert.equal(failedDetail.body.run.status, 'failed');
    assert.ok(failedDetail.body.tasks.some((t: { status: string }) => t.status === 'failed'));

    const missingApproval = await request(`${fx.url}/api/approvals/nope/approve`, {
      method: 'POST',
      token: OPERATOR,
      body: {},
    });
    assert.equal(missingApproval.status, 404);
  } finally {
    await fx.close();
  }
});

test('cancel a running run and conflict on second cancel', async () => {
  const fx = await makeFixture();
  try {
    const created = await request(`${fx.url}/api/runs`, {
      method: 'POST',
      token: OPERATOR,
      body: {
        pipeline: {
          name: 'cancel-flow',
          tasks: [
            {
              key: 'slow',
              command: { command: 'node', args: ['-e', 'setTimeout(() => {}, 10000)'] },
            },
          ],
        },
      },
    });
    assert.equal(created.status, 201);
    const runId = created.body.run.id as string;

    await waitFor(
      async () => {
        const res = await request(`${fx.url}/api/runs/${runId}`, { token: VIEWER });
        return res.body.tasks.some((t: { status: string }) => t.status === 'running');
      },
      5000,
    );

    const viewerCancel = await request(`${fx.url}/api/runs/${runId}/cancel`, {
      method: 'POST',
      token: VIEWER,
    });
    assert.equal(viewerCancel.status, 403);

    const cancelled = await request(`${fx.url}/api/runs/${runId}/cancel`, {
      method: 'POST',
      token: OPERATOR,
    });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.run.status, 'cancelled');

    const second = await request(`${fx.url}/api/runs/${runId}/cancel`, {
      method: 'POST',
      token: OPERATOR,
    });
    assert.equal(second.status, 409);

    const detail = await request(`${fx.url}/api/runs/${runId}`, { token: VIEWER });
    assert.equal(detail.body.run.status, 'cancelled');
  } finally {
    await fx.close();
  }
});

test('400 malformed JSON, 413 oversized body, 404 unknown API, validation, request IDs', async () => {
  const fx = await makeFixture();
  try {
    const malformed = await request(`${fx.url}/api/runs`, {
      method: 'POST',
      token: OPERATOR,
      rawBody: '{not-json',
    });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.body.error.code, 'INVALID_JSON');

    const huge = JSON.stringify({
      pipeline: { name: 'too-big', tasks: [] },
      pad: 'x'.repeat(1024 * 1024 + 200),
    });
    const tooLarge = await request(`${fx.url}/api/runs`, {
      method: 'POST',
      token: OPERATOR,
      rawBody: huge,
    });
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.body.error.code, 'PAYLOAD_TOO_LARGE');

    const unknown = await request(`${fx.url}/api/does-not-exist`, { token: ADMIN });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error.code, 'NOT_FOUND');

    const invalidBody = await request(`${fx.url}/api/runs`, {
      method: 'POST',
      token: OPERATOR,
      body: { pipeline: { name: 'x', tasks: [] }, extra: true },
    });
    assert.equal(invalidBody.status, 400);
    assert.equal(invalidBody.body.error.code, 'VALIDATION_ERROR');

    const badStatus = await request(`${fx.url}/api/runs?status=bogus`, { token: VIEWER });
    assert.equal(badStatus.status, 400);

    const echo = await request(`${fx.url}/healthz`, { headers: { 'X-Request-Id': 'req-echo-123' } });
    assert.equal(echo.headers.get('x-request-id'), 'req-echo-123');
    const generated = await request(`${fx.url}/healthz`);
    assert.ok((generated.headers.get('x-request-id') ?? '').length > 10);
  } finally {
    await fx.close();
  }
});

test('rate limit returns 429 with Retry-After and health endpoints are exempt', async () => {
  const fx = await makeFixture({ rateLimitPerMin: 2 });
  try {
    for (let i = 0; i < 4; i += 1) {
      const health = await request(`${fx.url}/healthz`);
      assert.equal(health.status, 200);
    }
    const first = await request(`${fx.url}/api/me`, { token: VIEWER });
    assert.equal(first.status, 200);
    const second = await request(`${fx.url}/api/me`, { token: VIEWER });
    assert.equal(second.status, 200);
    const third = await request(`${fx.url}/api/me`, { token: VIEWER });
    assert.equal(third.status, 429);
    assert.equal(third.body.error.code, 'RATE_LIMITED');
    const retryAfter = third.headers.get('retry-after');
    assert.ok(retryAfter && Number(retryAfter) >= 1);

    // Other keys have independent buckets.
    const admin = await request(`${fx.url}/api/me`, { token: ADMIN });
    assert.equal(admin.status, 200);
  } finally {
    await fx.close();
  }
});

test('static SPA serving, CSP, traversal protection, missing webDir and CORS', async () => {
  const fx = await makeFixture();
  try {
    const index = await request(`${fx.url}/`);
    assert.equal(index.status, 200);
    assert.match(index.headers.get('content-type') ?? '', /^text\/html/);
    assert.match(index.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    assert.match(index.headers.get('content-security-policy') ?? '', /script-src 'self'/);
    assert.ok(index.text.includes('AEO dashboard'));
    assert.equal(index.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(index.headers.get('x-frame-options'), 'DENY');
    assert.equal(index.headers.get('referrer-policy'), 'no-referrer');

    const asset = await request(`${fx.url}/assets/app.js`);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type') ?? '', /javascript/);
    assert.ok(asset.text.includes('asset-loaded'));

    const spaRoute = await request(`${fx.url}/runs/some/deep/route`);
    assert.equal(spaRoute.status, 200);
    assert.ok(spaRoute.text.includes('AEO dashboard'));

    const traversal = await request(`${fx.url}/..%2f..%2fpackage.json`);
    assert.ok(traversal.status === 404 || traversal.status === 200);
    assert.ok(!traversal.text.includes('"aeo-orchestrator"'), 'must not expose repository package.json');
    const traversal2 = await request(`${fx.url}/%2e%2e%2f%2e%2e%2fpackage.json`);
    assert.ok(!traversal2.text.includes('"aeo-orchestrator"'));
  } finally {
    await fx.close();
  }

  const missing = await makeFixture({ webDir: null });
  try {
    const root = await request(`${missing.url}/`);
    assert.equal(root.status, 404);
    assert.equal(root.body.error.code, 'NOT_FOUND');
    assert.match(root.body.error.message, /build|AEO_WEB_DIR/i);
    const health = await request(`${missing.url}/healthz`);
    assert.equal(health.status, 200);
  } finally {
    await missing.close();
  }

  const cors = await makeFixture({ corsOrigin: 'https://dashboard.example' });
  try {
    const preflight = await request(`${cors.url}/api/runs`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://dashboard.example',
        'Access-Control-Request-Method': 'POST',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://dashboard.example');
    const other = await request(`${cors.url}/api/runs`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(other.headers.get('access-control-allow-origin'), null);
  } finally {
    await cors.close();
  }
});

test('SSE replay and live stream flush frames and close on terminal run', async () => {
  const fx = await makeFixture();
  try {
    // Unauthenticated SSE gets 401.
    const unauth = await request(`${fx.url}/api/runs/nope/stream`);
    assert.equal(unauth.status, 401);

    const created = await request(`${fx.url}/api/runs`, {
      method: 'POST',
      token: OPERATOR,
      body: { pipeline: runPipeline('sse-flow') },
    });
    const runId = created.body.run.id as string;
    await waitFor(async () => {
      const res = await request(`${fx.url}/api/runs/${runId}`, { token: VIEWER });
      return res.body.run.status === 'succeeded';
    });

    // Replay via ?token= (EventSource-friendly), stream should close itself.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(
        `${fx.url}/api/runs/${encodeURIComponent(runId)}/stream?after=0&token=${encodeURIComponent(VIEWER)}`,
        { signal: controller.signal },
      );
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/);
      const text = await res.text();
      assert.ok(text.includes('event: run.created'));
      assert.ok(text.includes('event: run.completed'));
      assert.ok(text.includes('data: {'));
      const frameLines = text.split('\n').filter((l) => l.startsWith('data: '));
      assert.ok(frameLines.length >= 2);
      const firstData = JSON.parse(frameLines[0]!.slice('data: '.length));
      assert.equal(typeof firstData.seq, 'number');
      assert.equal(firstData.runId, runId);
    } finally {
      clearTimeout(timer);
    }

    // Live stream on a fresh run with Authorization header.
    const createdLive = await request(`${fx.url}/api/runs`, {
      method: 'POST',
      token: OPERATOR,
      body: {
        pipeline: {
          name: 'sse-live',
          tasks: [
            {
              key: 'slow',
              command: {
                command: 'node',
                args: ['-e', 'setTimeout(() => console.log("live-done"), 300)'],
              },
            },
          ],
        },
      },
    });
    const liveId = createdLive.body.run.id as string;
    const liveController = new AbortController();
    const liveTimer = setTimeout(() => liveController.abort(), 10_000);
    try {
      const res = await fetch(
        `${fx.url}/api/runs/${encodeURIComponent(liveId)}/stream?after=0`,
        { headers: { Authorization: `Bearer ${VIEWER}` }, signal: liveController.signal },
      );
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.ok(text.includes('event: run.created'));
      assert.ok(text.includes('event: run.completed'));
    } finally {
      clearTimeout(liveTimer);
    }
  } finally {
    await fx.close();
  }
});
