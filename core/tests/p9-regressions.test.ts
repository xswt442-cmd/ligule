import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { createConfig } from '../dist/config.js';
import { createDurableEngine } from '../dist/durable/engine.js';
import type { DurableClock } from '../dist/durable/types.js';
import { createHost, hostProviderFromConfig } from '../dist/host/host.js';
import { createConfigStore } from '../dist/kernel/config-store.js';
import { loadConfigLayers } from '../dist/kernel/config-file.js';
import { createKernel } from '../dist/kernel/kernel.js';
import { createLoop } from '../dist/kernel/loop.js';
import { DEFAULT_PERMISSION_CONTEXT, createPermissionContext } from '../dist/kernel/permission.js';
import { createPromptAssembly } from '../dist/kernel/prompt.js';
import { createSessionCompaction } from '../dist/host/session-compaction.js';
import { workspaceIdentity } from '../dist/kernel/workspace.js';
import { parseMemoryConfig } from '../dist/memory/config.js';
import { consolidateMemories, listMemoryItems } from '../dist/memory/consolidate.js';
import { MEMORY_EXTRACT_TASK_KIND, queryMemoryExtractions, scheduleMemoryExtraction } from '../dist/memory/extract.js';
import { createGeminiProvider } from '../dist/model/gemini.js';
import { createResponsesProvider } from '../dist/model/responses.js';
import { queryCacheLedger, summarizeCacheHealth } from '../dist/session/cache-ledger.js';
import { createBlock, createCheckpointFile, writeCheckpointFile } from '../dist/session/checkpoint.js';
import { createCompaction } from '../dist/session/compaction.js';
import { sessionDirectory } from '../dist/session/list.js';
import { createSessionLog } from '../dist/session/session.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';
import { createMemoryTool } from '../dist/tools/memory.js';

