import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDaemonServer } from '@ligule/core/daemon.js';
import { attachTuiToDaemon } from '../dist/tui/daemon-attach.js';

test('attachTuiToDaemon attaches to a running daemon and replays missed frames after reconnect', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ligule-tui-daemon-attach-'));
  const previousHome = process.env.LIGULE_HOME;
  process.env.LIGULE_HOME = home;
  const server = createDaemonServer({
    instanceId: `tui-attach-${process.pid}-${Date.now()}`,
    endpoint: process.platform === 'win32' ? undefined : join(home, 'daemon.sock'),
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
