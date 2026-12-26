import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDurableEngine, parkInteraction, settleInteraction } from '../dist/durable/index.js';
import { reconcileUnknownOutcomesToSessionLogs } from '../dist/durable/recovery-bridge.js';
import { connectDaemonClient, createDaemonServer } from '../dist/daemon/index.js';
import { createConfig } from '../dist/config.js';
import { createHost, hostProviderFromConfig } from '../dist/host/host.js';
import { HOST_CONNECTION_TRUST } from '../dist/host/types.js';
import { editTomlValue } from '../dist/kernel/config-edit.js';
import { resolveModel } from '../dist/kernel/model-services.js';
import { createPromptAssembly } from '../dist/kernel/prompt.js';
import { createRuntimeContainer, MODEL_SERVICE, runRegexSearchInWorker, type ModelService } from '../dist/runtime/index.js';
import { createSqliteSessionBridge } from '../dist/session/sqlite-bridge.js';
import { consolidateMemories, forgetMemoryItem, listMemoryItems } from '../dist/memory/consolidate.js';
import { runMemoryExtractionTask } from '../dist/memory/extract.js';
import { mountMemoryIndexFragment } from '../dist/memory/prompt-index.js';
import { redactMemoryText } from '../dist/memory/redact.js';
import { createMemoryService } from '../dist/memory/service.js';
import { createGeminiProvider } from '../dist/model/gemini.js';
import { createResponsesProvider } from '../dist/model/responses.js';
import { createCompaction } from '../dist/session/compaction.js';
import { createSessionLog } from '../dist/session/session.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';
import { createCompactTool } from '../dist/tools/compact.js';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('P11 durable: active engine lease prevents second engine from corrupting running tasks and PERMISSION_PROFILE_RANK rejects prototype keys', () => {
  const db = openSqliteDatabase({ path: ':memory:' });
  applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
  const engine1 = createDurableEngine({ db, migrate: false });
  const engine2 = createDurableEngine({ db, migrate: false });
  try {
    const sub = engine1.submit({ requestId: 'live-1', sessionId: 's-1', kind: 'turn', sideEffectClass: 'idempotent', maxAttempts: 1 });
    engine1.start(sub.taskId);
    // Double-start of a running task is rejected.
    assert.throws(() => engine2.start(sub.taskId), { code: 'durable_task_not_pending' });
    // Engine 2 MUST NOT mark Engine 1's live task failed/requeued.
    const reportLive = engine2.resume();
    assert.deepEqual(reportLive.failedMaxAttemptTaskIds, []);
    assert.deepEqual(reportLive.requeuedTaskIds, []);
    assert.equal(engine1.get(sub.taskId)?.status, 'running');

    // Prototype key injection in requestedPermissionProfile is fail-closed.
    const waitTask = engine1.submit({ requestId: 'wait-proto', sessionId: 's-1', kind: 'interaction' });
    parkInteraction({
      engine: engine1,
      taskId: waitTask.taskId,
      metadata: {
        kind: 'approval',
        sessionId: 's-1',
        runId: 'r-1',
        requestId: 'req-proto',
        grantCeiling: 'read-only',
        requestedAt: Date.now(),
      },
    });
    const denied = settleInteraction({
      engine: engine1,
      sessionId: 's-1',
      runId: 'r-1',
      requestId: 'req-proto',
      source: 'controller',
      response: { decision: 'allow' },
      requestedPermissionProfile: 'constructor',
    });
    assert.equal(denied.settled, false);
    assert.ok(denied.deniedCode);

    // Once engine1 closes, engine2 can recover its orphaned running task.
    engine1.close();
    const reportDead = engine2.resume();
    assert.deepEqual(reportDead.failedMaxAttemptTaskIds, [sub.taskId]);
    assert.equal(engine2.get(sub.taskId)?.status, 'failed');
  } finally {
    engine2.close();
    db.close();
  }
});

