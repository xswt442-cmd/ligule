/**
 * SQLite persistence adapter for durable tasks and idempotent submissions.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import type { SqliteDatabase } from '../storage/sqlite.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../storage/migrations.js';
import type {
  DurableTaskKind,
  DurableTaskOutcome,
  DurableTaskRecord,
  DurableTaskStatus,
  SideEffectClass,
} from './types.js';

function parseJson(value: unknown, fallback: unknown = null): unknown {
  if (typeof value !== 'string' || value === '') return fallback;
  return JSON.parse(value) as unknown;
}

function rowToTask(row: Record<string, unknown>): DurableTaskRecord {
  return {
    id: String(row.id),
    kind: String(row.kind) as DurableTaskKind,
    ownerSessionId: String(row.owner_session_id),
    parentTaskId: row.parent_task_id === null || row.parent_task_id === undefined ? null : String(row.parent_task_id),
    status: String(row.status) as DurableTaskStatus,
    phase: String(row.phase),
    checkpoint: parseJson(row.checkpoint_json, {}),
    sideEffectClass: String(row.side_effect_class) as SideEffectClass,
    dispatched: Number(row.dispatched) !== 0,
    wakeAt: row.wake_at === null || row.wake_at === undefined ? null : Number(row.wake_at),
    signalKey: row.signal_key === null || row.signal_key === undefined ? null : String(row.signal_key),
    signalPayload: parseJson(row.signal_payload_json, null),
    signalTimeoutAt: row.signal_timeout_at === null || row.signal_timeout_at === undefined ? null : Number(row.signal_timeout_at),
    attempt: Number(row.attempt),
    maxAttempts: Number(row.max_attempts),
    outcome: row.outcome_json === null || row.outcome_json === undefined
      ? null
      : (parseJson(row.outcome_json, null) as DurableTaskOutcome | null),
    ownerId: row.owner_id === null || row.owner_id === undefined ? null : String(row.owner_id),
    ownerPid: row.owner_pid === null || row.owner_pid === undefined ? null : Number(row.owner_pid),
    leaseExpiresAt: row.lease_expires_at === null || row.lease_expires_at === undefined ? null : Number(row.lease_expires_at),
    reconciledAt: row.reconciled_at === null || row.reconciled_at === undefined ? null : Number(row.reconciled_at),
    sessionDir: row.session_dir === null || row.session_dir === undefined ? null : String(row.session_dir),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * Low-level store encapsulating SQL statements for `durable_tasks` and `durable_submissions`.
 *
 * @experimental
 */
export interface DurableTaskStore {
  readonly db: SqliteDatabase;
  getTask(id: string, tx?: SqliteDatabase): DurableTaskRecord | undefined;
  insertTask(record: DurableTaskRecord, tx?: SqliteDatabase): void;
  updateTask(record: DurableTaskRecord, tx?: SqliteDatabase): void;
  getSubmissionTaskId(requestId: string, tx?: SqliteDatabase): string | undefined;
  insertSubmission(
    input: { readonly requestId: string; readonly sessionId: string; readonly taskId: string; readonly payload: unknown; readonly createdAt: number },
    tx?: SqliteDatabase,
  ): void;
  listByStatus(statuses: readonly DurableTaskStatus[], tx?: SqliteDatabase): DurableTaskRecord[];
  listBySignalKey(signalKey: string, tx?: SqliteDatabase): DurableTaskRecord[];
  listChildren(parentTaskId: string, tx?: SqliteDatabase): DurableTaskRecord[];
  listUnreconciledUnknownOutcomes(tx?: SqliteDatabase): DurableTaskRecord[];
  markReconciled(taskId: string, reconciledAt: number, tx?: SqliteDatabase): void;
  renewLeases(ownerId: string, leaseExpiresAt: number, now: number, tx?: SqliteDatabase): void;
  nextWakeAt(tx?: SqliteDatabase): number | null;
}

/**
 * Create a SQLite-backed durable task store and ensure core migrations are applied.
 *
 * @experimental
 */