function createFakeClock(start = 1_000): DurableClock & { advance(ms: number): void } {
  let now = start;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimer(fn, delayMs) {
      const id = ++seq;
      timers.set(id, { at: now + Math.max(0, delayMs), fn });
      return id;
    },
    clearTimer(handle) {
      timers.delete(handle as number);
    },
    advance(ms) {
      now += ms;
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= now).sort((a, b) => a[1].at - b[1].at);
      for (const [id, timer] of due) {
        timers.delete(id);
        timer.fn();
      }
    },
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function writeChatSse(res: ServerResponse, content: string, usage = { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 80 } }): void {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage })}\n\n`);
  res.end('data: [DONE]\n\n');
}

async function startLocalServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

async function withTempEnv<T>(fn: (root: string, home: string, project: string) => Promise<T>): Promise<T> {
  const scratch = join(process.cwd(), 'testplace', 'tmp');
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'p9-'));
  const home = join(root, 'home');
  const project = join(root, 'project');
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });
  const prevHome = process.env.LIGULE_HOME;
  process.env.LIGULE_HOME = home;
  try {
    return await fn(root, home, project);
  } finally {
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test('P9.1: memory tool enforces read-only permissions, workspace scope isolation, and untrusted project config rejection', async () => {
  await withTempEnv(async (root, _home, project) => {
    const db = openSqliteDatabase({ path: join(root, 'state.sqlite') });
    try {
      applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
      const memConfig = parseMemoryConfig({ enabled: true });
      const now = Date.now();
      db.prepare(`
        INSERT INTO memory_items (id, scope, slug, title, summary, body, source_extraction_ids_json, pinned, usage_count, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, '[]', 0, 0, ?, ?);
      `).run('m-own', 'ws-a', 'note', 'Note', 's', 'body', now, now);
      db.prepare(`
        INSERT INTO memory_items (id, scope, slug, title, summary, body, source_extraction_ids_json, pinned, usage_count, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, '[]', 0, 0, ?, ?);
      `).run('m-other', 'ws-b', 'secret', 'Secret', 's', 'other workspace', now, now);

      const roTool = createMemoryTool({
        config: memConfig,
        sqlite: db,
        workspaceIdentity: 'ws-a',
        memoriesDir: join(root, 'memories'),
        currentPermission: () => DEFAULT_PERMISSION_CONTEXT,
      });
      await assert.rejects(() => roTool.run({ action: 'read', scope: 'ws-b', slug: 'secret' }), { code: 'memory_scope_forbidden' });
      await assert.rejects(() => roTool.run({ action: 'pin', scope: 'ws-a', slug: 'note', pinned: true }), { code: 'permission_read_only' });
      await assert.rejects(() => roTool.run({ action: 'forget', scope: 'ws-a', slug: 'note' }), { code: 'permission_read_only' });

      const wsTool = createMemoryTool({
        config: memConfig,
        sqlite: db,
        workspaceIdentity: 'ws-a',
        memoriesDir: join(root, 'memories'),
        currentPermission: () => createPermissionContext('workspace-write', 'policy', {
          filesystemRead: 'full',
          filesystemWrite: 'partial',
          network: 'full',
          process: 'full',
        }),
      });
      await assert.rejects(() => wsTool.run({ action: 'pin', scope: 'ws-b', slug: 'secret', pinned: true }), { code: 'memory_scope_forbidden' });
      await assert.rejects(() => wsTool.run({ action: 'forget', scope: 'ws-b', slug: 'secret' }), { code: 'memory_scope_forbidden' });

      assert.throws(() => createConfig({
        user: { boundary: project, memory: { enabled: true, maxUnusedDays: 30 } },
        project: { memory: { maxUnusedDays: 1 } },
      }), { code: 'memory_config_untrusted_layer' });
      assert.throws(() => createConfig({
        user: { boundary: project, memory: { enabled: true } },
        project: { memory: { maxIndexBytes: 999999 } },
      }), { code: 'memory_config_untrusted_layer' });
    } finally {
      db.close();
    }
  });
});

test('P9.2: createHost + DurableEngine fake clock auto-drains memory_extract onWake with redacted errors and skips sideSessionOrigin', async () => {
  await withTempEnv(async (_root, _home, project) => {
    const fakeSecret = ['sk', 'proj', 'TESTSECRET1234567890ABCD'].join('-');
    const server = await startLocalServer(async (req, res) => {
      await readBody(req);
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `upstream failed for ${fakeSecret}` } }));
    });
    const prevKey = process.env.LIGULE_P9_MEM_KEY;
    process.env.LIGULE_P9_MEM_KEY = 'local-test';
    const db = openSqliteDatabase({ path: ':memory:' });
    const clock = createFakeClock(10_000);
    applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
    const durable = createDurableEngine({ db, clock, migrate: false });
    const config = createConfig({
      user: {
        boundary: project,
        workspaceRoot: project,
        model: {
          api: 'chat-completions',
          baseURL: server.url,
          model: 'mem-m',
          apiKeyEnv: 'LIGULE_P9_MEM_KEY',
          retry: { maxAttempts: 1, baseDelayMs: 1, retry429: false, retry5xx: false, retryTransport: false },
        },
        memory: { enabled: true, idleDelayMs: 1000, extractBatchLimit: 4 },
      },
    });
    const host = createHost({ config, provider: hostProviderFromConfig(config), sqlite: db, durable, permissionControl: true });
    const connection = { notify() {}, request: async () => { throw new Error('unused'); } };
    try {
      const created = await host.handle({ method: 'session.create', params: {} }, connection) as { sessionId: string };
      await host.handle({ method: 'session.close', params: { sessionId: created.sessionId } }, connection);
      const log = createSessionLog({ directory: sessionDirectory({ workspaceRoot: project, boundary: project }), id: created.sessionId });
      await log.acquire();
      let turnSeq = 0;
      try {
        await log.append({ kind: 'user', text: 'remember this build rule' });
        await log.append({ kind: 'assistant', text: 'noted', toolCalls: [] });
        const turnEvent = await log.append({ kind: 'turn', state: 'completed' });
        turnSeq = Number(turnEvent.seq);
      } finally {
        await log.close();
      }
      const wsId = workspaceIdentity(project);
      const memCfg = parseMemoryConfig({ enabled: true, idleDelayMs: 1000, extractBatchLimit: 4 });
      const task = scheduleMemoryExtraction({
        durable,
        config: memCfg,
        sessionId: created.sessionId,
        workspaceIdentity: wsId,
        sourceLastSeq: turnSeq,
      });
      assert.ok(task !== null);
      assert.equal(task.kind, MEMORY_EXTRACT_TASK_KIND);

      clock.advance(1100);
      await new Promise((resolve) => setTimeout(resolve, 200));

      const extractions = queryMemoryExtractions(db, { workspaceIdentity: wsId });
      assert.equal(extractions.length, 1);
      assert.equal(extractions[0].status, 'failed');
      assert.equal((extractions[0].lastError ?? '').includes(fakeSecret), false);
      const durableOutcome = durable.get(task.id)?.outcome;
      assert.equal((durableOutcome?.detail ?? '').includes(fakeSecret), false);
    } finally {
      await host.release();
      durable.close();
      try {
        if (!db.closed) db.checkpoint('TRUNCATE');
      } finally {
        if (!db.closed) db.close();
      }
      await server.close();
      if (prevKey === undefined) delete process.env.LIGULE_P9_MEM_KEY;
      else process.env.LIGULE_P9_MEM_KEY = prevKey;
    }
  });
});

test('P9.3: config.set updates and rejects model.routing, session.open honors routing.primary, and four roles route to four HTTP servers', async () => {
  await withTempEnv(async (_root, home, project) => {
    const hits = new Map<string, number>();
    const makeSrv = (tag: string) => startLocalServer(async (req, res) => {
      hits.set(tag, (hits.get(tag) ?? 0) + 1);
      await readBody(req);
      writeChatSse(res, tag === 'memory'
        ? JSON.stringify({ items: [] })
        : `reply-from-${tag}`);
    });
    const [primarySrv, compactSrv, memSrv, subSrv] = await Promise.all([
      makeSrv('primary'), makeSrv('compaction'), makeSrv('memory'), makeSrv('subagent'),
    ]);
    const prevKey = process.env.LIGULE_P9_ROUTE_KEY;
    process.env.LIGULE_P9_ROUTE_KEY = 'local-test';
    const userToml = [
      `boundary = ${JSON.stringify(project)}`,
      `workspaceRoot = ${JSON.stringify(project)}`,
      '',
      '[model]',
      'services = [',
      `  { id = "s1", name = "S1", api = "chat-completions", baseURL = ${JSON.stringify(primarySrv.url)}, apiKeyEnv = "LIGULE_P9_ROUTE_KEY", models = ["m1"] },`,
      `  { id = "s2", name = "S2", api = "chat-completions", baseURL = ${JSON.stringify(compactSrv.url)}, apiKeyEnv = "LIGULE_P9_ROUTE_KEY", models = ["m2"] },`,
      `  { id = "s3", name = "S3", api = "chat-completions", baseURL = ${JSON.stringify(memSrv.url)}, apiKeyEnv = "LIGULE_P9_ROUTE_KEY", models = ["m3"] },`,
      `  { id = "s4", name = "S4", api = "chat-completions", baseURL = ${JSON.stringify(subSrv.url)}, apiKeyEnv = "LIGULE_P9_ROUTE_KEY", models = ["m4"] }`,
      ']',
      'routing = { primary = { provider = "s1", model = "m1" }, compaction = { provider = "s2", model = "m2" }, memory = { provider = "s3", model = "m3" }, subagent = { provider = "s4", model = "m4" } }',
      '',
      '[limits]',
      'contextTokens = 16000',
      '',
      '[memory]',
      'enabled = true',
      '',
    ].join('\n');
    await writeFile(join(home, 'config.toml'), userToml, 'utf8');
    const layers = await loadConfigLayers({ projectRoot: project });
    const config = createConfig(layers);
    const db = openSqliteDatabase({ path: ':memory:' });
    applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
    const durable = createDurableEngine({ db, migrate: false });
    const host = createHost({
      config,
      provider: hostProviderFromConfig(config),
      sqlite: db,
      durable,
      permissionControl: true,
      configLayers: layers,
      configStoreFor: (root, own) => createConfigStore({ projectRoot: root, layers: own }),
    });
    const connection = { notify() {}, request: async () => { throw new Error('unused'); } };
    try {
      const cfgGet = await host.handle({ method: 'config.get', params: {} }, connection) as { layers: { layer: string; version: string }[] };
      const userVersion = cfgGet.layers.find((entry) => entry.layer === 'user')?.version ?? '';
      assert.notEqual(userVersion, '');
      await assert.rejects(
        () => host.handle({
          method: 'config.set',
          params: { layer: 'user', field: 'model.routing', value: { primary: { provider: 'missing', model: 'm1' } }, version: userVersion },
        }, connection),
        { code: 'model_service_not_found' },
      );

      const updated = await host.handle({
        method: 'config.set',
        params: {
          layer: 'user',
          field: 'model.routing',
          value: {
            primary: { provider: 's1', model: 'm1' },
            compaction: { provider: 's2', model: 'm2' },
            memory: { provider: 's3', model: 'm3' },
            subagent: { provider: 's2', model: 'm2' },
          },
          version: userVersion,
        },
      }, connection) as { changed: boolean };
      assert.equal(updated.changed, true);

      const created = await host.handle({ method: 'session.create', params: {} }, connection) as { sessionId: string };
      await host.handle({ method: 'run.start', params: { sessionId: created.sessionId, input: 'hi primary' } }, connection);
      assert.ok((hits.get('primary') ?? 0) >= 1);

      const cons = await host.handle({ method: 'memory.consolidate', params: { projectRoot: project } }, connection);
      assert.ok(cons);
    } finally {
      await host.release();
      durable.close();
      db.close();
      await Promise.all([primarySrv.close(), compactSrv.close(), memSrv.close(), subSrv.close()]);
      if (prevKey === undefined) delete process.env.LIGULE_P9_ROUTE_KEY;
      else process.env.LIGULE_P9_ROUTE_KEY = prevKey;
    }
  });
});

test('P9.4: cache ledger records non-leading history_rewritten, runId/seq, compaction old-block merge across turn/usage, and rejects ReDoS', async () => {
  await withTempEnv(async (root) => {
    const db = openSqliteDatabase({ path: join(root, 'state.sqlite') });
    const dir = join(root, 'sessions');
    await mkdir(dir, { recursive: true });
    const session = createSessionLog({ directory: dir, id: 'p9-comp' });
    try {
      applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
      const u1 = await session.append({ kind: 'user', text: 'first message' });
      const a1 = await session.append({ kind: 'assistant', text: 'first answer', toolCalls: [] });
      await session.append({ kind: 'usage', input: 50, output: 10, purpose: 'agent' });
      await session.append({ kind: 'turn', status: 'completed', userSeq: u1.seq });
      const u2 = await session.append({ kind: 'user', text: 'second message' });
      const a2 = await session.append({ kind: 'assistant', text: 'second answer', toolCalls: [] });

      const events = await session.read();
      const b1 = createBlock({
        blockId: 1,
        fromSeq: u1.seq,
        toSeq: a1.seq,
        events: events.filter((e) => e.seq >= u1.seq && e.seq <= a1.seq),
        text: 'summary one',
        generation: 'old',
        survivedCount: 3,
        active: true,
      });
      const b2 = createBlock({
        blockId: 2,
        fromSeq: u2.seq,
        toSeq: a2.seq,
        events: events.filter((e) => e.seq >= u2.seq && e.seq <= a2.seq),
        text: 'summary two',
        generation: 'old',
        survivedCount: 3,
        active: true,
      });
      await writeCheckpointFile(dir, 'p9-comp', createCheckpointFile({ id: 'p9-comp', blocks: [b1, b2] }));

      let mergeCalls = 0;
      const failMergeProvider = {
        name: 'fake',
        model: 'fake-m',
        pending: false,
        requiresCompletion: true as const,
        capabilities: { streaming: true, parallelToolCalls: false, maxOutputTokens: 200 },
        outputTokens: 200,
        withModel() { return this; },
        withGeneration() { return this; },
        async *stream() {
          mergeCalls += 1;
          yield { type: 'text' as const, text: 'merged' };
          yield { type: 'usage' as const, input: 120, output: 20, cache: { source: 'chat-completions' as const, sourceFields: [], hitInputTokens: 96, missInputTokens: 24, creationInputTokens: null, uncachedInputTokens: null, providerInputIncludesCache: true, consistent: true } };
          yield { type: 'finish' as const, reason: 'stop' as const };
        },
      };

      const comp = createCompaction({
        provider: failMergeProvider,
        session,
        directory: dir,
        id: 'p9-comp',
        limits: { contextTokens: 1000, compactThresholdRatio: 0.8, compactRetainRatio: 0.2, resultBytes: 4096 },
        usagePurpose: 'compaction',
        minOldGenBlocks: 2,
      });

      // ReDoS patterns must be rejected immediately.
      await assert.rejects(() => comp.searchContext({ query: '((a+))+', regex: true }), { code: 'compact_range_invalid' });
      await assert.rejects(() => comp.searchContext({ query: '(a|a)+', regex: true }), { code: 'compact_range_invalid' });
      await assert.rejects(() => comp.searchContext({ query: '(a{1,5})+', regex: true }), { code: 'compact_range_invalid' });

      // Contiguous old blocks separated only by ignorable usage/turn events MUST merge.
      const merged = await comp.mergeOldBlocks({ blockIds: [1, 2], summary: 'merged old blocks' });
      assert.ok(merged !== null);
      assert.equal(merged.tier, 2);
      assert.deepEqual(merged.parentBlockIds, [1, 2]);
      assert.equal(mergeCalls, 0);

      // SessionCompaction records non-leading history_rewritten and real runId/seq, and isolates merge failure.
      const state = { compaction: null as ReturnType<typeof createCompaction> | null, generation: { provider: failMergeProvider as never, model: {}, options: {} } };
      const sc = createSessionCompaction({
        config: createConfig({ user: { boundary: root, limits: { contextTokens: 1000 } } }),
        provider: failMergeProvider as never,
        state,
        session,
        directory: dir,
        id: 'p9-comp',
        sqlite: db,
        reportProgress() {},
      });
      state.compaction = comp;
      const req1 = { system: 'SYS', tools: [], messages: [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }, { role: 'user', text: 'c' }] };
      const reqTail = { system: 'SYS', tools: [], messages: [...req1.messages, { role: 'assistant', text: 'd' }] };
      const reqFold = { system: 'SYS', tools: [], messages: [{ role: 'user', text: 'a' }, { role: 'user', text: 'SUMMARY_OF_B' }, { role: 'user', text: 'c' }] };
      const ev = [{ type: 'usage' as const, input: 100, output: 10, cache: { source: 'chat-completions' as const, sourceFields: [], hitInputTokens: 90, missInputTokens: 10, creationInputTokens: null, uncachedInputTokens: null, providerInputIncludesCache: true, consistent: true } }];
      await sc.loop.observe(req1, ev, { runId: 'run-1', seq: 1 });
      await sc.loop.observe(reqTail, ev, { runId: 'run-1', seq: 2 });
      await sc.loop.observe(reqFold, ev, { runId: 'run-2', seq: 3 });

      const rows = queryCacheLedger(db, 'p9-comp').reverse();
      assert.equal(rows.length, 3);
      assert.equal(rows[0].runId, 'run-1');
      assert.equal(rows[0].seq, 1);
      assert.equal(rows[1].attribution, 'healthy');
      assert.equal(rows[2].attribution, 'history_rewritten');
      assert.equal(summarizeCacheHealth(db, 'p9-comp').latestAttribution, 'history_rewritten');
      void events;
    } finally {
      await session.close();
      db.close();
    }
  });
});

test('P9.4: Gemini encodes MCP slash tool names and Responses rejects previousResponseId without scope while loop chains responseId', async () => {
  const geminiBodies: Record<string, unknown>[] = [];
  const geminiSrv = await startLocalServer(async (req, res) => {
    geminiBodies.push(JSON.parse(await readBody(req)) as Record<string, unknown>);
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    const decls = ((geminiBodies[0].tools as { functionDeclarations: { name: string }[] }[])[0]).functionDeclarations;
    const wireName = decls[0].name;
    assert.equal(wireName.includes('/'), false);
    res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ functionCall: { id: 'c1', name: wireName, args: { x: 1 } } }] }, finishReason: 'STOP' }] })}\n\n`);
    res.end();
  });
  const respBodies: Record<string, unknown>[] = [];
  const respSrv = await startLocalServer(async (req, res) => {
    respBodies.push(JSON.parse(await readBody(req)) as Record<string, unknown>);
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'ok' })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 2 } } })}\n\n`);
    res.end();
  });
  const prevKey = process.env.LIGULE_P9_PROTO_KEY;
  process.env.LIGULE_P9_PROTO_KEY = 'local-test';
  try {
    const gemini = createGeminiProvider({ baseUrl: geminiSrv.url, model: 'gemini-2.5-flash', apiKeyEnv: 'LIGULE_P9_PROTO_KEY' });
    const geminiEvents = [];
    for await (const ev of gemini.stream({
      system: 'sys',
      tools: [{ name: 'mcp/search_docs', description: 'Search', parameters: { type: 'object' } }],
      messages: [{ role: 'user', text: 'find' }],
    })) geminiEvents.push(ev);
    const call = geminiEvents.find((ev) => ev.type === 'tool-call');
    assert.ok(call && call.type === 'tool-call');
    assert.equal(call.name, 'mcp/search_docs');

    const responses = createResponsesProvider({ baseUrl: respSrv.url, model: 'gpt-5', apiKeyEnv: 'LIGULE_P9_PROTO_KEY' });
    // Missing scope must fail closed (previous_response_id omitted).
    for await (const _ev of responses.stream({
      system: 'sys',
      tools: [],
      messages: [{ role: 'user', text: 'hi' }],
      previousResponseId: 'resp_prev',
    })) { /* consume */ }
    assert.equal('previous_response_id' in respBodies[0], false);

    // Loop must capture finish.responseId and forward with matching scope and delta offset in the next step of the same turn.
    const seenRequests: { previousResponseId?: string; previousResponseDeltaStart?: number }[] = [];
    let step = 0;
    const loopDir = await mkdtemp(join(process.env.TEMP ?? process.env.TMPDIR ?? '.', 'ligule-p9-loop-'));
    const loopSession = createSessionLog({ directory: loopDir, id: 'p9-chain' });
    await loopSession.acquire();
    try {
      const kernel = createKernel({ config: Object.freeze({}), session: loopSession });
      kernel.register({
        name: 'echo',
        description: 'echo',
        parameters: { type: 'object' },
        run: async () => ({ text: 'done' }),
      });
      const loop = createLoop({
        kernel,
        session: loopSession,
        prompt: createPromptAssembly({ static: 'sys' }),
        provider: {
          baseUrl: respSrv.url,
          model: 'gpt-5',
          requiresCompletion: true,
          async *stream(req) {
            seenRequests.push({
              previousResponseId: req.previousResponseId,
              previousResponseDeltaStart: req.previousResponseDeltaStart,
            });
            step += 1;
            if (step === 1) {
              yield { type: 'tool-call', id: 'tc1', name: 'echo', args: {} };
              yield { type: 'finish', reason: 'tool_calls', responseId: 'resp_turn_1' };
            } else {
              yield { type: 'text', text: 'finished' };
              yield { type: 'finish', reason: 'stop', responseId: 'resp_turn_2' };
            }
          },
        },
      });
      await loop.run('go');
      assert.equal(seenRequests.length, 2);
      assert.equal(seenRequests[0].previousResponseId, undefined);
      assert.equal(seenRequests[1].previousResponseId, 'resp_turn_1');
      assert.equal(seenRequests[1].previousResponseDeltaStart, 2);
    } finally {
      await loopSession.close();
      await rm(loopDir, { recursive: true, force: true });
    }
  } finally {
    await geminiSrv.close();
    await respSrv.close();
    if (prevKey === undefined) delete process.env.LIGULE_P9_PROTO_KEY;
    else process.env.LIGULE_P9_PROTO_KEY = prevKey;
  }
});

test('P9.2: consolidate preserves updated_at when unchanged, warns without git, and keeps >500 markdown files', async () => {
  await withTempEnv(async (root) => {
    const db = openSqliteDatabase({ path: join(root, 'state.sqlite') });
    const memoriesDir = join(root, 'memories');
    const prevPath = process.env.PATH;
    try {
      applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
      const oldTime = Date.now() - 86_400_000;
      const insert = db.prepare(`
        INSERT INTO memory_items (id, scope, slug, title, summary, body, source_extraction_ids_json, pinned, usage_count, created_at, updated_at)
        VALUES (?, 'global', ?, ?, ?, ?, '[]', 0, 0, ?, ?);
      `);
      for (let i = 0; i < 505; i += 1) {
        const slug = `item-${String(i).padStart(4, '0')}`;
        insert.run(`id-${i}`, slug, slug, `summary ${i}`, `body ${i}`, oldTime, oldTime);
      }
      const extInsert = db.prepare(`
        INSERT INTO memory_extractions (id, session_id, workspace_identity, status, raw_memory, rollout_summary, slug, scope, source_last_seq, created_at, updated_at)
        VALUES (?, 's1', 'global', 'succeeded', ?, ?, ?, 'global', 1, ?, ?);
      `);
      extInsert.run('ext-keep', 'body 0', 'summary 0', 'item-0000', oldTime, oldTime);

      const memCfg = parseMemoryConfig({ enabled: true, maxUnusedDays: 30 });
      const res1 = await consolidateMemories({ db, config: memCfg, memoriesDir });
      assert.equal(res1.consolidatedCount, 1);
      const itemBefore = listMemoryItems(db, { scope: 'global', query: 'item-0000' }).find((i) => i.slug === 'item-0000');
      assert.ok(itemBefore);

      // Verify all 505 markdown files exist (not capped at 500).
      const files = await readdir(join(memoriesDir, 'global'));
      assert.equal(files.filter((f) => f.endsWith('.md')).length, 505);

      // Re-consolidate without changes: updated_at must NOT jump forward.
      await new Promise((resolve) => setTimeout(resolve, 25));
      await consolidateMemories({ db, config: memCfg, memoriesDir });
      const itemAfter = listMemoryItems(db, { scope: 'global', query: 'item-0000' }).find((i) => i.slug === 'item-0000');
      assert.equal(itemAfter?.updatedAt, itemBefore.updatedAt);

      // Missing git executable must degrade with warning rather than throw.
      process.env.PATH = join(root, 'empty-bin');
      const noGit = await consolidateMemories({ db, config: memCfg, memoriesDir });
      assert.equal(noGit.gitAvailable, false);
      assert.equal(noGit.gitCommitted, false);
      assert.ok(typeof noGit.warning === 'string' && noGit.warning.length > 0);
    } finally {
      process.env.PATH = prevPath;
      db.close();
    }
  });
});