test('P11 model & config: cleartext non-loopback HTTP/WS rejected, Gemini uses parametersJsonSchema & thoughtSignature, legacy keeps responsesWebSocket, routing table edit works', async () => {
  assert.throws(
    () => createGeminiProvider({ baseUrl: 'http://example.com', model: 'gemini-2.5-flash' }),
    { code: 'provider_insecure_transport' },
  );
  assert.throws(
    () => createResponsesProvider({ baseUrl: 'http://example.com', model: 'gpt-5', responsesWebSocket: true }),
    { code: 'provider_insecure_transport' },
  );

  const legacyResolved = resolveModel({
    api: 'responses',
    baseURL: 'https://api.example.com',
    model: 'gpt-5',
    responsesWebSocket: true,
    selection: { provider: 'legacy', model: 'gpt-5' },
  });
  assert.equal(legacyResolved.responsesWebSocket, true);

  const edited = editTomlValue(
    '[model]\n\n[model.routing]\nprimary = { provider = "a", model = "m1" }\n',
    ['model', 'routing'],
    '{ primary = { provider = "b", model = "m2" } }',
    true,
  );
  assert.equal((edited.text.match(/\[model\.routing\]/gu) ?? []).length, 1);
  assert.match(edited.text, /provider = "b"/);

  const receivedBodies: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      receivedBodies.push(JSON.parse(raw) as Record<string, unknown>);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        candidates: [{
          finishReason: 'STOP',
          content: {
            parts: [{
              functionCall: { name: 'edit_file', args: { path: 'a.ts' } },
              thoughtSignature: 'sig-xyz-123',
            }],
          },
        }],
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const prevKey = process.env.LIGULE_P11_GEM_KEY;
  process.env.LIGULE_P11_GEM_KEY = 'test-key';
  try {
    const provider = createGeminiProvider({
      baseUrl: `http://127.0.0.1:${port}`,
      model: 'gemini-3-flash',
      apiKeyEnv: 'LIGULE_P11_GEM_KEY',
      capabilities: { streaming: false },
    });
    const events1 = [];
    for await (const ev of provider.stream({
      system: 'sys',
      tools: [{ name: 'edit_file', description: 'edit', parameters: { type: 'object', additionalProperties: false } }],
      messages: [{ role: 'user', text: 'hi' }],
    })) events1.push(ev);
    const call1 = events1.find((e) => e.type === 'tool-call') as { id: string; thoughtSignature?: string };
    assert.equal(call1.thoughtSignature, 'sig-xyz-123');
    const decl = ((receivedBodies[0].tools as { functionDeclarations: Record<string, unknown>[] }[])[0].functionDeclarations[0]);
    assert.ok('parametersJsonSchema' in decl);
    assert.equal('parameters' in decl, false);

    // Second request produces a distinct fallback call ID and round-trips thoughtSignature.
    const events2 = [];
    for await (const ev of provider.stream({
      system: 'sys',
      tools: [],
      messages: [
        { role: 'user', text: 'hi' },
        { role: 'assistant', text: '', toolCalls: [{ id: call1.id, name: 'edit_file', args: { path: 'a.ts' }, thoughtSignature: call1.thoughtSignature }] },
        { role: 'tool', id: call1.id, tool: 'edit_file', content: 'ok' },
      ],
    })) events2.push(ev);
    const call2 = events2.find((e) => e.type === 'tool-call') as { id: string };
    assert.notEqual(call2.id, call1.id);
    const sentPart = ((receivedBodies[1].contents as { role: string; parts: Record<string, unknown>[] }[])
      .find((c) => c.role === 'model')?.parts[0]);
    assert.equal(sentPart?.thoughtSignature, 'sig-xyz-123');
  } finally {
    server.close();
    if (prevKey === undefined) delete process.env.LIGULE_P11_GEM_KEY;
    else process.env.LIGULE_P11_GEM_KEY = prevKey;
  }
});