export function createDurableTaskStore(db: SqliteDatabase, options?: { readonly migrate?: boolean }): DurableTaskStore {
  if (!db.readOnly && options?.migrate !== false) {
    applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
  }

  const pick = (tx?: SqliteDatabase): SqliteDatabase => tx ?? db;

  return {
    db,

    getTask(id, tx) {
      const row = pick(tx).prepare('SELECT * FROM durable_tasks WHERE id = ?;').get(id) as Record<string, unknown> | undefined;
      return row === undefined ? undefined : rowToTask(row);
    },

    insertTask(record, tx) {
      pick(tx).prepare(`
        INSERT INTO durable_tasks (
          id, kind, owner_session_id, parent_task_id, status, phase, checkpoint_json,
          side_effect_class, dispatched, wake_at, signal_key, signal_payload_json,
          signal_timeout_at, attempt, max_attempts, outcome_json,
          owner_id, owner_pid, lease_expires_at, reconciled_at, session_dir,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
      `).run(
        record.id,
        record.kind,
        record.ownerSessionId,
        record.parentTaskId,
        record.status,
        record.phase,
        JSON.stringify(record.checkpoint ?? {}),
        record.sideEffectClass,
        record.dispatched ? 1 : 0,
        record.wakeAt,
        record.signalKey,
        record.signalPayload === undefined || record.signalPayload === null ? null : JSON.stringify(record.signalPayload),
        record.signalTimeoutAt,
        record.attempt,
        record.maxAttempts,
        record.outcome === null ? null : JSON.stringify(record.outcome),
        record.ownerId ?? null,
        record.ownerPid ?? null,
        record.leaseExpiresAt ?? null,
        record.reconciledAt ?? null,
        record.sessionDir ?? null,
        record.createdAt,
        record.updatedAt,
      );
    },

    updateTask(record, tx) {
      pick(tx).prepare(`
        UPDATE durable_tasks SET
          status = ?,
          phase = ?,
          checkpoint_json = ?,
          side_effect_class = ?,
          dispatched = ?,
          wake_at = ?,
          signal_key = ?,
          signal_payload_json = ?,
          signal_timeout_at = ?,
          attempt = ?,
          max_attempts = ?,
          outcome_json = ?,
          owner_id = ?,
          owner_pid = ?,
          lease_expires_at = ?,
          reconciled_at = ?,
          session_dir = ?,
          updated_at = ?
        WHERE id = ?;
      `).run(
        record.status,
        record.phase,
        JSON.stringify(record.checkpoint ?? {}),
        record.sideEffectClass,
        record.dispatched ? 1 : 0,
        record.wakeAt,
        record.signalKey,
        record.signalPayload === undefined || record.signalPayload === null ? null : JSON.stringify(record.signalPayload),
        record.signalTimeoutAt,
        record.attempt,
        record.maxAttempts,
        record.outcome === null ? null : JSON.stringify(record.outcome),
        record.ownerId ?? null,
        record.ownerPid ?? null,
        record.leaseExpiresAt ?? null,
        record.reconciledAt ?? null,
        record.sessionDir ?? null,
        record.updatedAt,
        record.id,
      );
    },

    getSubmissionTaskId(requestId, tx) {
      const row = pick(tx).prepare('SELECT task_id FROM durable_submissions WHERE request_id = ?;').get(requestId) as {
        task_id?: string;
      } | undefined;
      return typeof row?.task_id === 'string' ? row.task_id : undefined;
    },

    insertSubmission(input, tx) {
      pick(tx).prepare(`
        INSERT INTO durable_submissions (request_id, session_id, task_id, payload_json, created_at)
        VALUES (?, ?, ?, ?, ?);
      `).run(
        input.requestId,
        input.sessionId,
        input.taskId,
        JSON.stringify(input.payload ?? {}),
        input.createdAt,
      );
    },

    listByStatus(statuses, tx) {
      if (statuses.length === 0) return [];
      const placeholders = statuses.map(() => '?').join(', ');
      const rows = pick(tx).prepare(
        `SELECT * FROM durable_tasks WHERE status IN (${placeholders}) ORDER BY created_at ASC, id ASC;`,
      ).all(...statuses) as Record<string, unknown>[];
      return rows.map(rowToTask);
    },

    listBySignalKey(signalKey, tx) {
      const rows = pick(tx).prepare(
        "SELECT * FROM durable_tasks WHERE signal_key = ? AND status = 'waiting_signal' ORDER BY created_at ASC;",
      ).all(signalKey) as Record<string, unknown>[];
      return rows.map(rowToTask);
    },

    listChildren(parentTaskId, tx) {
      const rows = pick(tx).prepare(
        'SELECT * FROM durable_tasks WHERE parent_task_id = ? ORDER BY created_at ASC;',
      ).all(parentTaskId) as Record<string, unknown>[];
      return rows.map(rowToTask);
    },

    listUnreconciledUnknownOutcomes(tx) {
      const rows = pick(tx).prepare(
        "SELECT * FROM durable_tasks WHERE status = 'failed' AND reconciled_at IS NULL AND outcome_json LIKE '%\"tool_outcome_unknown\"%' ORDER BY created_at ASC, id ASC;",
      ).all() as Record<string, unknown>[];
      return rows.map(rowToTask);
    },

    markReconciled(taskId, reconciledAt, tx) {
      pick(tx).prepare(
        'UPDATE durable_tasks SET reconciled_at = ?, updated_at = ? WHERE id = ?;',
      ).run(reconciledAt, reconciledAt, taskId);
    },

    renewLeases(ownerId, leaseExpiresAt, now, tx) {
      pick(tx).prepare(
        "UPDATE durable_tasks SET lease_expires_at = ?, updated_at = ? WHERE status = 'running' AND owner_id = ?;",
      ).run(leaseExpiresAt, now, ownerId);
    },

    nextWakeAt(tx) {
      const row = pick(tx).prepare(`
        SELECT MIN(wake_at) AS nextWake FROM (
          SELECT wake_at FROM durable_tasks WHERE status = 'sleeping' AND wake_at IS NOT NULL
          UNION ALL
          SELECT signal_timeout_at AS wake_at FROM durable_tasks WHERE status = 'waiting_signal' AND signal_timeout_at IS NOT NULL
        );
      `).get() as { nextWake?: number | null } | undefined;
      return typeof row?.nextWake === 'number' ? row.nextWake : null;
    },
  };
}
