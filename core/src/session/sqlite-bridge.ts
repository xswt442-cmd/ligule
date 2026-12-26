/**
 * SessionStore compatibility bridge backed by append-only JSONL as source of truth
 * and SQLite WAL tables as a rebuildable metadata & cursor index.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import { KernelError } from '../errors.js';
import { workspaceIdentity } from '../workspace-identity.js';
import type { SqliteDatabase } from '../storage/sqlite.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../storage/migrations.js';
import type { SessionEvent } from './format.js';
import { listSessions, listWorkspaceSessions, sessionDirectory, type SessionSummary } from './list.js';
import { readSessionRecord } from './record.js';
import { createSessionLog, type CreateSessionLogOptions, type SessionLog } from './session.js';

/**
 * Indexed session summary stored in SQLite `sessions`.
 *
 * @experimental
 */
export interface IndexedSessionRow {
  readonly id: string;
  readonly workspaceIdentity: string;
  readonly projectRoot: string;
  readonly title: string | null;
  readonly formatVersion: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastSeq: number;
  readonly activeRunState: string | null;
}

/**
 * Options for `createSqliteSessionBridge`.
 *
 * @experimental
 */
export interface SqliteSessionBridgeOptions {
  readonly db: SqliteDatabase;
  /** Run migrations automatically when writable. Defaults to true. */
  readonly migrate?: boolean;
  /** Optional hook called when background summary-to-SQLite sync fails (e.g., write lock timeout). */
  readonly onSyncError?: (error: unknown) => void;
}

/**
 * SQLite-indexed session store bridge preserving JSONL as the authoritative log.
 *
 * @experimental
 */
export interface SqliteSessionBridge {
  sessionDirectory: typeof sessionDirectory;
  openLog(options: CreateSessionLogOptions): SessionLog;
  readRecord: typeof readSessionRecord;
  listSessions: typeof listSessions;
  listWorkspaceSessions: typeof listWorkspaceSessions;
  /** Allocate and persist the next monotonic cursor for a session. */
  advanceCursor(sessionId: string, eventSeq?: number): number;
  /** Read the last persisted cursor value for a session (0 if none). */
  currentCursor(sessionId: string): number;
  /** Read indexed session metadata directly from SQLite. */
  getIndexedSession(sessionId: string): IndexedSessionRow | undefined;
  /** List indexed sessions from SQLite (optionally filtered by workspace root). */
  listIndexedSessions(projectRoot?: string, limit?: number): IndexedSessionRow[];
  /** Rebuild SQLite `sessions` and `session_cursors` rows from JSONL files on disk. */
  rebuildFromDirectory(directory: string, projectRoot?: string): Promise<number>;
}

function rowToIndexedSession(row: Record<string, unknown>): IndexedSessionRow {
  return {
    id: String(row.id),
    workspaceIdentity: String(row.workspace_identity),
    projectRoot: String(row.project_root),
    title: row.title === null || row.title === undefined ? null : String(row.title),
    formatVersion: Number(row.format_version),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    lastSeq: Number(row.last_seq),
    activeRunState: row.active_run_state === null || row.active_run_state === undefined ? null : String(row.active_run_state),
  };
}

/**
 * Create a SessionStore bridge that mirrors appended JSONL events into SQLite indexes.
 * Existing v0.1.4 JSONL records are never mutated in place.
 *
 * @experimental
 */
