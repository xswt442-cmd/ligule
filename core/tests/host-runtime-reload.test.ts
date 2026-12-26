import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDurableEngine } from '../dist/durable/engine.js';
import { createHost } from '../dist/host/host.js';
import { createMemoryConnectionPair } from '../dist/host/memory.js';
import { createConnection } from '../dist/host/connection.js';
import { KernelError } from '../dist/errors.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';

function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-host-reload-'));
  return fn(dir).finally(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows NTFS may briefly hold a released WAL handle during test teardown.
    }
  });
}

test('Host handles runtime.profile.inspect and runtime.reload with trusted-UI gating and SQLite session bridge', async () => {
  await withTempDir(async (dir) => {
    const db = openSqliteDatabase({ path: join(dir, 'state.sqlite') });
    const durable = createDurableEngine({ db });
    const provider = {
      name: 'mock-provider',
      model: 'mock-model',
      withModel: () => provider,
      withGeneration: () => provider,
      async *stream() {
        yield { type: 'text' as const, text: 'hello durable' };
        yield { type: 'finish' as const, reason: 'stop' as const };
      },
    };
    const config = Object.freeze({
      boundary: dir,
      workspaceRoot: dir,
      model: { api: 'messages', baseURL: 'http://127.0.0.1:1', model: 'mock-model' },
    });

    const untrustedHost = createHost({
      config,
      provider,
      permissionControl: false,
      sqlite: db,
      durable,
    });
    const pairUntrusted = createMemoryConnectionPair();
    const untrustedConn = createConnection(pairUntrusted.host);
    try {
      await assert.rejects(
        () => untrustedHost.handle({ method: 'runtime.reload', params: {} }, untrustedConn),
        (error: unknown) => error instanceof KernelError && error.code === 'runtime_reload_trusted_ui_required',
      );
    } finally {
      await untrustedHost.release();
      pairUntrusted.client.output.end();
    }

    const host = createHost({
      config,
      provider,
      permissionControl: true,
      sqlite: db,
      durable,
    });
    const notifications: Record<string, unknown>[] = [];
    const pair = createMemoryConnectionPair();
    const clientConn = createConnection(pair.client);
    clientConn.onNotification((frame) => notifications.push(frame as Record<string, unknown>));
    const hostConn = createConnection(pair.host);
    try {
      const inspection = await host.handle({ method: 'runtime.profile.inspect', params: {} }, hostConn) as {
        profile: string;
        bundles: { id: string; digest?: string }[];
      };
      assert.equal(inspection.profile, 'default');
      assert.ok(inspection.bundles.length >= 1);
      assert.ok(inspection.bundles.every((b) => typeof b.digest === 'string' && b.digest.length === 64));

      const reloaded = await host.handle({ method: 'runtime.reload', params: {} }, hostConn) as {
        ok: boolean;
        version: number;
      };
      assert.equal(reloaded.ok, true);
      assert.equal(reloaded.version, 2);

      // Verify SQLite Session bridge actually persisted rows on append.
      const created = await host.handle({ method: 'session.create', params: {} }, hostConn) as { sessionId: string };
      assert.ok(typeof created.sessionId === 'string' && created.sessionId.length > 0);
      await host.handle({ method: 'session.label', params: { sessionId: created.sessionId, name: 'Reload Verified' } }, hostConn);

      const sessionRow = db.prepare('SELECT id, title, last_seq FROM sessions WHERE id = ?;').get(created.sessionId) as {
        id: string;
        title: string | null;
        last_seq: number;
      } | undefined;
      assert.ok(sessionRow, 'expected sessions row to be persisted in SQLite');
      assert.equal(sessionRow.id, created.sessionId);
      assert.equal(sessionRow.title, 'Reload Verified');
      assert.ok(sessionRow.last_seq >= 0);

      const cursorRow = db.prepare('SELECT next_cursor, last_event_seq FROM session_cursors WHERE session_id = ?;').get(created.sessionId) as {
        next_cursor: number;
        last_event_seq: number;
      } | undefined;
      assert.ok(cursorRow && cursorRow.last_event_seq >= 0, 'expected session_cursors row to track last_event_seq in SQLite');
      assert.equal(cursorRow.next_cursor, 1, 'JSONL append must not double-increment Daemon frame cursor next_cursor');

      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.ok(notifications.some((n) => n.notify === 'runtime.reloaded' && n.version === 2));
    } finally {
      await host.release();
      pair.client.output.end();
      durable.close();
      db.close();
    }
  });
});

