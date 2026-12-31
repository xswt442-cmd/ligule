import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ACP_PROTOCOL_VERSION, startAcpServer } from '../dist/acp.js';
import { connectDaemonClient, createDaemonServer } from '../dist/daemon/index.js';
import { KernelError } from '../dist/errors.js';
import { createHost } from '../dist/host/host.js';
import { setTrusted } from '../dist/kernel/workspace-trust.js';
import { createSessionLog } from '../dist/session/session.js';

test('P12 B3: session.attach enforces strict < 128 KiB frame budget across 30k/60k/100k event + 42k approval matrix and blocks incomplete allow', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ligule-p12-b3-'));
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
    instanceId: `p12-b3-${process.pid}-${Date.now()}`,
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
    const matrix: [number, number][] = [
      [30_000, 42_000],
      [60_000, 42_000],
      [100_000, 0],
      [100_000, 42_000],
    ];
    for (let idx = 0; idx < matrix.length; idx += 1) {
      const [eventChars, approvalChars] = matrix[idx]!;
      const { sessionId } = await client.request<{ sessionId: string }>('session.create', { projectRoot: ws });
      server.replayBuffer.append(sessionId, 'event', {
        notify: 'event',
        seq: idx + 1,
        text: '中'.repeat(Math.floor(eventChars / 3)) + 'a'.repeat(eventChars - Math.floor(eventChars / 3)),
      });
      if (approvalChars > 0) {
        const now = Date.now();
        server.durable.store.insertTask({
          id: `b3-task-${idx}`,
          kind: 'tool',
          ownerSessionId: sessionId,
          status: 'waiting_signal',
          phase: 'approval',
          checkpoint: {
            kind: 'approval',
            requestId: `b3-req-${idx}`,
            sessionId,
            tool: 'write_file',
            args: { content: 'B'.repeat(approvalChars) },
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
      }
      const attached = await client.request<{ frames: unknown[]; pendingInteractions: unknown[] }>(
        'session.attach',
        { projectRoot: ws, sessionId, afterCursor: 0 },
      );
      const bytes = Buffer.byteLength(JSON.stringify(attached), 'utf8');
      assert.ok(bytes < 128 * 1024, `matrix ${eventChars}+${approvalChars} exceeded 128 KiB: ${bytes}`);
      assert.equal(attached.frames.length >= 1, true);
      if (approvalChars > 0) {
        await assert.rejects(
          () => client.request('approval.respond', {
            sessionId,
            requestId: `b3-req-${idx}`,
            incomplete: true,
            response: { decision: 'allow' },
          }),
          (err: unknown) => err instanceof KernelError && err.code === 'approval_details_required',
        );
      }
    }
    client.close();
  } finally {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('P12 B5: ACP session/load replays every message including seq 0 for 198, 199, 200, 201, 399, 400 inputs', async () => {
  const counts = [198, 199, 200, 201, 399, 400];
  for (const count of counts) {
    const dir = await mkdtemp(join(tmpdir(), `ligule-p12-b5-${count}-`));
    const prevHome = process.env.LIGULE_HOME;
    const prevKey = process.env.LIGULE_TEST_ACP_P12_KEY;
    process.env.LIGULE_HOME = join(dir, 'home');
    process.env.LIGULE_TEST_ACP_P12_KEY = 'dummy';
    const ws = join(dir, 'ws');
    const sessionDir = join(ws, '.ligule', 'sessions');
    await Promise.all([mkdir(sessionDir, { recursive: true }), mkdir(process.env.LIGULE_HOME, { recursive: true })]);
    await setTrusted(ws, true);
    await writeFile(
      join(ws, '.ligule', 'config.toml'),
      `[host]\nsessionDirectory = ${JSON.stringify(sessionDir)}\n[model]\napi = "chat-completions"\nbaseURL = "http://127.0.0.1:1/v1"\nmodel = "test-model"\napiKeyEnv = "LIGULE_TEST_ACP_P12_KEY"\n`,
      'utf8',
    );
    const sessionId = `acp-seq0-${count}`;
    const log = createSessionLog({ directory: sessionDir, id: sessionId });
    await log.acquire();
    try {
      for (let i = 0; i < count; i += 1) {
        await log.append({ kind: 'user', text: `msg-${i}` });
      }
    } finally {
      await log.close();
    }
    const input = new PassThrough();
    const output = new PassThrough();
    const rl = createInterface({ input: output });
    const updates: string[] = [];
    let resolveLoad!: (obj: Record<string, unknown>) => void;
    const loadPromise = new Promise<Record<string, unknown>>((resolve) => { resolveLoad = resolve; });
    rl.on('line', (line) => {
      const msg = JSON.parse(line) as { id?: number; method?: string; params?: { update?: { sessionUpdate?: string; content?: { text?: string } } } };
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
      assert.equal(loaded.error, undefined, `count=${count} error=${JSON.stringify(loaded.error)}`);
      assert.equal(updates.length, count, `count=${count} dropped ${count - updates.length} message(s); first=${updates[0]}`);
      assert.equal(updates[0], 'msg-0', `count=${count} missed seq 0`);
      assert.equal(updates[updates.length - 1], `msg-${count - 1}`);
    } finally {
      input.end();
      await serverPromise.catch(() => {});
      rl.close();
      if (prevHome === undefined) delete process.env.LIGULE_HOME;
      else process.env.LIGULE_HOME = prevHome;
      if (prevKey === undefined) delete process.env.LIGULE_TEST_ACP_P12_KEY;
      else process.env.LIGULE_TEST_ACP_P12_KEY = prevKey;
      await rm(dir, { recursive: true, force: true });
    }
  }
});
