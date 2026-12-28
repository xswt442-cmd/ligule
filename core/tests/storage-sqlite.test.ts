import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { KernelError } from '../dist/errors.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-sqlite-test-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('sqlite transactions roll back completely on error and support nested savepoints', () => {
  const db = openSqliteDatabase({ path: ':memory:' });
  db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);');

  assert.throws(() => {
    db.transaction((tx) => {
      tx.prepare('INSERT INTO items (name) VALUES (?);').run('first');
      throw new Error('abort-tx');
    });
  }, /abort-tx/);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM items;').get() as { n: number }).n, 0);

  db.transaction((tx) => {
    tx.prepare('INSERT INTO items (name) VALUES (?);').run('outer');
    assert.throws(() => {
      tx.transaction((inner) => {
        inner.prepare('INSERT INTO items (name) VALUES (?);').run('inner-rolled-back');
        throw new Error('abort-inner');
      });
    }, /abort-inner/);
    tx.prepare('INSERT INTO items (name) VALUES (?);').run('outer-after');
  });

  const rows = db.prepare('SELECT name FROM items ORDER BY id;').all() as { name: string }[];
  assert.deepEqual(rows.map((r) => r.name), ['outer', 'outer-after']);
  db.close();
});

test('applyMigrations is idempotent, validates sequence, and rejects future database versions', () => {
  const db = openSqliteDatabase({ path: ':memory:' });
  const first = applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
  assert.equal(first.currentVersion, CORE_SCHEMA_MIGRATIONS.length);
  assert.deepEqual(first.appliedVersions, CORE_SCHEMA_MIGRATIONS.map((m) => m.version));

  const second = applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
  assert.equal(second.currentVersion, CORE_SCHEMA_MIGRATIONS.length);
  assert.deepEqual(second.appliedVersions, []);

  assert.throws(
    () => applyMigrations(db, [{ version: 2, name: 'skip-one', sql: 'SELECT 1;' }]),
    (error: unknown) => error instanceof KernelError && error.code === 'sqlite_migration_sequence_invalid',
  );

  // Simulate database created by a newer version of Ligule.
  db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?);').run(
    99,
    'future_migration',
    new Date().toISOString(),
  );
  assert.throws(
    () => applyMigrations(db, CORE_SCHEMA_MIGRATIONS),
    (error: unknown) => error instanceof KernelError && error.code === 'sqlite_schema_version_too_new',
  );
  db.close();
});

test('sqlite WAL allows concurrent read-only child process while writer stays open', () => {
  withTempDir((dir) => {
    const dbPath = join(dir, 'state.sqlite');
    const writer = openSqliteDatabase({ path: dbPath });
    assert.equal(writer.journalMode(), 'wal');
    applyMigrations(writer, CORE_SCHEMA_MIGRATIONS);
    writer.prepare(`
      INSERT INTO sessions (id, workspace_identity, project_root, title, format_version, created_at, updated_at, last_seq)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?);
    `).run('s-1', 'ws-1', dir, 'Concurrent Session', 4, '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z', 2);

    const readerScript = [
      "const { DatabaseSync } = require('node:sqlite');",
      'const db = new DatabaseSync(process.argv[1], { readOnly: true });',
      "const row = db.prepare('SELECT id, title, last_seq FROM sessions WHERE id = ?').get('s-1');",
      'console.log(JSON.stringify(row));',
      'db.close();',
    ].join(' ');
    const child = spawnSync(process.execPath, ['-e', readerScript, dbPath], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    const parsed = JSON.parse(child.stdout.trim()) as { id: string; title: string; last_seq: number };
    assert.deepEqual(parsed, { id: 's-1', title: 'Concurrent Session', last_seq: 2 });

    writer.close();
  });
});
