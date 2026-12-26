import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSqliteSessionBridge } from '../dist/session/sqlite-bridge.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';

function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-session-bridge-'));
  return fn(dir).finally(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows NTFS may briefly hold a released WAL handle during test teardown.
    }
  });
}

test('sqlite session bridge mirrors appends, tracks monotonic cursors, and rebuilds from JSONL', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'state.sqlite');
    const sessionsDir = join(dir, 'sessions');
    const db = openSqliteDatabase({ path: dbPath });
    const bridge = createSqliteSessionBridge({ db });

    const log = bridge.openLog({
      directory: sessionsDir,
      id: 'sess-a',
      meta: { projectRoot: dir },
    });
    const ev0 = await log.append({ kind: 'user', text: 'hello' });
    const ev1 = await log.append({ kind: 'label', name: 'Demo Session' });
    assert.equal(ev0.seq, 0);
    assert.equal(ev1.seq, 1);

    const indexed = bridge.getIndexedSession('sess-a');
    assert.ok(indexed);
    assert.equal(indexed.id, 'sess-a');
    assert.equal(indexed.title, 'Demo Session');
    assert.equal(indexed.lastSeq, 1);
    assert.equal(bridge.currentCursor('sess-a'), 0);

    const nextCursor = bridge.advanceCursor('sess-a', 1);
    assert.ok(nextCursor > 0);
    assert.equal(bridge.currentCursor('sess-a'), nextCursor);

    // Clear SQLite index and verify rebuild from JSONL restores consistent state.
    db.exec('DELETE FROM sessions; DELETE FROM session_cursors;');
    assert.equal(bridge.getIndexedSession('sess-a'), undefined);
    const rebuilt = await bridge.rebuildFromDirectory(sessionsDir, dir);
    assert.equal(rebuilt, 1);
    const afterRebuild = bridge.getIndexedSession('sess-a');
    assert.ok(afterRebuild);
    assert.equal(afterRebuild.title, 'Demo Session');
    assert.equal(afterRebuild.lastSeq, 1);

    db.close();
  });
});

test('sqlite session bridge reads v0.1.4 JSONL records without mutating them', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'state.sqlite');
    const sessionsDir = join(dir, 'sessions');
    const legacyPath = join(sessionsDir, 'legacy-v4.jsonl');
    const db = openSqliteDatabase({ path: dbPath });
    const bridge = createSqliteSessionBridge({ db });

    // Create a realistic v0.1.4 JSONL file on disk.
    const { mkdirSync } = await import('node:fs');
    mkdirSync(sessionsDir, { recursive: true });
    const originalContent = [
      JSON.stringify({ kind: 'session', formatVersion: 4, sessionId: 'legacy-v4', projectRoot: dir, createdAt: '2026-12-01T00:00:00.000Z' }),
      JSON.stringify({ seq: 0, kind: 'user', text: 'legacy question' }),
      JSON.stringify({ seq: 1, kind: 'assistant', text: 'legacy answer' }),
      '',
    ].join('\n');
    writeFileSync(legacyPath, originalContent, 'utf8');

    const rebuilt = await bridge.rebuildFromDirectory(sessionsDir, dir);
    assert.equal(rebuilt, 1);

    const record = await bridge.readRecord(legacyPath);
    assert.equal(record.events.length, 2);
    assert.equal(record.lastSeq, 1);

    // Verify original v0.1.4 JSONL bytes are completely untouched.
    assert.equal(readFileSync(legacyPath, 'utf8'), originalContent);

    // Corrupted JSONL record belonging to this project must fail explicitly rather than being indexed as empty.
    writeFileSync(
      join(sessionsDir, 'corrupt.jsonl'),
      [
        JSON.stringify({ kind: 'session', formatVersion: 4, sessionId: 'corrupt', projectRoot: dir, createdAt: '2026-12-01T00:00:00.000Z' }),
        '{broken json line',
        '',
      ].join('\n'),
      'utf8',
    );
    await assert.rejects(
      () => bridge.rebuildFromDirectory(sessionsDir, dir),
      (error: unknown) => (error as { code?: string }).code === 'session_index_rebuild_failed',
    );

    db.close();
  });
});