test('P11 compaction: rejects (a+)(a+)(a+)b, accepts (foo)+, and reports incomplete scans with cursor', async () => {
  const dir = tempDir('ligule-p11-compact-');
  try {
    const log = createSessionLog({ directory: dir, id: 's-c1' });
    await log.acquire();
    await log.append({ kind: 'user', text: 'hello foo world' });
    await log.append({ kind: 'assistant', text: 'bar foofoo baz', toolCalls: [] });
    await log.close();
    const provider = {
      name: 'mock',
      model: 'mock',
      withModel: () => provider,
      withGeneration: () => provider,
      async *stream() { yield { type: 'finish' as const, reason: 'stop' as const }; },
    };
    const comp = createCompaction({
      directory: dir,
      id: 's-c1',
      provider,
      session: createSessionLog({ directory: dir, id: 's-c1' }),
      limits: { contextTokens: 4000, compactThresholdRatio: 0.75, compactRetainRatio: 0.25, resultBytes: 2048 },
    });
    const bad = ['(a+', ')(a+', ')(a+)b'].join('');
    await assert.rejects(() => comp.searchContext({ query: bad, regex: true }), { code: 'compact_range_invalid' });
    const ok = await comp.searchContextDetailed({ query: '(foo)+', regex: true });
    assert.equal(ok.hits.length >= 1, true);
    assert.equal(ok.incomplete, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P11 memory: redacts github_pat_, filters before LIMIT, tombstones prevent resurrection, and dynamic prompt index refreshes', async () => {
  const pat = ['github', 'pat', '11ABCDEFG_0123456789abcdef'].join('_');
  const redacted = redactMemoryText(`token=${pat}`);
  assert.equal(redacted.text.includes(pat), false);
  assert.equal(redacted.categories.includes('api_key'), true);

  const memDir = tempDir('ligule-p11-mem-');
  const db = openSqliteDatabase({ path: ':memory:' });
  applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
  try {
    const now = Date.now();
    db.prepare(`
      INSERT INTO memory_extractions (id, session_id, workspace_identity, status, raw_memory, rollout_summary, slug, scope, source_last_seq, created_at, updated_at)
      VALUES ('e1', 's1', 'ws1', 'succeeded', 'remember alpha', 'alpha summary', 'alpha-note', 'ws1', 1, ?, ?),
             ('e2', 's2', 'ws1', 'succeeded', 'remember beta needle', 'beta summary', 'beta-note', 'ws1', 1, ?, ?);
    `).run(now - 5000, now - 5000, now - 6000, now - 6000);
    const cfg = { enabled: true, idleDelayMs: 1000, maxUnusedDays: 30, maxIndexBytes: 4096, extractBatchLimit: 4 };
    await consolidateMemories({ db, config: cfg, memoriesDir: memDir, now });

    // Query matches the lower-ranked item even with limit=1.
    const hits = listMemoryItems(db, { scope: 'ws1', query: 'beta needle', limit: 1 });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].slug, 'beta-note');

    // Dynamic prompt index reflects writes and forgets immediately.
    const prompt = createPromptAssembly({ static: 'sys' });
    mountMemoryIndexFragment(prompt, db, 'ws1', cfg);
    assert.match(prompt.render(), /alpha-note/);

    await forgetMemoryItem({ db, memoriesDir: memDir, scope: 'ws1', slug: 'alpha-note' });
    assert.equal(prompt.render().includes('alpha-note'), false);

    // Re-consolidating old extractions MUST NOT resurrect forgotten alpha-note.
    await consolidateMemories({ db, config: cfg, memoriesDir: memDir, now: now + 1000 });
    assert.equal(listMemoryItems(db, { scope: 'ws1' }).some((i) => i.slug === 'alpha-note'), false);
  } finally {
    db.close();
    rmSync(memDir, { recursive: true, force: true });
  }
});

test('P11 daemon & host: controlToken cannot spoof cli for daemon.stop/workspace.register and mismatch settlement is rejected', async () => {
  const dir = tempDir('ligule-p11-daemon-');
  const project = join(dir, 'ws');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'README.md'), 'hi\n', 'utf8');
  const provider = {
    name: 'mock',
    model: 'mock',
    withModel: () => provider,
    withGeneration: () => provider,
    async *stream() { yield { type: 'text' as const, text: 'ok' }; yield { type: 'finish' as const, reason: 'stop' as const }; },
  };
  const server = createDaemonServer({
    instanceId: `p11-${process.pid}-${Date.now()}`,
    descriptorPath: join(dir, 'runtime.json'),
    sqlitePath: join(dir, 'state.sqlite'),
    endpoint: process.platform === 'win32' ? undefined : join(dir, 'daemon.sock'),
    hostFactory: (workspaceRoot, container, shared) => createHost({
      config: createConfig({ user: { boundary: workspaceRoot, workspaceRoot, model: { api: 'messages', baseURL: 'http://127.0.0.1:1', model: 'mock' } } }),
      provider: hostProviderFromConfig(createConfig({ user: { boundary: workspaceRoot, workspaceRoot, model: { api: 'messages', baseURL: 'http://127.0.0.1:1', model: 'mock' } } })),
      permissionControl: true,
      runtime: container,
      sqlite: shared.sqlite,
      durable: shared.durable,
    }),
  });
  const desc = await server.start();
  try {
    // Control client spoofing clientKind='cli' with controlToken must still be denied daemon.stop and workspace.register.
    const spoofed = await connectDaemonClient(desc, 'cli', { token: desc.controlToken });
    try {
      await assert.rejects(() => spoofed.request('daemon.stop'), { code: 'daemon_permission_denied' });
      await assert.rejects(() => spoofed.request('workspace.register', { workspace: project }), { code: 'daemon_permission_denied' });
    } finally {
      spoofed.close();
    }

    // Privileged UI client with descriptor.token succeeds.
    const ui = await connectDaemonClient(desc, 'tui', { token: desc.token });
    try {
      await ui.request('workspace.register', { workspace: project });
      // Mismatched sessionId / kind settlement does not resolve the wrong interaction.
      const res = server.settleInteractionOnce({
        sessionId: 'wrong-session',
        requestId: 'unknown-req',
        kind: 'question',
        source: 'human',
        response: {},
      });
      assert.equal(res.settled, false);
    } finally {
      ui.close();
    }
  } finally {
    await server.stop();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* NTFS */ }
  }
});

