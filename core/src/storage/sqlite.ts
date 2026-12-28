/**
 * Lightweight SQLite WAL adapter built on Node.js 24 built-in `node:sqlite`.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { dataRoot } from '../data-root.js';
import { KernelError } from '../errors.js';

/**
 * Options for opening a SQLite database handle.
 *
 * @experimental
 */
export interface OpenSqliteOptions {
  /** Path to the SQLite file, or `:memory:` for ephemeral test databases. */
  readonly path?: string;
  /** Open in strict read-only mode (for concurrent observer processes). */
  readonly readOnly?: boolean;
  /** SQLite busy timeout in milliseconds. Defaults to 5000ms. */
  readonly busyTimeoutMs?: number;
  /** Whether to create missing parent directories for file-backed writable databases. */
  readonly createDir?: boolean;
}

/**
 * Thin wrapper around `node:sqlite` `DatabaseSync` with explicit transactions.
 *
 * @experimental
 */
export interface SqliteDatabase {
  readonly path: string;
  readonly readOnly: boolean;
  readonly raw: DatabaseSync;
  readonly closed: boolean;
  exec(sql: string): void;
  prepare(sql: string): StatementSync;
  /** Execute `fn` inside an atomic `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` transaction. */
  transaction<T>(fn: (db: SqliteDatabase) => T): T;
  /** Check whether WAL mode is active (returns journal mode string). */
  journalMode(): string;
  /** Checkpoint the WAL file into the main database. */
  checkpoint(mode?: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE'): void;
  /** Close the database handle safely. Idempotent. */
  close(): void;
}

/**
 * Default state database path under `dataRoot()` (respects `LIGULE_HOME`).
 *
 * @experimental
 */
export function defaultStateDatabasePath(): string {
  return join(dataRoot(), 'state.sqlite');
}

/**
 * Open a SQLite database using `node:sqlite` with WAL, foreign keys, and busy timeout enabled.
 *
 * @experimental
 */
export function openSqliteDatabase(options: OpenSqliteOptions = {}): SqliteDatabase {
  const targetPath = options.path ?? defaultStateDatabasePath();
  const readOnly = options.readOnly === true;
  const busyTimeoutMs = options.busyTimeoutMs ?? 5_000;
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new KernelError('sqlite_busy_timeout_invalid', { detail: String(busyTimeoutMs) });
  }

  if (!readOnly && targetPath !== ':memory:' && options.createDir !== false) {
    mkdirSync(dirname(targetPath), { recursive: true });
  }

  let raw: DatabaseSync;
  try {
    raw = new DatabaseSync(targetPath, { readOnly });
  } catch (cause) {
    throw new KernelError('sqlite_open_failed', { cause, detail: targetPath });
  }

  try {
    raw.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    raw.exec('PRAGMA foreign_keys = ON;');
    raw.exec('PRAGMA recursive_triggers = ON;');
    if (!readOnly && targetPath !== ':memory:') {
      raw.exec('PRAGMA journal_mode = WAL;');
      raw.exec('PRAGMA synchronous = NORMAL;');
    }
  } catch (cause) {
    try { raw.close(); } catch { /* ignore close error on init failure */ }
    throw new KernelError('sqlite_pragma_failed', { cause, detail: targetPath });
  }

  let isClosed = false;
  let transactionDepth = 0;

  const assertOpen = (): void => {
    if (isClosed) throw new KernelError('sqlite_database_closed', { detail: targetPath });
  };

  const handle: SqliteDatabase = {
    get path() { return targetPath; },
    get readOnly() { return readOnly; },
    get raw() { return raw; },
    get closed() { return isClosed; },

    exec(sql: string): void {
      assertOpen();
      raw.exec(sql);
    },

    prepare(sql: string): StatementSync {
      assertOpen();
      return raw.prepare(sql);
    },

    transaction<T>(fn: (db: SqliteDatabase) => T): T {
      assertOpen();
      if (readOnly) {
        throw new KernelError('sqlite_readonly_transaction', { detail: targetPath });
      }
      if (transactionDepth === 0) {
        raw.exec('BEGIN IMMEDIATE;');
        transactionDepth += 1;
        try {
          const result = fn(handle);
          raw.exec('COMMIT;');
          return result;
        } catch (error) {
          try { raw.exec('ROLLBACK;'); } catch { /* preserve original error */ }
          throw error;
        } finally {
          transactionDepth -= 1;
        }
      }
      // Nested transaction uses a named savepoint so inner failures roll back cleanly.
      const savepoint = `sp_${transactionDepth}`;
      raw.exec(`SAVEPOINT ${savepoint};`);
      transactionDepth += 1;
      try {
        const result = fn(handle);
        raw.exec(`RELEASE SAVEPOINT ${savepoint};`);
        return result;
      } catch (error) {
        try {
          raw.exec(`ROLLBACK TO SAVEPOINT ${savepoint};`);
          raw.exec(`RELEASE SAVEPOINT ${savepoint};`);
        } catch { /* preserve original error */ }
        throw error;
      } finally {
        transactionDepth -= 1;
      }
    },

    journalMode(): string {
      assertOpen();
      const row = raw.prepare('PRAGMA journal_mode;').get() as { journal_mode?: unknown } | undefined;
      return typeof row?.journal_mode === 'string' ? row.journal_mode : '';
    },

    checkpoint(mode = 'PASSIVE'): void {
      assertOpen();
      if (readOnly || targetPath === ':memory:') return;
      raw.exec(`PRAGMA wal_checkpoint(${mode});`);
    },

    close(): void {
      if (isClosed) return;
      isClosed = true;
      raw.close();
    },
  };

  return handle;
}