export function createSqliteSessionBridge(options: SqliteSessionBridgeOptions): SqliteSessionBridge {
  const { db } = options;
  if (!db.readOnly && options.migrate !== false) {
    applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
  }

  function upsertSessionMetadata(
    id: string,
    projectRoot: string,
    seq: number,
    title?: string | null,
    formatVersion = 0,
    activeRunState?: string | null,
  ): void {
    if (db.readOnly) return;
    const now = new Date().toISOString();
    const wsId = projectRoot === '' ? '' : workspaceIdentity(projectRoot);
    db.transaction((tx) => {
      tx.prepare(`
        INSERT INTO sessions (
          id, workspace_identity, project_root, title, format_version, created_at, updated_at, last_seq, active_run_state
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          workspace_identity = CASE WHEN excluded.workspace_identity != '' THEN excluded.workspace_identity ELSE sessions.workspace_identity END,
          project_root = CASE WHEN excluded.project_root != '' THEN excluded.project_root ELSE sessions.project_root END,
          title = COALESCE(excluded.title, sessions.title),
          format_version = MAX(sessions.format_version, excluded.format_version),
          updated_at = excluded.updated_at,
          last_seq = MAX(sessions.last_seq, excluded.last_seq),
          active_run_state = COALESCE(excluded.active_run_state, sessions.active_run_state);
      `).run(
        id,
        wsId,
        projectRoot,
        title ?? null,
        formatVersion,
        now,
        now,
        seq,
        activeRunState ?? null,
      );

      tx.prepare(`
        INSERT INTO session_cursors (session_id, next_cursor, last_event_seq, updated_at)
        VALUES (?, 2, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          next_cursor = session_cursors.next_cursor + 1,
          last_event_seq = MAX(session_cursors.last_event_seq, excluded.last_event_seq),
          updated_at = excluded.updated_at;
      `).run(id, seq, now);
    });
  }

  function advanceCursor(sessionId: string, eventSeq = -1): number {
    const now = new Date().toISOString();
    return db.transaction((tx) => {
      const existing = tx.prepare('SELECT next_cursor FROM session_cursors WHERE session_id = ?;').get(sessionId) as {
        next_cursor?: number;
      } | undefined;
      if (existing === undefined) {
        tx.prepare(`
          INSERT INTO session_cursors (session_id, next_cursor, last_event_seq, updated_at)
          VALUES (?, 2, ?, ?);
        `).run(sessionId, eventSeq, now);
        return 1;
      }
      const allocated = Number(existing.next_cursor);
      tx.prepare(`
        UPDATE session_cursors
        SET next_cursor = ?, last_event_seq = MAX(last_event_seq, ?), updated_at = ?
        WHERE session_id = ?;
      `).run(allocated + 1, eventSeq, now, sessionId);
      return allocated;
    });
  }

  function currentCursor(sessionId: string): number {
    const row = db.prepare('SELECT next_cursor FROM session_cursors WHERE session_id = ?;').get(sessionId) as {
      next_cursor?: number;
    } | undefined;
    if (row === undefined || typeof row.next_cursor !== 'number') return 0;
    return Math.max(0, row.next_cursor - 1);
  }

  function openLog(logOptions: CreateSessionLogOptions): SessionLog {
    const base = createSessionLog(logOptions);
    const metaProvider = () => (typeof logOptions.meta === 'function' ? logOptions.meta() : logOptions.meta);
    return {
      ...base,
      async append(event: Record<string, unknown>): Promise<SessionEvent> {
        const appended = await base.append(event);
        const meta = metaProvider();
        const projectRoot = typeof meta?.projectRoot === 'string' ? meta.projectRoot : '';
        const title = (appended.kind === 'label' || appended.kind === 'sessionLabel') && typeof appended.name === 'string'
          ? appended.name
          : undefined;
        upsertSessionMetadata(
          logOptions.id,
          projectRoot,
          typeof appended.seq === 'number' ? appended.seq : -1,
          title,
        );
        return appended;
      },
    };
  }

  function getIndexedSession(sessionId: string): IndexedSessionRow | undefined {
    const row = db.prepare('SELECT * FROM sessions WHERE id = ?;').get(sessionId) as Record<string, unknown> | undefined;
    return row === undefined ? undefined : rowToIndexedSession(row);
  }

  function listIndexedSessions(projectRoot?: string, limit?: number): IndexedSessionRow[] {
    const wsId = projectRoot === undefined ? undefined : workspaceIdentity(projectRoot);
    const sql = wsId === undefined
      ? 'SELECT * FROM sessions ORDER BY updated_at DESC'
      : 'SELECT * FROM sessions WHERE workspace_identity = ? ORDER BY updated_at DESC';
    const finalSql = limit !== undefined ? `${sql} LIMIT ?;` : `${sql};`;
    const params: (string | number)[] = [];
    if (wsId !== undefined) params.push(wsId);
    if (limit !== undefined) params.push(limit);
    const rows = db.prepare(finalSql).all(...params) as Record<string, unknown>[];
    return rows.map(rowToIndexedSession);
  }

  async function rebuildFromDirectory(directory: string, projectRoot?: string): Promise<number> {
    const summaries = await listSessions(directory, { projectRoot });
    const corrupted = summaries.filter((summary) => summary.error !== undefined);
    if (corrupted.length > 0) {
      const detail = corrupted
        .map((s) => `${s.id}: ${s.error?.code ?? 'invalid'}${s.error?.detail ? ` (${s.error.detail})` : ''}`)
        .join('; ');
      throw new KernelError('session_index_rebuild_failed', { detail });
    }
    const now = new Date().toISOString();
    db.transaction((tx) => {
      for (const summary of summaries) {
        const root = summary.projectRoot ?? projectRoot ?? '';
        const wsId = root === '' ? '' : workspaceIdentity(root);
        const lastSeq = typeof summary.lastSeq === 'number' ? summary.lastSeq : Math.max(-1, (summary.events ?? 0) - 1);
        const formatVersion = typeof summary.formatVersion === 'number' ? summary.formatVersion : 0;
        const updatedAt = summary.updatedAt ?? now;
        tx.prepare(`
          INSERT INTO sessions (
            id, workspace_identity, project_root, title, format_version, created_at, updated_at, last_seq, active_run_state
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
          ON CONFLICT(id) DO UPDATE SET
            workspace_identity = excluded.workspace_identity,
            project_root = excluded.project_root,
            title = COALESCE(excluded.title, sessions.title),
            format_version = MAX(sessions.format_version, excluded.format_version),
            updated_at = excluded.updated_at,
            last_seq = excluded.last_seq;
        `).run(
          summary.id,
          wsId,
          root,
          summary.name !== '' ? summary.name : null,
          formatVersion,
          updatedAt,
          updatedAt,
          lastSeq,
        );

        tx.prepare(`
          INSERT INTO session_cursors (session_id, next_cursor, last_event_seq, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(session_id) DO UPDATE SET
            next_cursor = MAX(session_cursors.next_cursor, excluded.next_cursor),
            last_event_seq = MAX(session_cursors.last_event_seq, excluded.last_event_seq),
            updated_at = excluded.updated_at;
        `).run(summary.id, Math.max(1, summary.events + 1), lastSeq, now);
      }
    });
    return summaries.length;
  }

  async function syncSummariesToSqlite(summaries: readonly SessionSummary[], fallbackProjectRoot?: string): Promise<void> {
    if (db.readOnly || summaries.length === 0) return;
    const now = new Date().toISOString();
    try {
      db.transaction((tx) => {
        for (const summary of summaries) {
          if (summary.error !== undefined) continue;
          const root = summary.projectRoot || fallbackProjectRoot || '';
          const wsId = root === '' ? '' : workspaceIdentity(root);
          const lastSeq = typeof summary.lastSeq === 'number' ? summary.lastSeq : Math.max(-1, (summary.events ?? 0) - 1);
          tx.prepare(`
            INSERT INTO sessions (
              id, workspace_identity, project_root, title, format_version, created_at, updated_at, last_seq, active_run_state
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
            ON CONFLICT(id) DO UPDATE SET
              workspace_identity = CASE WHEN excluded.workspace_identity != '' THEN excluded.workspace_identity ELSE sessions.workspace_identity END,
              project_root = CASE WHEN excluded.project_root != '' THEN excluded.project_root ELSE sessions.project_root END,
              title = CASE WHEN excluded.last_seq >= sessions.last_seq THEN COALESCE(excluded.title, sessions.title) ELSE sessions.title END,
              format_version = MAX(sessions.format_version, excluded.format_version),
              updated_at = MAX(sessions.updated_at, excluded.updated_at),
              last_seq = MAX(sessions.last_seq, excluded.last_seq);
          `).run(
            summary.id,
            wsId,
            root,
            summary.name !== '' ? summary.name : null,
            summary.formatVersion,
            summary.createdAt ?? now,
            summary.updatedAt ?? now,
            lastSeq,
          );
        }
      });
    } catch (error) {
      if (options.onSyncError !== undefined) {
        options.onSyncError(error);
      } else {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`sqlite session summary sync warning: ${message}\n`);
      }
    }
  }

  return {
    sessionDirectory,
    openLog,
    readRecord: readSessionRecord,
    async listSessions(directory, listOpts) {
      const summaries = await listSessions(directory, listOpts);
      await syncSummariesToSqlite(summaries, listOpts?.projectRoot);
      return summaries;
    },
    async listWorkspaceSessions(config, listOpts) {
      const summaries = await listWorkspaceSessions(config, listOpts);
      await syncSummariesToSqlite(summaries, listOpts?.projectRoot ?? config.workspaceRoot ?? config.boundary);
      return summaries;
    },
    advanceCursor,
    currentCursor,
    getIndexedSession,
    listIndexedSessions,
    rebuildFromDirectory,
  };
}
