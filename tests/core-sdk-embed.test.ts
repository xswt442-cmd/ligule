import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  connectDaemonClient,
  createDaemonServer,
} from '../core/dist/daemon.js';
import {
  createDurableEngine,
  openSqliteDatabase,
} from '../core/dist/durable.js';
import {
  createRuntimeContainer,
  MEMORY_SERVICE,
  MODEL_SERVICE,
  registerDefaultRuntimeServices,
} from '../core/dist/runtime.js';

test('embedded @ligule/core public SDK exports initialize container, SQLite, durable engine, and daemon cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-sdk-embed-'));
  try {
    // 1. Runtime container + 7 default seams.
    const container = createRuntimeContainer('root');
    registerDefaultRuntimeServices(container);
    assert.ok(container.resolve(MODEL_SERVICE).resolveProvider);
    assert.equal(container.resolve(MEMORY_SERVICE).enabled, false);

    // 2. Temporary SQLite WAL DB + durable idempotent submit.
    const db = openSqliteDatabase({ path: join(dir, 'state.sqlite') });
    assert.equal(db.journalMode(), 'wal');
    const engine = createDurableEngine({ db });
    const first = engine.submit({ requestId: 'embed-1', sessionId: 's-embed', kind: 'turn' });
    const second = engine.submit({ requestId: 'embed-1', sessionId: 's-embed', kind: 'turn' });
    assert.equal(first.deduplicated, false);
    assert.equal(second.deduplicated, true);
    assert.equal(second.taskId, first.taskId);

    // 3. Resident daemon start, ping, and graceful shutdown.
    const server = createDaemonServer({
      instanceId: `embed-${process.pid}-${Date.now()}`,
      descriptorPath: join(dir, 'runtime.json'),
      endpoint: process.platform === 'win32' ? undefined : join(dir, 'daemon.sock'),
      onCheckpoint: () => db.checkpoint('PASSIVE'),
    });
    const desc = await server.start();
    const client = await connectDaemonClient(desc, 'cli');
    const pong = await client.request<{ pong: boolean }>('ping');
    assert.equal(pong.pong, true);

    client.close();
    await server.stop();
    engine.close();
    db.close();
    container.dispose();
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows NTFS may briefly hold a released WAL handle during test teardown.
    }
  }
});
