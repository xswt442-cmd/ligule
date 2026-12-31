import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';

test('SQLite v1 database upgrades atomically to v2 preserving existing rows and enforcing v2 constraints', () => {
  const scratch = join(process.cwd(), 'testplace', 'tmp');
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, 'sqlite-v2-'));
  let db: ReturnType<typeof openSqliteDatabase> | undefined;
  try {
    const dbPath = join(dir, 'state.sqlite');
    db = openSqliteDatabase({ path: dbPath });

    // Start at v1 only.
    const v1 = applyMigrations(db, [CORE_SCHEMA_MIGRATIONS[0]]);
    assert.equal(v1.currentVersion, 1);
    assert.deepEqual(v1.appliedVersions, [1]);

    db.prepare(`
      INSERT INTO sessions (id, workspace_identity, project_root, title, format_version, created_at, updated_at, last_seq)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?);
    `).run('s-legacy', 'ws-legacy', dir, 'Legacy Session', 5, '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z', 7);
    db.prepare(`
      INSERT INTO durable_tasks (id, kind, owner_session_id, status, phase, checkpoint_json, side_effect_class, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);
    `).run('t-legacy', 'turn', 's-legacy', 'completed', 'done', '{}', 'none', 1000, 1001);

    // Upgrade to v2.
    const v2 = applyMigrations(db, CORE_SCHEMA_MIGRATIONS.slice(0, 2));
    assert.equal(v2.currentVersion, 2);
    assert.deepEqual(v2.appliedVersions, [2]);

    // Upgrade to v3.
    const v3 = applyMigrations(db, CORE_SCHEMA_MIGRATIONS.slice(0, 3));
    assert.equal(v3.currentVersion, 3);
    assert.deepEqual(v3.appliedVersions, [3]);

    // Upgrade to v4.
    const v4 = applyMigrations(db, CORE_SCHEMA_MIGRATIONS.slice(0, 4));
    assert.equal(v4.currentVersion, 4);
    assert.deepEqual(v4.appliedVersions, [4]);
    const tombstoneCols = db.prepare('PRAGMA table_info(memory_tombstones);').all() as { name: string }[];
    assert.ok(tombstoneCols.some((c) => c.name === 'forgotten_extraction_ids_json'));

    // Upgrade to v5.
    const v5 = applyMigrations(db, CORE_SCHEMA_MIGRATIONS.slice(0, 5));
    assert.equal(v5.currentVersion, 5);
    assert.deepEqual(v5.appliedVersions, [5]);
    const tableNames = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table';").all() as { name: string }[]).map((r) => r.name),
    );
    for (const table of ['worktrees', 'team_tasks', 'team_messages', 'goals']) {
      assert.ok(tableNames.has(table), `missing table ${table}`);
    }

    // Upgrade to v6.
    const v6 = applyMigrations(db, CORE_SCHEMA_MIGRATIONS.slice(0, 6));
    assert.equal(v6.currentVersion, 6);
    assert.deepEqual(v6.appliedVersions, [6]);
    const v6Tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table';").all() as { name: string }[]).map((r) => r.name),
    );
    for (const table of [
      'automations',
      'automation_deliveries',
      'im_messages',
      'im_receipts',
      'harness_eval_candidates',
      'harness_eval_runs',
      'harness_eval_audit',
      'harness_eval_active',
    ]) {
      assert.ok(v6Tables.has(table), `missing v6 table ${table}`);
    }

    const upgraded = applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
    assert.equal(upgraded.currentVersion, CORE_SCHEMA_MIGRATIONS.length);
    assert.deepEqual(upgraded.appliedVersions, [7, 8]);
    const inboundColumns = db.prepare('PRAGMA table_info(im_messages);').all() as { name: string }[];
    assert.ok(inboundColumns.some(column => column.name === 'body'));
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_durable_submissions_task_created';").get());

    // Existing v1 rows survive untouched.
    const sessionRow = db.prepare('SELECT id, title, last_seq FROM sessions WHERE id = ?;').get('s-legacy') as { id: string; title: string; last_seq: number };
    assert.deepEqual({ ...sessionRow }, { id: 's-legacy', title: 'Legacy Session', last_seq: 7 });
    const taskRow = db.prepare('SELECT id, status FROM durable_tasks WHERE id = ?;').get('t-legacy') as { id: string; status: string };
    assert.deepEqual({ ...taskRow }, { id: 't-legacy', status: 'completed' });

    // All three v2 tables are writable and enforce constraints.
    db.prepare(`
      INSERT INTO cache_ledger (
        id, session_id, purpose, provider, model, prefix_hash, tools_hash, history_head_hash,
        input_tokens, hit_input_tokens, hit_rate, attribution, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    `).run('c-1', 's-legacy', 'agent', 'messages', 'claude', 'ph', 'th', 'hh', 100, 90, 0.9, 'initial', 2000);

    db.prepare(`
      INSERT INTO memory_extractions (
        id, session_id, workspace_identity, status, scope, source_last_seq, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?);
    `).run('me-1', 's-legacy', 'ws-legacy', 'succeeded_no_output', 'ws-legacy', 7, 2000, 2000);

    const activeDb = db;
    assert.throws(() => {
      activeDb.prepare(`
        INSERT INTO memory_extractions (
          id, session_id, workspace_identity, status, scope, source_last_seq, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?);
      `).run('me-bad', 's-legacy', 'ws-legacy', 'invalid_status', 'ws-legacy', 7, 2000, 2000);
    });

    db.prepare(`
      INSERT INTO memory_items (
        id, scope, slug, title, summary, body, source_extraction_ids_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);
    `).run('mi-1', 'global', 'coding-style', 'Style', 'Concise', 'Keep it concise', '["me-1"]', 2000, 2000);

    assert.throws(() => {
      activeDb.prepare(`
        INSERT INTO memory_items (
          id, scope, slug, title, summary, body, source_extraction_ids_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);
      `).run('mi-dup', 'global', 'coding-style', 'Dup', 'Dup', 'Dup', '[]', 2001, 2001);
    });

    db.close();
    db = undefined;
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