test('P11 follow-up: controller session.create respects HOST_CONNECTION_TRUST and config-edit preserves trailing comments', async () => {
  const dir = tempDir('ligule-p11-trust-');
  const prevHome = process.env.LIGULE_HOME;
  process.env.LIGULE_HOME = join(dir, 'home');
  const cfg = createConfig({
    user: {
      boundary: dir,
      workspaceRoot: dir,
      model: { api: 'messages', baseURL: 'http://127.0.0.1:1', model: 'mock' },
    },
  });
  const provider = hostProviderFromConfig(cfg);
  const host = createHost({ config: cfg, provider, permissionControl: true });
  try {
    const controllerConn = {
      notify() {},
      request: async () => ({ decision: 'deny' }),
      [HOST_CONNECTION_TRUST]: { permissionControl: false },
    };
    await assert.rejects(
      () => host.handle({
        method: 'session.create',
        params: {
          projectRoot: dir,
          initialPermissionProfile: 'full-access',
          confirmInitialFullAccess: true,
        },
      }, controllerConn),
      { code: 'permission_control_unavailable' },
    );
    await assert.rejects(
      () => host.handle({
        method: 'session.create',
        params: {
          projectRoot: dir,
          confirmInitialWorkspaceTrust: true,
        },
      }, controllerConn),
      { code: 'workspace_trust_control_unavailable' },
    );

    const edited = editTomlValue(
      '[model]\napi = "messages"\n\n[model.routing.primary]\nprovider = "a"\nmodel = "m1"\n\n[model.routing.memory]\nprovider = "b"\nmodel = "m2"\n\n# keep trailing comment\n',
      ['model', 'routing'],
      '{ primary = { provider = "a", model = "m1" } }',
      true,
    );
    assert.match(edited.text, /# keep trailing comment/);
    assert.equal(edited.text.includes('[model.routing.memory]'), false);
  } finally {
    await host.release();
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* NTFS */ }
  }
});

