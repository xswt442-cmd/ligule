import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ACP_PROTOCOL_VERSION, startAcpServer } from '../dist/acp.js';
import { connectDaemonClient, createDaemonServer } from '../dist/daemon/index.js';
import { createHost } from '../dist/host/host.js';
import { createSessionLog } from '../dist/session/session.js';
import { setTrusted } from '../dist/kernel/workspace-trust.js';

test('P11 B1: session.replay nextCursor tracks byte-trimmed frames across 30 x 9KB events with zero gaps or duplicates', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ligule-p11-b1-'));
  const ws = join(dir, 'ws');
  await mkdir(ws, { recursive: true });
  const provider = {
    name: 'mock',
    model: 'mock',
    withModel() { return this; },
    withGeneration() { return this; },
    async *stream() { yield { type: 'finish' as const, reason: 'stop' as const }; },
  };
  const server = createDaemonServer({
    instanceId: `p11-b1-${process.pid}-${Date.now()}`,
    descriptorPath: join(dir, 'runtime.json'),
    sqlitePath: join(dir, 'state.sqlite'),
    endpoint: process.platform === 'win32' ? undefined : join(dir, 'daemon.sock'),
    hostFactory: (workspaceRoot, container, shared) => createHost({
      config: Object.freeze({
        boundary: workspaceRoot,
        workspaceRoot,
        model: { api: 'messages', baseURL: 'http://127.0.0.1:1', model: 'mock' },
      }),
      provider,
      runtime: container,
      sqlite: shared.sqlite,
      durable: shared.durable,
    }),
  });
  const desc = await server.start();
  try {
    const client = await connectDaemonClient(desc, 'tui');
    await client.request('workspace.register', { workspace: ws });
    const { sessionId } = await client.request<{ sessionId: string }>('session.create', { projectRoot: ws });

    // Publish 30 x 9 KB frames directly into the daemon replay buffer.
    const big = 'x'.repeat(9 * 1024);
    for (let i = 0; i < 30; i += 1) {
      server.replayBuffer.append(sessionId, 'event', { notify: 'event', seq: i, text: `frame-${i}:${big}` });
    }

    const collected: number[] = [];
    let afterCursor = 0;
    let pages = 0;
    while (pages < 20) {
      pages += 1;
      const page = await client.request<{
        frames: { cursor: number; kind: string; payload: Record<string, unknown> }[];
        hasMore?: boolean;
        truncated?: boolean;
        nextCursor?: number;
      }>('session.replay', { projectRoot: ws, sessionId, afterCursor, limit: 100 });
      const rawBytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
      assert.ok(rawBytes < 128 * 1024, `replay page exceeded 128 KiB: ${rawBytes}`);
      assert.ok(page.frames.length > 0, 'replay page must make forward progress');
      for (const frame of page.frames) {
        if (typeof frame.payload.seq === 'number') {
          collected.push(frame.payload.seq);
        }
      }
      const expectedNext = page.frames[page.frames.length - 1]!.cursor;
      assert.equal(page.nextCursor, expectedNext, 'nextCursor must match last delivered frame cursor after byte trimming');
      afterCursor = page.nextCursor!;
      if (page.hasMore !== true && page.truncated !== true) break;
    }

    assert.ok(pages > 1, '30 x 9KB frames should span multiple byte-budgeted pages');
    assert.deepEqual(collected, Array.from({ length: 30 }, (_, i) => i));
    server.replayBuffer.append(sessionId, 'event', { notify: 'event', seq: 30, text: 'x'.repeat(110_000) });
    const finalPage = await client.request<{ frames: { payload: Record<string, unknown> }[]; hasMore: boolean; truncated: boolean }>('session.replay', { projectRoot: ws, sessionId, afterCursor });
    assert.equal(finalPage.frames.length, 1);
    assert.equal(finalPage.frames[0]?.payload.contentTruncated, true);
    assert.equal(finalPage.hasMore, false);
    assert.equal(finalPage.truncated, false);
    client.close();
  } finally {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('P11 B3: session.attach budgets pendingInteractions and keeps full frame strictly under 128 KiB', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ligule-p11-b3-'));
  const ws = join(dir, 'ws');
  await mkdir(ws, { recursive: true });
  const provider = {
    name: 'mock',
    model: 'mock',
    withModel() { return this; },
    withGeneration() { return this; },
    async *stream() { yield { type: 'finish' as const, reason: 'stop' as const }; },
  };
  const server = createDaemonServer({
    instanceId: `p11-b3-${process.pid}-${Date.now()}`,
    descriptorPath: join(dir, 'runtime.json'),
    sqlitePath: join(dir, 'state.sqlite'),
    endpoint: process.platform === 'win32' ? undefined : join(dir, 'daemon.sock'),
    hostFactory: (workspaceRoot, container, shared) => createHost({
      config: Object.freeze({
        boundary: workspaceRoot,
        workspaceRoot,
        model: { api: 'messages', baseURL: 'http://127.0.0.1:1', model: 'mock' },
      }),
      provider,
      runtime: container,
      sqlite: shared.sqlite,
      durable: shared.durable,
    }),
  });
  const desc = await server.start();
  try {
    const client = await connectDaemonClient(desc, 'tui');
    await client.request('workspace.register', { workspace: ws });
    const { sessionId } = await client.request<{ sessionId: string }>('session.create', { projectRoot: ws });

    for (let i = 0; i < 20; i += 1) {
      server.replayBuffer.append(sessionId, 'event', { notify: 'event', seq: i, text: 'f'.repeat(8 * 1024) });
    }
    // Seed an oversized waiting_signal approval task (> 80 KB checkpoint)
    const now = Date.now();
    server.durable.store.insertTask({
      id: 'big-approval-task',
      kind: 'tool',
      ownerSessionId: sessionId,
      status: 'waiting_signal',
      phase: 'approval',
      checkpoint: {
        kind: 'approval',
        requestId: 'req-big-1',
        sessionId,
        tool: 'write_file',
        args: { content: 'A'.repeat(90 * 1024) },
      },
      sideEffectClass: 'external_side_effect',
      dispatched: false,
      attempt: 0,
      maxAttempts: 1,
      wakeAt: null,
      signalKey: null,
      signalPayload: null,
      signalTimeoutAt: null,
      parentTaskId: null,
      outcome: null,
      ownerId: null,
      ownerPid: null,
      leaseExpiresAt: null,
      reconciledAt: null,
      sessionDir: null,
      createdAt: now,
      updatedAt: now,
    });

    server.parkPendingInteraction({ sessionId, requestId: 'req-summary-only', kind: 'approval', tool: 'write_file', summary: { command: 'write' } });

    const attached = await client.request<{
      pendingInteractions: { requestId?: string; incomplete?: boolean; detailsAvailable?: boolean }[];
      frames: unknown[];
    }>('session.attach', { projectRoot: ws, sessionId, afterCursor: 0 });
    const rawBytes = Buffer.byteLength(JSON.stringify(attached), 'utf8');
    assert.ok(rawBytes < 128 * 1024, `attach frame exceeded 128 KiB: ${rawBytes}`);
    assert.equal(attached.pendingInteractions.length, 2);
    for (const requestId of ['req-big-1', 'req-summary-only']) {
      const pending = attached.pendingInteractions.find(item => item.requestId === requestId);
      assert.equal(pending?.incomplete, true);
      assert.equal(pending?.detailsAvailable, true);
    }
    client.close();
  } finally {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('P11 B5: ACP session/load paginates and replays all 215 user messages chronologically without drops', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ligule-p11-b5-'));
  const prevHome = process.env.LIGULE_HOME;
  const prevKey = process.env.LIGULE_TEST_ACP_P11_KEY;
  process.env.LIGULE_HOME = join(dir, 'home');
  process.env.LIGULE_TEST_ACP_P11_KEY = 'dummy';
  const ws = join(dir, 'ws');
  const sessionDir = join(ws, '.ligule', 'sessions');
  await Promise.all([mkdir(sessionDir, { recursive: true }), mkdir(process.env.LIGULE_HOME, { recursive: true })]);
  await setTrusted(ws, true);
  await writeFile(
    join(ws, '.ligule', 'config.toml'),
    `[host]\nsessionDirectory = ${JSON.stringify(sessionDir)}\n[model]\napi = "chat-completions"\nbaseURL = "http://127.0.0.1:1/v1"\nmodel = "test-model"\napiKeyEnv = "LIGULE_TEST_ACP_P11_KEY"\n`,
    'utf8',
  );
  const sessionId = 'acp-long-215';
  const log = createSessionLog({ directory: sessionDir, id: sessionId });
  await log.acquire();
  try {
    for (let i = 1; i <= 215; i += 1) {
      await log.append({ kind: 'user', text: `msg-${i}` });
      if (i === 17) {
        await log.append({ kind: 'assistant', text: 'Reading', toolCalls: [
          { id: 'a', name: 'read', args: {} }, { id: 'b', name: 'read', args: {} },
        ] });
        await log.append({ kind: 'tool', tool: 'read', callId: 'b', args: {},
          result: { content: 'missing', failed: true, code: 'file_missing' } });
        await log.append({ kind: 'tool', tool: 'read', callId: 'a', args: {}, result: { content: 'ok' } });
      }
    }
  } finally {
    await log.close();
  }

  const input = new PassThrough();
  const output = new PassThrough();
  const rl = createInterface({ input: output });
  const replay: unknown[] = [];
  const updates: string[] = [];
  let resolveLoad!: (obj: Record<string, unknown>) => void;
  const loadPromise = new Promise<Record<string, unknown>>((resolve) => { resolveLoad = resolve; });
  rl.on('line', (line) => {
    const msg = JSON.parse(line) as { id?: number; method?: string; params?: { update?: { sessionUpdate?: string; content?: { text?: string } } } };
    if (msg.method === 'session/update') replay.push(msg.params?.update);
    if (msg.method === 'session/update' && msg.params?.update?.sessionUpdate === 'user_message_chunk' && typeof msg.params.update.content?.text === 'string') {
      updates.push(msg.params.update.content.text);
    }
    if (msg.id === 2) resolveLoad(msg as unknown as Record<string, unknown>);
  });

  const serverPromise = startAcpServer({ projectRoot: ws, version: '0.1.10-test', input, output });
  try {
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: ACP_PROTOCOL_VERSION } })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId, cwd: ws } })}\n`);
    const loaded = await loadPromise;
    assert.equal(loaded.error, undefined, JSON.stringify(loaded));
    assert.deepEqual(updates, Array.from({ length: 215 }, (_, i) => `msg-${i + 1}`));
    assert.equal(replay.length, 220);
    assert.deepEqual(replay.slice(16, 22), [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'msg-17' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reading' } },
      { sessionUpdate: 'tool_call', toolCallId: 'a', title: 'read', status: 'in_progress' },
      { sessionUpdate: 'tool_call', toolCallId: 'b', title: 'read', status: 'in_progress' },
      { sessionUpdate: 'tool_call_update', toolCallId: 'b', title: 'read', status: 'failed', code: 'file_missing' },
      { sessionUpdate: 'tool_call_update', toolCallId: 'a', title: 'read', status: 'completed' },
    ]);
  } finally {
    input.end();
    await serverPromise.catch(() => {});
    rl.close();
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    if (prevKey === undefined) delete process.env.LIGULE_TEST_ACP_P11_KEY;
    else process.env.LIGULE_TEST_ACP_P11_KEY = prevKey;
    await rm(dir, { recursive: true, force: true });
  }
});
