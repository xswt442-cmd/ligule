import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { connectDaemonClient, createDaemonServer, createSessionReplayBuffer } from '../dist/daemon/index.js';
import { createHost } from '../dist/host/host.js';
import { createStreamDraft } from '../dist/session/stream-draft.js';
import { sessionDirectory } from '../dist/session/list.js';

test('daemon replay falls back to persisted Session JSONL on buffer truncation and returns provisionalOutput on attach', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-daemon-replay-'));
  const provider = {
    name: 'mock-provider',
    model: 'mock-model',
    withModel: () => provider,
    withGeneration: () => provider,
    async *stream() {
      yield { type: 'text' as const, text: 'persisted answer' };
      yield { type: 'finish' as const, reason: 'stop' as const };
    },
  };
  const server = createDaemonServer({
    instanceId: `replay-${process.pid}-${Date.now()}`,
    descriptorPath: join(dir, 'runtime.json'),
    sqlitePath: join(dir, 'state.sqlite'),
    endpoint: process.platform === 'win32' ? undefined : join(dir, 'daemon.sock'),
    replayBuffer: createSessionReplayBuffer({ maxEntriesPerSession: 2 }),
    hostFactory: (workspaceRoot, container, shared) => createHost({
      config: Object.freeze({
        boundary: workspaceRoot,
        workspaceRoot,
        model: { api: 'messages', baseURL: 'http://127.0.0.1:1', model: 'mock-model' },
      }),
      provider,
      permissionControl: true,
      runtime: container,
      sqlite: shared.sqlite,
      durable: shared.durable,
    }),
  });
  const desc = await server.start();
  try {
    const client = await connectDaemonClient(desc, 'tui');
    await client.request('workspace.register', { workspace: dir });
    const created = await client.request<{ sessionId: string }>('session.create', { projectRoot: dir });
    const sessionId = created.sessionId;

    // Persist multiple events into JSONL + SQLite through the hosted Host.
    await client.request('session.label', { projectRoot: dir, sessionId, name: 'Label 1' });
    await client.request('session.label', { projectRoot: dir, sessionId, name: 'Label 2' });
    await client.request('session.label', { projectRoot: dir, sessionId, name: 'Label 3' });

    // Overflow the 2-frame in-memory replay buffer so memory replay reports truncated.
    server.publishSessionFrame(sessionId, 'delta', { text: 'd1' });
    server.publishSessionFrame(sessionId, 'delta', { text: 'd2' });
    server.publishSessionFrame(sessionId, 'delta', { text: 'd3' });
    server.publishSessionFrame(sessionId, 'delta', { text: 'd4' });

    const replayed = await client.request<{
      latestCursor: number;
      persistedCursor: number;
      recoveredFromDisk: boolean;
      frames: { cursor: number; kind: string; payload: Record<string, unknown> }[];
    }>('session.replay', { projectRoot: dir, sessionId, afterCursor: 0, limit: 50 });

    assert.equal(replayed.recoveredFromDisk, true, 'truncated memory replay must fall back to persisted Session JSONL');
    assert.ok(replayed.frames.length >= 3, 'persisted JSONL events should be returned');
    assert.ok(replayed.persistedCursor >= 3);

    // Stage a real stream-draft provisional file and verify session.attach surfaces provisionalOutput.
    const sessDir = sessionDirectory({ workspaceRoot: dir, boundary: dir });
    const draft = createStreamDraft(sessDir, sessionId, 0, (error) => { throw error; });
    await draft.append({ type: 'text', text: 'in-flight streamed tokens' });
    await draft.flush();

    const attached = await client.request<{
      provisionalOutput: { text?: string; provisional?: boolean } | null;
      latestCursor: number;
    }>('session.attach', { projectRoot: dir, sessionId, afterCursor: 0 });
    assert.ok(attached.provisionalOutput !== null);
    assert.equal(attached.provisionalOutput?.text, 'in-flight streamed tokens');
    assert.equal(attached.provisionalOutput?.provisional, true);

    await draft.discard();
    client.close();
  } finally {
    await server.stop();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows NTFS */ }
  }
});