test('P11 follow-up: durable lease fencing rolls back stale extraction, contention skips running task, and tombstone excludes old source before synthesis', async () => {
  const db = openSqliteDatabase({ path: ':memory:' });
  applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
  const engine1 = createDurableEngine({ db, migrate: false, ownerId: 'owner-1' });
  const engine2 = createDurableEngine({ db, migrate: false, ownerId: 'owner-2' });
  const memDir = tempDir('ligule-p11-tombstone-');
  try {
    // 1. Stale attempt complete with wrong fence throws durable_task_lease_lost.
    const sub = engine1.submit({ requestId: 'fence-1', sessionId: 's-fence', kind: 'memory_extract', maxAttempts: 2 });
    const started = engine1.start(sub.taskId);
    assert.throws(
      () => engine2.complete(sub.taskId, { value: 'stale' }, { ownerId: 'owner-other', attempt: started.attempt }),
      { code: 'durable_task_lease_lost' },
    );
    assert.equal(engine1.get(sub.taskId)?.status, 'running');

    // 2. Service contention when task is already running does NOT mutate or fail the winner's task.
    const cfg = { enabled: true, idleDelayMs: 1000, maxUnusedDays: 30, maxIndexBytes: 4096, extractBatchLimit: 4 };
    const svc = createMemoryService({ sqlite: db, durable: engine2, config: cfg });
    const sub2 = engine1.submit({
      requestId: 'contend-1',
      sessionId: 's-contend',
      kind: 'memory_extract',
      checkpoint: { sessionId: 's-contend', workspaceIdentity: 'ws-c', sourceLastSeq: 1 },
      maxAttempts: 1,
    });
    engine1.start(sub2.taskId);
    const processed = await svc.runDueExtractions({
      skipResume: true,
      readEvents: async () => [{ seq: 0, kind: 'user', text: 'hi' }, { seq: 1, kind: 'turn', status: 'completed' }] as never,
      isSessionActive: () => false,
      resolveProvider: () => {
        throw new Error('should not even be called for non-pending task');
      },
    });
    assert.equal(processed, 0);
    assert.equal(engine1.get(sub2.taskId)?.status, 'running');

    // 3. Stale extraction attempt with a VALID extraction payload whose lease was reclaimed throws and rolls back its succeeded insert.
    const sub3 = engine1.submit({
      requestId: 'stale-ext-1',
      sessionId: 's-stale',
      kind: 'memory_extract',
      checkpoint: { sessionId: 's-stale', workspaceIdentity: 'ws-c', sourceLastSeq: 1 },
      maxAttempts: 2,
    });
    const validPayload = JSON.stringify({ status: 'memory', scope: 'workspace', slug: 'stale-slug', rawMemory: 'secret old', rolloutSummary: 'old summary' });
    const staleProvider = {
      name: 'mock',
      model: 'mock',
      withModel: () => staleProvider,
      withGeneration: () => staleProvider,
      async *stream() {
        // Simulate another engine reclaiming and failing the task while this attempt is awaiting the model.
        engine2.fail(sub3.taskId, { code: 'reclaimed_and_failed' });
        yield { type: 'text' as const, text: validPayload };
        yield { type: 'finish' as const, reason: 'stop' as const };
      },
    };
    await assert.rejects(
      () => runMemoryExtractionTask({
        task: sub3.task,
        durable: engine1,
        sqlite: db,
        config: cfg,
        provider: staleProvider,
        events: [{ seq: 0, kind: 'user', text: 'hi' }, { seq: 1, kind: 'turn', status: 'completed' }] as never,
        isSessionActive: () => false,
      }),
      { code: 'durable_task_lease_lost' },
    );
    const staleRows = db.prepare('SELECT id FROM memory_extractions WHERE task_id = ?;').all(sub3.taskId);
    assert.equal(staleRows.length, 0);

    // Same valid extraction payload commits cleanly when lease is intact.
    const sub3Ok = engine1.submit({
      requestId: 'valid-ext-1',
      sessionId: 's-valid',
      kind: 'memory_extract',
      checkpoint: { sessionId: 's-valid', workspaceIdentity: 'ws-c', sourceLastSeq: 1 },
      maxAttempts: 2,
    });
    const okProvider = {
      name: 'mock',
      model: 'mock',
      withModel: () => okProvider,
      withGeneration: () => okProvider,
      async *stream() {
        yield { type: 'text' as const, text: validPayload };
        yield { type: 'finish' as const, reason: 'stop' as const };
      },
    };
    const okRes = await runMemoryExtractionTask({
      task: sub3Ok.task,
      durable: engine1,
      sqlite: db,
      config: cfg,
      provider: okProvider,
      events: [{ seq: 0, kind: 'user', text: 'hi' }, { seq: 1, kind: 'turn', status: 'completed' }] as never,
      isSessionActive: () => false,
    });
    assert.equal(okRes.status, 'succeeded');
    assert.equal(db.prepare('SELECT id FROM memory_extractions WHERE task_id = ?;').all(sub3Ok.taskId).length, 1);

    // 4. Tombstone excludes old forgotten extraction BEFORE grouping so a fresh extraction on same scope/slug cannot resurrect it.
    const t0 = Date.now() - 10_000;
    db.prepare(`
      INSERT INTO memory_extractions (id, session_id, workspace_identity, status, raw_memory, rollout_summary, slug, scope, source_last_seq, created_at, updated_at)
      VALUES ('old-ext', 's1', 'ws-t', 'succeeded', 'OLD FORGOTTEN CONTENT', 'old sum', 'shared-slug', 'ws-t', 1, ?, ?);
    `).run(t0, t0);
    await consolidateMemories({ db, config: cfg, memoriesDir: memDir, now: t0 + 1000 });
    assert.equal(listMemoryItems(db, { scope: 'ws-t' }).some((i) => i.body.includes('OLD FORGOTTEN CONTENT')), true);
    await forgetMemoryItem({ db, memoriesDir: memDir, scope: 'ws-t', slug: 'shared-slug' });

    const tNew = Date.now() + 5_000;
    db.prepare(`
      INSERT INTO memory_extractions (id, session_id, workspace_identity, status, raw_memory, rollout_summary, slug, scope, source_last_seq, created_at, updated_at)
      VALUES ('new-ext', 's2', 'ws-t', 'succeeded', 'FRESH NEW CONTENT', 'new sum', 'shared-slug', 'ws-t', 1, ?, ?);
    `).run(tNew, tNew);
    await consolidateMemories({ db, config: cfg, memoriesDir: memDir, now: tNew });
    const after = listMemoryItems(db, { scope: 'ws-t' }).find((i) => i.slug === 'shared-slug');
    assert.ok(after);
    assert.equal(after.body.includes('FRESH NEW CONTENT'), true);
    assert.equal(after.body.includes('OLD FORGOTTEN CONTENT'), false);
    assert.deepEqual(after.sourceExtractionIds, ['new-ext']);
  } finally {
    engine1.close();
    engine2.close();
    db.close();
    rmSync(memDir, { recursive: true, force: true });
  }
});

