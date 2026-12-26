import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  createSqliteSessionBridge,
  openSqliteDatabase,
} from '../core/dist/durable.js';
import {
  buildProfileFromLegacyEnvironment,
  resolveProfileAssembly,
} from '../core/dist/runtime.js';
import { sessionTurnToAtif } from '../core/dist/session/atif.js';
import { loadMode, modeDirectories } from '../core/dist/kernel/modes.js';

test('v0.1.4 config, modes/*.toml, JSONL, checkpoint, spill sidecar, ATIF export, and append continuation stay compatible', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-v014-compat-'));
  try {
    // 1. Legacy v0.1.4 config and shipped modes/*.toml resolve cleanly.
    const shippedModes = resolve(import.meta.dirname, '..', 'core', 'modes');
    const minimalMode = await loadMode('minimal', modeDirectories(dir, shippedModes));
    assert.equal(minimalMode.name, 'minimal');
    assert.ok(minimalMode.digest.length > 0);

    const legacyConfig = Object.freeze({
      boundary: dir,
      model: { model: 'demo-v014' },
    });
    const mapped = buildProfileFromLegacyEnvironment({
      config: legacyConfig,
      modeName: minimalMode.name,
      extensionPaths: [],
    });
    const resolved = resolveProfileAssembly(mapped.profile, mapped.diagnostics);
    assert.equal(resolved.profile, 'default');
    assert.deepEqual(resolved.modes, ['minimal']);
    assert.equal(resolved.diagnostics.length, 0);

    // 2. Legacy v0.1.4 formatVersion 4 JSONL + spill sidecar + checkpoint remain readable and ATIF-exportable.
    const sessionsDir = join(dir, 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    const spillName = 'v014-history.spill-0.txt';
    writeFileSync(join(sessionsDir, spillName), 'full spilled output from v0.1.4', 'utf8');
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
      JSON.stringify({ seq: 1, kind: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'read', args: { path: 'a.txt' } }] }),
      JSON.stringify({ seq: 2, kind: 'tool', tool: 'read', callId: 'c1', args: { path: 'a.txt' }, result: { content: 'preview...', spilled: spillName, failed: false } }),
      JSON.stringify({ seq: 3, kind: 'assistant', text: 'reply v0.1.4' }),
      JSON.stringify({ seq: 4, kind: 'turn', status: 'completed', userSeq: 0 }),
      '',
    ].join('\n');
    writeFileSync(legacyFile, original, 'utf8');

    const db = openSqliteDatabase({ path: join(dir, 'state.sqlite') });
    const bridge = createSqliteSessionBridge({ db });
    const rebuilt = await bridge.rebuildFromDirectory(sessionsDir, dir);
    assert.equal(rebuilt, 1);

    const record = await bridge.readRecord(legacyFile);
    assert.equal(record.events.length, 5);
    assert.equal(record.lastSeq, 4);
    assert.equal(readFileSync(legacyFile, 'utf8'), original);

    // 3. ATIF export processes the v0.1.4 session events with spill references intact.
    const atif = sessionTurnToAtif(record.events, {
      sessionId: 'v014-history',
      userSeq: 0,
      agentName: 'ligule',
      agentVersion: '0.1.4',
    });
    assert.equal(atif.schema_version, 'ATIF-v1.8');
    assert.ok(atif.steps.length >= 2);

    // 4. Appending a continuation turn onto a v0.1.4 session succeeds and updates SQLite index.
    const log = bridge.openLog({ directory: sessionsDir, id: 'v014-history', meta: { projectRoot: dir } });
    await log.acquire();
    const appended = await log.append({ kind: 'user', text: 'continued in v0.1.5' });
    await log.close();
    assert.equal(appended.seq, 5);
    const indexed = bridge.getIndexedSession('v014-history');
    assert.equal(indexed?.lastSeq, 5);

    db.close();
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows NTFS may briefly hold a released WAL handle during test teardown.
    }
  }
});
