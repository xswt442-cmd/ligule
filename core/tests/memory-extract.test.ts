import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { createDurableEngine } from '../dist/durable/engine.js';
import type { DurableClock } from '../dist/durable/types.js';
import { createConfig } from '../dist/kernel/config.js';
import { memoryConfigOf, parseMemoryConfig } from '../dist/memory/config.js';
import { createMemoryService } from '../dist/memory/service.js';
import { createDefaultModelService } from '../dist/runtime/default-providers.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';
import type { SessionEvent } from '../dist/session/event-types.js';

const TEST_KEY_ENV = 'LIGULE_TEST_MEMORY_KEY';

function fakeClock(initial = 1_000_000) {
  let nowMs = initial;
  const clock: DurableClock = {
    now: () => nowMs,
    setTimer: () => 0,
    clearTimer: () => {},
  };
  return {
    clock,
    advance(ms: number) {
      nowMs += ms;
    },
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

test('memory.enabled defaults to false and project layer cannot enable it', () => {
  assert.equal(parseMemoryConfig(undefined).enabled, false);
  const blocked = createConfig({
    user: {},
    project: { memory: { enabled: true } },
  });
  assert.equal(memoryConfigOf(blocked).enabled, false);

  const allowed = createConfig({
    user: { memory: { enabled: true, idleDelayMs: 5000 } },
    project: { memory: { enabled: true } },
  });
  assert.equal(memoryConfigOf(allowed).enabled, true);

  const narrowed = createConfig({
    user: { memory: { enabled: true } },
    project: { memory: { enabled: false } },
  });
  assert.equal(memoryConfigOf(narrowed).enabled, false);
});

test('memory Phase 1 extracts via Durable idle delay, redacts secrets, ignores subagent/ephemeral, and retries on failure', async () => {
  const prevKey = process.env[TEST_KEY_ENV];
  process.env[TEST_KEY_ENV] = 'sk-memory-test';
  const scratch = join(process.cwd(), 'testplace', 'tmp');
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, 'mem-extract-'));
  const db = openSqliteDatabase({ path: join(dir, 'state.sqlite') });
  let mode: 'fail' | 'ok' = 'ok';
  let hits = 0;
  const server = createServer(async (req, res) => {
    await readBody(req);
    hits += 1;
    if (mode === 'fail') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'boom' }));
      return;
    }
    const fakeOpenAi = ['sk', 'proj', '9999999999999999'].join('-');
    const fakeGithub = ['ghp', '1234567890abcdefghijklmnop'].join('_');
    const fakePem = `${['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join(' ')}\nabc\n${['-----END', 'RSA', 'PRIVATE KEY-----'].join(' ')}`;
    const payload = JSON.stringify({
      status: 'memory',
      rawMemory: `Use pnpm run build. Key was ${fakeOpenAi} and ${fakeGithub}`,
      rolloutSummary: `Built project; leaked ${fakePem}`,
      slug: 'build-rule',
      scope: 'workspace',
    });
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: payload }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 15 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
    const clock = fakeClock();
    const durable = createDurableEngine({ db, clock: clock.clock, migrate: false });
    const port = (server.address() as AddressInfo).port;
    const modelConfig = createConfig({
      user: {
        model: {
          services: [{
            id: 'mem-svc',
            name: 'Memory Service',
            api: 'chat-completions',
            baseURL: `http://127.0.0.1:${port}/v1`,
            apiKeyEnv: TEST_KEY_ENV,
            models: ['mem-model'],
          }],
          routing: {
            primary: { provider: 'mem-svc', model: 'mem-model' },
            memory: { provider: 'mem-svc', model: 'mem-model' },
          },
        },
        memory: { enabled: true, idleDelayMs: 5_000, extractBatchLimit: 4 },
      },
    });
    const modelService = createDefaultModelService();

    const events: SessionEvent[] = [
      { seq: 0, kind: 'user', text: 'How do we build?' },
      { seq: 1, kind: 'assistant', text: 'Run pnpm run build.' },
      { seq: 2, kind: 'turn', ignorable: true, status: 'completed' },
    ];

    // Disabled by default -> zero durable tasks and zero HTTP requests.
    const disabledService = createMemoryService({ config: parseMemoryConfig(undefined), sqlite: db, durable });
    assert.equal(disabledService.enabled, false);
    assert.equal(disabledService.scheduleExtraction({ sessionId: 's-off', workspaceIdentity: 'ws-1', events }), null);
    assert.equal(await disabledService.runDueExtractions({ readEvents: async () => events, isSessionActive: () => false }), 0);
    assert.equal(hits, 0);

    // Enabled service ignores subagent and ephemeral sessions.
    const service = createMemoryService({
      config: memoryConfigOf(modelConfig),
      sqlite: db,
      durable,
      resolveProvider: () => modelService.resolveRoleProvider(modelConfig, 'memory'),
    });
    assert.equal(service.scheduleExtraction({ sessionId: 's-sub', workspaceIdentity: 'ws-1', events, isSubagent: true }), null);
    assert.equal(service.scheduleExtraction({ sessionId: 's-eph', workspaceIdentity: 'ws-1', events, ephemeral: true }), null);

    // Root session schedules idempotent sleeping task.
    const task1 = service.scheduleExtraction({ sessionId: 's-root', workspaceIdentity: 'ws-1', events });
    const task2 = service.scheduleExtraction({ sessionId: 's-root', workspaceIdentity: 'ws-1', events });
    assert.ok(task1 && task2);
    assert.equal(task1.id, task2.id, 'duplicate scheduling must deduplicate');
    assert.equal(task1.status, 'sleeping');

    // Before idle delay expires, nothing runs.
    clock.advance(2_000);
    assert.equal(await service.runDueExtractions({ readEvents: async () => events, isSessionActive: () => false }), 0);
    assert.equal(hits, 0);

    // After idle delay, extraction runs and redacts secrets before SQLite insert.
    clock.advance(4_000);
    const recordedUsages: { purpose?: string }[] = [];
    const processed = await service.runDueExtractions({
      readEvents: async () => events,
      isSessionActive: () => false,
      onUsage: (_sid, usage) => { recordedUsages.push(usage); },
    });
    assert.equal(processed, 1);
    assert.equal(hits, 1);
    assert.equal(recordedUsages[0]?.purpose, 'memory');

    const rows = service.queryExtractions({ workspaceIdentity: 'ws-1' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'succeeded');
    assert.equal(rows[0].rawMemory?.includes('sk-proj-'), false);
    assert.equal(rows[0].rawMemory?.includes('ghp_1234'), false);
    assert.equal(rows[0].rolloutSummary?.includes('PRIVATE KEY'), false);
    assert.match(rows[0].rawMemory ?? '', /\[REDACTED:api_key\]/);
    assert.match(rows[0].rolloutSummary ?? '', /\[REDACTED:private_key\]/);

    // Failure retries with backoff without throwing out.
    mode = 'fail';
    const failEvents: SessionEvent[] = [
      ...events,
      { seq: 3, kind: 'user', text: 'Next' },
      { seq: 4, kind: 'assistant', text: 'Done' },
      { seq: 5, kind: 'turn', ignorable: true, status: 'completed' },
    ];
    const failTask = service.scheduleExtraction({ sessionId: 's-fail', workspaceIdentity: 'ws-1', events: failEvents });
    assert.ok(failTask);
    clock.advance(6_000);
    await service.runDueExtractions({ readEvents: async () => failEvents, isSessionActive: () => false });
    const afterFail = durable.get(failTask.id);
    assert.equal(afterFail?.status, 'sleeping', 'failed extraction should back off and sleep for retry');
    assert.equal(service.queryExtractions({ workspaceIdentity: 'ws-1' }).some((r) => r.sessionId === 's-fail' && r.status === 'failed'), true);
    durable.close();
  } finally {
    if (prevKey === undefined) delete process.env[TEST_KEY_ENV];
    else process.env[TEST_KEY_ENV] = prevKey;
    server.close();
    db.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
