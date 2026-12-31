import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDaemonServer } from '@ligule/core/daemon.js';
import { createHost } from '@ligule/core';
import { attachTuiToDaemon, connectTuiClientToDaemon } from '../dist/tui/daemon-attach.js';

test('attachTuiToDaemon attaches to a running daemon and replays missed frames after reconnect', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ligule-tui-daemon-attach-'));
  const previousHome = process.env.LIGULE_HOME;
  process.env.LIGULE_HOME = home;
  const provider = {
    name: 'mock',
    model: 'mock',
    withModel: () => provider,
    withGeneration: () => provider,
    async *stream() {
      yield { type: 'text' as const, text: 'via daemon' };
      yield { type: 'finish' as const, reason: 'stop' as const };
    },
  };
  const server = createDaemonServer({
    instanceId: `tui-attach-${process.pid}-${Date.now()}`,
    sqlitePath: join(home, 'state.sqlite'),
    endpoint: process.platform === 'win32' ? undefined : join(home, 'daemon.sock'),
    hostFactory: (workspaceRoot, container, shared) => createHost({
      config: Object.freeze({
        boundary: workspaceRoot,
        workspaceRoot,
        model: { api: 'messages', baseURL: 'http://127.0.0.1:1', model: 'mock' },
      }),
      provider,
      permissionControl: true,
      runtime: container,
      sqlite: shared.sqlite,
      durable: shared.durable,
    }),
  });
  await server.start();
  try {
    const c1 = server.publishSessionFrame('s-tui', 'delta', { text: 'hello ' });
    const first = await attachTuiToDaemon('s-tui', 0);
    assert.ok(first);
    assert.equal(first.lastCursor(), c1);
    first.close();

    const c2 = server.publishSessionFrame('s-tui', 'delta', { text: 'world' });
    const reconnected = await attachTuiToDaemon('s-tui', c1);
    assert.ok(reconnected);
    assert.equal(reconnected.lastCursor(), c2);
    reconnected.close();

    // Full TuiClient bridge routes session.create + session.attach through the resident Daemon.
    const bridge = await connectTuiClientToDaemon(home);
    try {
      const created = await bridge.client.request('session.create', {}) as { sessionId: string };
      assert.ok(typeof created.sessionId === 'string' && created.sessionId.length > 0);
      server.publishSessionFrame(created.sessionId, 'event', { notify: 'approval.request', requestId: 'pending', sessionId: created.sessionId });
      const attached = await bridge.attachSession(created.sessionId, 0);
      assert.equal(typeof attached.latestCursor, 'number');
      const received: string[] = [];
      const unsubscribe = bridge.client.onRequest(message => { received.push(message.id); });
      assert.deepEqual(received, ['pending']);
      unsubscribe();
      bridge.client.onRequest(message => { received.push(message.id); });
      assert.deepEqual(received, ['pending', 'pending']);
    } finally {
      bridge.close();
    }
  } finally {
    await server.stop();
    if (previousHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = previousHome;
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows NTFS may briefly hold a released lock handle.
    }
  }
});
