/**
 * Combined lifecycle helper for SQLite state storage and `DurableEngine`.
 *
 * @experimental Introduced in v0.1.6; contract may evolve before v0.2.0.
 */
import { createDurableEngine, type DurableEngine } from '../durable/engine.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../storage/migrations.js';
import { defaultStateDatabasePath, openSqliteDatabase, type OpenSqliteOptions, type SqliteDatabase } from '../storage/sqlite.js';

/**
 * Combined SQLite + `DurableEngine` handle owned by a Host/CLI/TUI entry point.
 *
 * @experimental
 */
export interface HostRuntimeStorage {
  readonly sqlite: SqliteDatabase;
  readonly durable: DurableEngine;
  close(): void;
}

/**
 * Open the Host runtime SQLite database, apply core migrations, and create the `DurableEngine`.
 * Calling `close()` stops the durable scheduler, checkpoints file-backed WAL databases, and closes SQLite idempotently.
 *
 * @experimental
 */
export function openHostRuntimeStorage(options: OpenSqliteOptions = {}): HostRuntimeStorage {
  const sqlite = openSqliteDatabase({
    ...options,
    path: options.path ?? defaultStateDatabasePath(),
  });
  let durable: DurableEngine | undefined;
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    try {
      durable?.close();
    } finally {
      try {
        if (!sqlite.readOnly && sqlite.path !== ':memory:') sqlite.checkpoint('TRUNCATE');
      } finally {
        sqlite.close();
      }
    }
  };
  try {
    applyMigrations(sqlite, CORE_SCHEMA_MIGRATIONS);
    durable = createDurableEngine({ db: sqlite, migrate: false });
    return Object.freeze({ sqlite, durable, close });
  } catch (error) {
    close();
    throw error;
  }
}
