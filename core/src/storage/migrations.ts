/**
 * Sequential atomic schema migrations for Ligule v0.1.5 SQLite state storage.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import { KernelError } from '../errors.js';
import type { SqliteDatabase } from './sqlite.js';

/**
 * Single sequential schema migration step.
 *
 * @experimental
 */
export interface SqliteMigration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

/**
 * Core schema migrations required by Ligule v0.1.5.
 * Only tables actively used in v0.1.5 are created here.
 *
 * @experimental
 */
export const CORE_SCHEMA_MIGRATIONS: readonly SqliteMigration[] = Object.freeze([
  Object.freeze({
    version: 1,
    name: 'v015_core_tables',
    sql: `
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        workspace_identity TEXT NOT NULL,
        project_root TEXT NOT NULL,
        title TEXT,
        format_version INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT -1,
        active_run_state TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_workspace
        ON sessions (workspace_identity, updated_at DESC);

      CREATE TABLE IF NOT EXISTS session_cursors (
        session_id TEXT PRIMARY KEY,
        next_cursor INTEGER NOT NULL DEFAULT 1,
        last_event_seq INTEGER NOT NULL DEFAULT -1,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS durable_tasks (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        owner_session_id TEXT NOT NULL,
        parent_task_id TEXT,
        status TEXT NOT NULL,
        phase TEXT NOT NULL,
        checkpoint_json TEXT NOT NULL,
        side_effect_class TEXT NOT NULL,
        dispatched INTEGER NOT NULL DEFAULT 0,
        wake_at INTEGER,
        signal_key TEXT,
        signal_payload_json TEXT,
        signal_timeout_at INTEGER,
        attempt INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 1,
        outcome_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_durable_tasks_status
        ON durable_tasks (status, wake_at);

      CREATE INDEX IF NOT EXISTS idx_durable_tasks_signal
        ON durable_tasks (signal_key, status);

      CREATE INDEX IF NOT EXISTS idx_durable_tasks_parent
        ON durable_tasks (parent_task_id);

      CREATE TABLE IF NOT EXISTS durable_submissions (
        request_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (task_id) REFERENCES durable_tasks (id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS run_receipts (
        run_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        source TEXT NOT NULL,
        via TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_run_receipts_session
        ON run_receipts (session_id, created_at DESC);
    `,
  }),
]);

function validateMigrations(migrations: readonly SqliteMigration[]): void {
  for (let index = 0; index < migrations.length; index += 1) {
    const migration = migrations[index];
    const expectedVersion = index + 1;
    if (!migration || migration.version !== expectedVersion) {
      throw new KernelError('sqlite_migration_sequence_invalid', {
        detail: `expected version ${expectedVersion}, received ${String(migration?.version)}`,
      });
    }
    if (typeof migration.name !== 'string' || migration.name.trim() === '') {
      throw new KernelError('sqlite_migration_name_invalid', {
        detail: `migration version ${migration.version} requires a non-empty name`,
      });
    }
    if (typeof migration.sql !== 'string' || migration.sql.trim() === '') {
      throw new KernelError('sqlite_migration_sql_invalid', {
        detail: `migration version ${migration.version} requires non-empty SQL`,
      });
    }
  }
}

/**
 * Apply sequential schema migrations atomically and idempotently.
 * Rejects databases whose applied schema version is newer than the supported list.
 *
 * @experimental
 */
export function applyMigrations(
  db: SqliteDatabase,
  migrations: readonly SqliteMigration[] = CORE_SCHEMA_MIGRATIONS,
): { readonly currentVersion: number; readonly appliedVersions: readonly number[] } {
  validateMigrations(migrations);
  if (db.readOnly) {
    throw new KernelError('sqlite_readonly_migration', { detail: db.path });
  }

  return db.transaction((tx) => {
    tx.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);

    const maxRow = tx.prepare('SELECT MAX(version) AS maxVersion FROM schema_migrations;').get() as {
      maxVersion?: number | null;
    } | undefined;
    const maxApplied = typeof maxRow?.maxVersion === 'number' ? maxRow.maxVersion : 0;
    const maxSupported = migrations.length;

    if (maxApplied > maxSupported) {
      throw new KernelError('sqlite_schema_version_too_new', {
        detail: `database version ${maxApplied} exceeds supported version ${maxSupported}`,
      });
    }

    const existingRows = tx.prepare('SELECT version FROM schema_migrations ORDER BY version ASC;').all() as {
      version: number;
    }[];
    const appliedSet = new Set(existingRows.map((row) => row.version));
    const newlyApplied: number[] = [];

    for (const migration of migrations) {
      if (appliedSet.has(migration.version)) continue;
      tx.exec(migration.sql);
      tx.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?);').run(
        migration.version,
        migration.name,
        new Date().toISOString(),
      );
      newlyApplied.push(migration.version);
    }

    return {
      currentVersion: maxSupported,
      appliedVersions: newlyApplied,
    };
  });
}