test('P11 follow-up: recovery-bridge isolates session_locked, compact search shows nextCursor on hit limit, and auto-merge suppresses non-shrinking retries', async () => {
  const dir = tempDir('ligule-p11-misc-');
  const db = openSqliteDatabase({ path: ':memory:' });
  applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
  const engine = createDurableEngine({ db, migrate: false });
  try {
    // 1. session_locked task is deferred without blocking other sessions.
    const lockedLog = createSessionLog({ directory: dir, id: 's-locked' });
    await lockedLog.acquire();
    await lockedLog.append({ kind: 'user', text: 'locked' });
    const freeLog = createSessionLog({ directory: dir, id: 's-free' });
    await freeLog.acquire();
    await freeLog.append({ kind: 'user', text: 'free' });
    await freeLog.close();

    const tLocked = engine.submit({ requestId: 'rec-l', sessionId: 's-locked', kind: 'subrun', sideEffectClass: 'external_side_effect', sessionDir: dir });
    engine.start(tLocked.taskId);
    engine.markDispatched(tLocked.taskId);
    const tFree = engine.submit({ requestId: 'rec-f', sessionId: 's-free', kind: 'subrun', sideEffectClass: 'external_side_effect', sessionDir: dir });
    engine.start(tFree.taskId);
    engine.markDispatched(tFree.taskId);

    const outcomes = await reconcileUnknownOutcomesToSessionLogs({
      engine,
      resumeReport: { requeuedTaskIds: [], unknownOutcomeTaskIds: [tLocked.taskId, tFree.taskId], failedMaxAttemptTaskIds: [], timedOutSignalTaskIds: [], wokenTaskIds: [] },
      resolveSessionDirectory: () => dir,
    });
    assert.equal(outcomes.find((o) => o.taskId === tLocked.taskId)?.deferred, true);
    assert.equal(outcomes.find((o) => o.taskId === tFree.taskId)?.written, true);
    await lockedLog.close();

    // 2. compact search shows nextCursor when hit limit is reached even with incomplete=false.
    const sLog = createSessionLog({ directory: dir, id: 's-search' });
    await sLog.acquire();
    await sLog.append({ kind: 'user', text: 'needle one' });
    await sLog.append({ kind: 'assistant', text: 'needle two', toolCalls: [] });
    await sLog.close();
    let mergeCalls = 0;
    const provider = {
      name: 'mock',
      model: 'mock',
      withModel: () => provider,
      withGeneration: () => provider,
      async *stream() {
        mergeCalls += 1;
        yield { type: 'text' as const, text: 'A much longer summary text that will never shrink the tiny blocks it tries to merge together '.repeat(4) };
        yield { type: 'finish' as const, reason: 'stop' as const };
      },
    };
    const comp = createCompaction({
      directory: dir,
      id: 's-search',
      provider,
      session: createSessionLog({ directory: dir, id: 's-search' }),
      limits: { contextTokens: 4000, compactThresholdRatio: 0.75, compactRetainRatio: 0.25, resultBytes: 4096 },
      minOldGenBlocks: 2,
    });
    const tool = createCompactTool({
      compaction: () => comp,
      session: createSessionLog({ directory: dir, id: 's-search' }),
      directory: dir,
      id: 's-search',
    });
    const searchOut = await tool.run({ action: 'search', query: 'needle', limit: 1 }, { config: {} });
    assert.match(searchOut.text, /cursor=1/);

    // 3. Auto-merge suppresses repeated calls when blocks do not shrink.
    const mLog = createSessionLog({ directory: dir, id: 's-merge' });
    await mLog.acquire();
    await mLog.append({ kind: 'user', text: 'a' });
    await mLog.append({ kind: 'assistant', text: 'b', toolCalls: [] });
    await mLog.append({ kind: 'turn', status: 'completed' });
    await mLog.append({ kind: 'user', text: 'c' });
    await mLog.append({ kind: 'assistant', text: 'd', toolCalls: [] });
    await mLog.append({ kind: 'turn', status: 'completed' });
    await mLog.append({ kind: 'user', text: 'tail' });
    await mLog.close();
    const compMerge = createCompaction({
      directory: dir,
      id: 's-merge',
      provider,
      session: createSessionLog({ directory: dir, id: 's-merge' }),
      limits: { contextTokens: 4000, compactThresholdRatio: 0.75, compactRetainRatio: 0.25, resultBytes: 4096 },
      minOldGenBlocks: 2,
      promotionThreshold: 1,
    });
    await compMerge.compactRange({ fromSeq: 0, toSeq: 1, summary: 's1' });
    await compMerge.compactRange({ fromSeq: 3, toSeq: 4, summary: 's2' });
    await compMerge.advanceSurvival();
    assert.equal(await compMerge.mergeOldBlocks(), null);
    assert.equal(mergeCalls, 1);
    assert.equal(await compMerge.mergeOldBlocks(), null);
    assert.equal(mergeCalls, 1);
  } finally {
    engine.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P11 follow-up: worker regex enforces timeout, daemon disk replay paginates cleanly, and host retire closes unshared provider', async () => {
  const dir = tempDir('ligule-p11-ext-');
  const prevHome = process.env.LIGULE_HOME;
  process.env.LIGULE_HOME = join(dir, 'home');
  try {
    // 1. Worker regex search enforces time budget on quadratic (a)+$ without blocking.
    const rLog = createSessionLog({ directory: dir, id: 's-regex-to' });
    await rLog.acquire();
    for (let i = 0; i < 8; i += 1) {
      await rLog.append({ kind: 'user', text: `${'a'.repeat(32_768)}!` });
    }
    await rLog.close();
    const dummyProvider = {
      name: 'mock',
      model: 'mock',
      withModel: () => dummyProvider,
      withGeneration: () => dummyProvider,
      async *stream() { yield { type: 'finish' as const, reason: 'stop' as const }; },
    };
    const comp = createCompaction({
      directory: dir,
      id: 's-regex-to',
      provider: dummyProvider,
      session: createSessionLog({ directory: dir, id: 's-regex-to' }),
      limits: { contextTokens: 4000, compactThresholdRatio: 0.75, compactRetainRatio: 0.25, resultBytes: 2048 },
      regexSearch: runRegexSearchInWorker,
    });
    await assert.rejects(
      () => comp.searchContextDetailed({ query: '(a)+$', regex: true, regexTimeoutMs: 10 }),
      { code: 'compact_range_invalid' },
    );

    // 2. Host retire() closes unshared session provider while preserving shared host provider.
    const ws = join(dir, 'ws-close');
    mkdirSync(ws, { recursive: true });
    let closedSessionProviders = 0;
    let closedSharedProviders = 0;
    const makeSpyProvider = (onClose: () => void) => {
      const p = {
        name: 'mock',
        model: 'mock',
        withModel: () => p,
        withGeneration: () => p,
        async *stream() { yield { type: 'finish' as const, reason: 'stop' as const }; },
        close: onClose,
      };
      return p;
    };
    const sharedProvider = makeSpyProvider(() => { closedSharedProviders += 1; });
    const runtime = createRuntimeContainer();
    const fakeModelService: ModelService = {
      resolveProvider: () => makeSpyProvider(() => { closedSessionProviders += 1; }) as never,
      resolveRoleProvider: () => makeSpyProvider(() => { closedSessionProviders += 1; }) as never,
      discoverModels: async () => [],
    };
    runtime.register(MODEL_SERVICE, fakeModelService);
    const cfg = createConfig({
      user: {
        boundary: ws,
        workspaceRoot: ws,
        model: {
          services: [{ id: 's1', name: 'S1', api: 'messages', baseURL: 'http://127.0.0.1:1', apiKeyEnv: 'LIGULE_API_KEY', models: ['m1'] }],
          selection: { provider: 's1', model: 'm1' },
        },
      },
    });
    const host = createHost({ config: cfg, provider: sharedProvider, permissionControl: true, runtime });
    const conn = { notify() {}, request: async () => ({ decision: 'deny' }) };
    const created = await host.handle({
      method: 'session.create',
      params: { projectRoot: ws, initialProvider: 's1', initialModel: 'm1' },
    }, conn) as { sessionId: string };
    await host.handle({ method: 'session.close', params: { sessionId: created.sessionId } }, conn);
    assert.equal(closedSessionProviders, 1, 'unshared session provider must be closed on retire');
    assert.equal(closedSharedProviders, 0, 'shared host provider must stay open on session close');
    await host.release();

    // 3. Daemon disk-fallback session.replay paginates with afterCursor alone AND with explicit afterEventSeq.
    const daemonDir = join(dir, 'daemon');
    const wsD = join(daemonDir, 'ws');
    const sessDir = join(wsD, '.ligule', 'sessions');
    mkdirSync(sessDir, { recursive: true });
    const sid = 'disk-page-s1';
    const dLog = createSessionLog({ directory: sessDir, id: sid });
    await dLog.acquire();
    for (let i = 0; i < 4; i += 1) await dLog.append({ kind: 'user', text: `msg-${i}` });
    await dLog.close();
    const sqlitePath = join(daemonDir, 'state.sqlite');
    const server = createDaemonServer({
      instanceId: `p11-disk-${process.pid}-${Date.now()}`,
      descriptorPath: join(daemonDir, 'runtime.json'),
      sqlitePath,
      endpoint: process.platform === 'win32' ? undefined : join(daemonDir, 'daemon.sock'),
      hostFactory: (workspaceRoot, container, shared) => createHost({
        config: createConfig({
          user: {
            boundary: workspaceRoot,
            workspaceRoot,
            host: { sessionDirectory: sessDir },
            model: { api: 'messages', baseURL: 'http://127.0.0.1:1', model: 'mock' },
          },
        }),
        provider: hostProviderFromConfig(createConfig({ user: { boundary: workspaceRoot, workspaceRoot, model: { api: 'messages', baseURL: 'http://127.0.0.1:1', model: 'mock' } } })),
        permissionControl: true,
        runtime: container,
        sqlite: shared.sqlite,
        durable: shared.durable,
      }),
    });
    const desc = await server.start();
    try {
      const ui = await connectDaemonClient(desc, 'tui', { token: desc.token });
      try {
        await ui.request('workspace.register', { workspace: wsD });
        // Seed persistedCursor > event count while leaving memory replay buffer empty.
        const bridgeDb = openSqliteDatabase({ path: sqlitePath });
        try {
          const bridge = createSqliteSessionBridge({ db: bridgeDb });
          for (let i = 0; i < 10; i += 1) bridge.advanceCursor(sid);
        } finally {
          bridgeDb.close();
        }
        const p1 = await ui.request<{ frames: { cursor: number; payload: { seq: number } }[]; truncated: boolean; recoveredFromDisk: boolean; nextEventSeq: number }>('session.replay', {
          sessionId: sid,
          afterCursor: 0,
          limit: 2,
          projectRoot: wsD,
        });
        assert.equal(p1.recoveredFromDisk, true);
        assert.equal(p1.truncated, true);
        assert.deepEqual(p1.frames.map((f) => f.payload.seq), [0, 1]);
        assert.equal(p1.nextEventSeq, 1);

        const p2ByCursor = await ui.request<{ frames: { cursor: number; payload: { seq: number } }[]; recoveredFromDisk: boolean }>('session.replay', {
          sessionId: sid,
          afterCursor: p1.frames[p1.frames.length - 1]!.cursor,
          limit: 2,
          projectRoot: wsD,
        });
        assert.equal(p2ByCursor.recoveredFromDisk, true);
        assert.deepEqual(p2ByCursor.frames.map((f) => f.payload.seq), [2, 3]);

        const p2BySeq = await ui.request<{ frames: { cursor: number; payload: { seq: number } }[]; recoveredFromDisk: boolean }>('session.replay', {
          sessionId: sid,
          afterCursor: 0,
          afterEventSeq: p1.nextEventSeq,
          limit: 2,
          projectRoot: wsD,
        });
        assert.equal(p2BySeq.recoveredFromDisk, true);
        assert.deepEqual(p2BySeq.frames.map((f) => f.payload.seq), [2, 3]);
      } finally {
        ui.close();
      }
    } finally {
      await server.stop();
    }
  } finally {
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* NTFS */ }
  }
});
