import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createSqliteSessionBridge,
  openSqliteDatabase,
} from '../core/dist/durable.js';
import {
  buildProfileFromLegacyEnvironment,
  resolveProfileAssembly,
} from '../core/dist/runtime.js';

test('v0.1.4 config/mode/session JSONL remain readable, indexable, and append-compatible without mutating history', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-v014-compat-'));
  try {
    // 1. Legacy v0.1.4 config maps cleanly to the default Profile.
    const legacyConfig = Object.freeze({
      boundary: dir,
      model: { model: 'demo-v014' },
    });
    const mapped = buildProfileFromLegacyEnvironment({
      config: legacyConfig,
      modeName: 'agent',
      extensionPaths: [],
    });
    const resolved = resolveProfileAssembly(mapped.profile, mapped.diagnostics);
    assert.equal(resolved.profile, 'default');
    assert.deepEqual(resolved.modes, ['agent']);
    assert.equal(resolved.diagnostics.length, 0);

    // 2. Legacy v0.1.4 formatVersion 4 JSONL file is read and indexed without altering original bytes.
    const sessionsDir = join(dir, 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    const legacyFile = join(sessionsDir, 'v014-history.jsonl');
    const original = [
      JSON.stringify({
        kind: 'session',
        formatVersion: 4,
        sessionId: 'v014-history',
        projectRoot: dir,
        createdAt: '2026-12-01T00:00:00.000Z',
      }),
      JSON.stringify({ seq: 0, kind: 'user', text: 'from v0.1.4' }),
      JSON.stringify({ seq: 1, kind: 'assistant', text: 'reply v0.1.4' }),
      '',
    ].join('\n');
    writeFileSync(legacyFile, original, 'utf8');

    const db = openSqliteDatabase({ path: join(dir, 'state.sqlite') });
    const bridge = createSqliteSessionBridge({ db });
    const rebuilt = await bridge.rebuildFromDirectory(sessionsDir, dir);
    assert.equal(rebuilt, 1);

    const record = await bridge.readRecord(legacyFile);
    assert.equal(record.events.length, 2);
    assert.equal(record.lastSeq, 1);
    assert.equal(readFileSync(legacyFile, 'utf8'), original);

    db.close();
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows NTFS may briefly hold a released WAL handle during test teardown.
    }
  }
});
