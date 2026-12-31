import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDaemonServer, connectDaemonClient } from '../core/dist/daemon.js';

test('F2: dual-workspace Daemon routes session.read without projectRoot and strips routing projectRoot for operation.start', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ligule-p4-f2-'));
  const home = join(root, 'home');
  const wsA = join(root, 'wsA');
  const wsB = join(root, 'wsB');
  await mkdir(home, { recursive: true });
  await mkdir(wsA, { recursive: true });
  await mkdir(wsB, { recursive: true });
  const prevHome = process.env.LIGULE_HOME;
  process.env.LIGULE_HOME = home;

  const daemon = await createDaemonServer({ idleExitMs: 60_000 });
  const desc = await daemon.start();
  const c1 = await connectDaemonClient(desc, 'tui', { token: desc.token });
  const c2 = await connectDaemonClient(desc, 'tui', { token: desc.token });

  try {
    await c1.request('workspace.register', { workspace: wsA });
    await c2.request('workspace.register', { workspace: wsB });

    const created = await c2.request<{ sessionId: string }>('session.create', { projectRoot: wsB });
    const sessionId = created.sessionId;

    // 1. Read with explicit projectRoot succeeds
    const withRoot = await c2.request<{ sessionId: string }>('session.read', { projectRoot: wsB, sessionId });
    assert.equal(withRoot.sessionId, sessionId);

    // 2. Read omitting projectRoot routes via session owner (wsB), not first workspace (wsA)
    const withoutRoot = await c2.request<{ sessionId: string }>('session.read', { sessionId });
    assert.equal(withoutRoot.sessionId, sessionId);

    // 3. operation.start with routing projectRoot succeeds (stripped before Host strict validation)
    //    (we expect either success or domain error, NOT protocol_args_invalid)
    const opResult = await c2.request('operation.start', {
      projectRoot: wsB,
      sessionId,
      command: 'node --version',
    }).then(
      () => ({ ok: true, code: '' }),
      (err: unknown) => ({ ok: false, code: (err as { code?: string }).code ?? '' }),
    );
    assert.notEqual(opResult.code, 'protocol_args_invalid');

    // 4. Unknown extra field MUST still be rejected by Host strict schema validation
    await assert.rejects(
      c2.request('operation.start', {
        projectRoot: wsB,
        sessionId,
        command: 'node --version',
        unexpectedExtraField: true,
      }),
      (err: unknown) => (err as { code?: string }).code === 'protocol_args_invalid',
    );
  } finally {
    c1.close();
    c2.close();
    await daemon.stop();
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    await rm(root, { recursive: true, force: true });
  }
});

test('F3 & S6: direct Host session.attach bounds oversized single event and reports nextEventSeq and truncated', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ligule-p4-f3-'));
  const home = join(root, 'home');
  const ws = join(root, 'ws');
  const sessDir = join(ws, '.ligule', 'sessions');
  await mkdir(home, { recursive: true });
  await mkdir(sessDir, { recursive: true });
  const prevHome = process.env.LIGULE_HOME;
  process.env.LIGULE_HOME = home;

  const { createHost } = await import('../core/dist/host/host.js');
  const { loadConfigLayers } = await import('../core/dist/kernel/config-file.js');
  const { createConfig } = await import('../core/dist/kernel/config.js');
  const { createConfigStore } = await import('../core/dist/kernel/config-store.js');
  const { MESSAGES_CAPABILITIES } = await import('../core/dist/index.js');

  const sid = 'p4-big-session';
  const header = JSON.stringify({
    kind: 'session',
    formatVersion: 5,
    sessionId: sid,
    projectRoot: ws,
    createdAt: '2026-12-29T00:00:00.000Z',
  });
  const bigEvent = JSON.stringify({ seq: 0, kind: 'user', text: 'A'.repeat(5 * 1024 * 1024) });
  const tailEvent = JSON.stringify({ seq: 1, kind: 'user', text: 'tail message' });
  await writeFile(join(sessDir, `${sid}.jsonl`), `${header}\n${bigEvent}\n${tailEvent}\n`, 'utf8');

  const layers = await loadConfigLayers({ projectRoot: ws, userHome: home });
  const config = createConfig({
    ...layers,
    user: {
      ...layers.user,
      boundary: ws,
      workspaceRoot: ws,
      host: { sessionDirectory: sessDir },
    },
  });
  const host = createHost({
    boundary: ws,
    workspaceRoot: ws,
    config,
    provider: {
      name: 'stub',
      model: 'stub-model',
      capabilities: MESSAGES_CAPABILITIES,
      withModel() { return this; },
      withGeneration() { return this; },
      async *stream() { yield { type: 'text', text: 'ok' }; },
    } as never,
    policy: config.policy as never,
    layers,
    store: createConfigStore({ projectRoot: ws, userHome: home, layers }),
    loadEnvironment: async () => ({
      config,
      provider: {
        name: 'stub',
        model: 'stub-model',
        capabilities: MESSAGES_CAPABILITIES,
        withModel() { return this; },
        withGeneration() { return this; },
        async *stream() { yield { type: 'text', text: 'ok' }; },
      } as never,
      policy: config.policy as never,
      layers,
      store: createConfigStore({ projectRoot: ws, userHome: home, layers }),
    }),
  } as unknown as Parameters<typeof createHost>[0]);
  const conn = { notify() {}, request: async () => ({ decision: 'unavailable', code: 'test' }) };
  try {
    const page1 = await host.handle({
      method: 'session.attach',
      params: { projectRoot: ws, sessionId: sid, afterCursor: 0 },
    }, conn) as {
      sessionId: string;
      frames: { cursor: number; kind: string; payload: Record<string, unknown> }[];
      truncated: boolean;
      nextEventSeq?: number | null;
    };
    assert.equal(page1.sessionId, sid);
    assert.equal(page1.frames.length, 1);
    assert.equal(page1.frames[0]?.payload.truncated, true);
    assert.equal(page1.truncated, true);
    assert.equal(page1.nextEventSeq, 0);
    assert.equal(Buffer.byteLength(JSON.stringify(page1), 'utf8') < 4 * 1024 * 1024, true);

    const page2 = await host.handle({
      method: 'session.replay',
      params: {
        projectRoot: ws,
        sessionId: sid,
        afterCursor: page1.frames[0]!.cursor,
        afterEventSeq: page1.nextEventSeq ?? undefined,
      },
    }, conn) as {
      frames: { cursor: number; kind: string; payload: Record<string, unknown> }[];
      truncated: boolean;
    };
    assert.equal(page2.frames.length, 1);
    assert.equal(page2.frames[0]?.payload.text, 'tail message');
    assert.equal(page2.truncated, false);
  } finally {
    await (host as unknown as { close?: () => Promise<void> }).close?.();
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    await rm(root, { recursive: true, force: true });
  }
});

