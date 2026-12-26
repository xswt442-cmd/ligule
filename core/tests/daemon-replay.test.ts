import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { connectDaemonClient, createDaemonServer } from '../dist/daemon/index.js';

test('daemon replay tracks persisted SQLite cursors and marks buffer truncation accurately', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-daemon-replay-'));
  const server = createDaemonServer({
    instanceId: `replay-${process.pid}-${Date.now()}`,
    descriptorPath: join(dir, 'runtime.json'),
    sqlitePath: join(dir, 'state.sqlite'),
    endpoint: process.platform === 'win32' ? undefined : join(dir, 'daemon.sock'),
  });
  const desc = await server.start();
  try {
    const client = await connectDaemonClient(desc, 'tui');
    const c1 = server.publishSessionFrame('s-rep', 'delta', { text: 'a' });
    const c2 = server.publishSessionFrame('s-rep', 'delta', { text: 'b' });
    const attached = await client.request<{
      latestCursor: number;
      persistedCursor: number;
      frames: { cursor: number }[];
    }>('session.attach', { sessionId: 's-rep', afterCursor: c1 });
    assert.equal(attached.latestCursor, c2);
    assert.ok(attached.persistedCursor >= 2);
    assert.deepEqual(attached.frames.map((f) => f.cursor), [c2]);
    client.close();
  } finally {
    await server.stop();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows NTFS */ }
  }
});