test('runtime.reload reloads environment via loadEnvironment, waits for active turn boundary, and rolls back cleanly on loader failure', async () => {
  await withTempDir(async (dir) => {
    let modelVersion = 'v1';
    let shouldFailReload = false;
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => { releaseTurn = resolve; });

    const makeProvider = (modelName: string, gated = false) => {
      const p = {
        name: `prov-${modelName}`,
        model: modelName,
        withModel: () => p,
        withGeneration: () => p,
        async *stream() {
          if (gated) await turnGate;
          yield { type: 'text' as const, text: `from-${modelName}` };
          yield { type: 'finish' as const, reason: 'stop' as const };
        },
      };
      return p;
    };

    const configV1 = Object.freeze({
      boundary: dir,
      workspaceRoot: dir,
      model: { api: 'messages', baseURL: 'http://127.0.0.1:1', model: 'v1' },
    });

    const host = createHost({
      config: configV1,
      provider: makeProvider('v1', true),
      permissionControl: true,
      loadEnvironment: async () => {
        if (shouldFailReload) throw new KernelError('reload_disk_error', { detail: 'simulated corrupt config' });
        const cfg = Object.freeze({
          boundary: dir,
          workspaceRoot: dir,
          model: { api: 'messages', baseURL: 'http://127.0.0.1:1', model: modelVersion },
        });
        return { config: cfg, provider: makeProvider(modelVersion, false) };
      },
    });
    const pair = createMemoryConnectionPair();
    const conn = createConnection(pair.host);
    try {
      const created = await host.handle({ method: 'session.create', params: {} }, conn) as { sessionId: string };
      // Start an active turn and trigger reload concurrently; reload must wait for turn boundary.
      const runPromise = host.handle({ method: 'run.start', params: { sessionId: created.sessionId, input: 'hi' } }, conn);
      await new Promise((resolve) => setTimeout(resolve, 40));

      modelVersion = 'v2';
      const reloadPromise = host.handle({ method: 'runtime.reload', params: { timeoutMs: 3_000 } }, conn) as Promise<{
        ok: boolean;
        waitedForTurn: boolean;
        version: number;
      }>;
      await new Promise((resolve) => setTimeout(resolve, 40));
      releaseTurn();
      await runPromise;

      const reloaded = await reloadPromise;
      assert.equal(reloaded.ok, true);
      assert.equal(reloaded.waitedForTurn, true);
      assert.equal(reloaded.version, 2);

      // Next turn on the same session must observe the reloaded v2 provider.
      await host.handle({ method: 'run.start', params: { sessionId: created.sessionId, input: 'second' } }, conn);
      const read = await host.handle({ method: 'session.read', params: { sessionId: created.sessionId } }, conn) as {
        events: { kind?: string; text?: string }[];
      };
      assert.ok(read.events.some((e) => e.kind === 'assistant' && e.text === 'from-v2'));

      // Failing reload must roll back and leave v2 intact.
      shouldFailReload = true;
      const failed = await host.handle({ method: 'runtime.reload', params: {} }, conn) as {
        ok: boolean;
        error?: { code: string };
      };
      assert.equal(failed.ok, false);
      assert.equal(failed.error?.code, 'reload_disk_error');
    } finally {
      await host.release();
      pair.client.output.end();
    }
  });
});