test('R07: replay buffer separates hasMore from evicted truncated across 101 in-memory events', async () => {
  const { createSessionReplayBuffer } = await import('../core/dist/daemon/replay.js');
  const buf = createSessionReplayBuffer({ maxEntriesPerSession: 512 });
  for (let i = 0; i < 101; i += 1) {
    buf.append('s-101', 'event', { seq: i, text: `msg-${i}` });
  }
  const p1 = buf.replay('s-101', 0, 100);
  assert.equal(p1.frames.length, 100);
  assert.equal(p1.latestCursor, 101);
  assert.equal(p1.truncated, false);
  assert.equal(p1.hasMore, true);
  assert.equal(p1.nextCursor, 100);

  const p2 = buf.replay('s-101', p1.nextCursor, 100);
  assert.equal(p2.frames.length, 1);
  assert.equal(p2.frames[0]?.cursor, 101);
  assert.equal(p2.truncated, false);
  assert.equal(p2.hasMore, false);
});

test('R07: dual-workspace Daemon rejects conflicting projectRoot and ambiguous multi-workspace client', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ligule-p10-r07-'));
  const home = join(root, 'home');
  const wsA = join(root, 'wsA');
  const wsB = join(root, 'wsB');
  await mkdir(home, { recursive: true });
  await mkdir(wsA, { recursive: true });
  await mkdir(wsB, { recursive: true });
  const prevHome = process.env.LIGULE_HOME;
  process.env.LIGULE_HOME = home;

  const daemon = await createDaemonServer({ idleExitMs: 60_000 });
  const desc = await daemon.start();
  const c1 = await connectDaemonClient(desc, 'tui', { token: desc.token });
  try {
    await c1.request('workspace.register', { workspace: wsA });
    await c1.request('workspace.register', { workspace: `${wsA}/` });
    await c1.request('sessions.list', {});
    await c1.request('workspace.register', { workspace: wsB });
    const created = await c1.request<{ sessionId: string }>('session.create', { projectRoot: wsB });

    // Conflicting explicit projectRoot (wsA) for session owned by wsB must fail with workspace_mismatch
    await assert.rejects(
      c1.request('session.read', { projectRoot: wsA, sessionId: created.sessionId }),
      (err: unknown) => (err as { code?: string }).code === 'workspace_mismatch',
    );
    await assert.rejects(
      c1.request('session.replay', { projectRoot: wsA, sessionId: created.sessionId, afterCursor: 0 }),
      (err: unknown) => (err as { code?: string }).code === 'workspace_mismatch',
    );

    // Ambiguous request with no projectRoot and no session owner on multi-workspace client must fail with workspace_ambiguous
    await assert.rejects(
      c1.request('storage.inspect', {}),
      (err: unknown) => (err as { code?: string }).code === 'workspace_ambiguous',
    );
  } finally {
    c1.close();
    await daemon.stop();
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    await rm(root, { recursive: true, force: true });
  }
});
