// SQLite 资产盘点与安全清理：只清理超过保留期且无活跃引用、无未过期去重键、无未对账未知结果的记录。
// 评测记录（harness_eval_*）以及工作树/协作/目标表均不自动删除；预览只读，执行在事务内逐项复核指纹与保护条件。
import { createHash } from 'node:crypto';
import type { SqliteDatabase } from '../storage/sqlite.js';

export interface StorageDatabaseRetention {
  readonly cacheLedgerMs: number;
  readonly durableDedupMs: number;
  readonly automationDedupMs: number;
  readonly imDedupMs: number;
  readonly memoryExtractionMs: number;
}

export const DEFAULT_STORAGE_DB_RETENTION: StorageDatabaseRetention = Object.freeze({
  cacheLedgerMs: 30 * 24 * 60 * 60 * 1000,
  durableDedupMs: 7 * 24 * 60 * 60 * 1000,
  automationDedupMs: 7 * 24 * 60 * 60 * 1000,
  imDedupMs: 7 * 24 * 60 * 60 * 1000,
  memoryExtractionMs: 30 * 24 * 60 * 60 * 1000,
});

export interface StorageDatabaseTableInfo {
  readonly table: string;
  readonly rows: number;
  readonly owner: string;
  readonly retention: string;
  readonly autoCleanable: boolean;
  readonly condition: string;
  readonly protectedReason?: string;
}

export interface StorageDatabaseCandidate {
  readonly table: 'cache_ledger' | 'durable_tasks' | 'memory_extractions' | 'automation_deliveries' | 'im_messages' | 'im_receipts';
  readonly id: string;
  readonly secondaryId?: string;
  readonly updatedAt: number;
  readonly fingerprint: string;
  readonly reason: string;
}

export interface StorageDatabaseInspection {
  readonly schemaVersion: number;
  readonly tables: StorageDatabaseTableInfo[];
}

export interface StorageDatabasePreview {
  readonly candidates: StorageDatabaseCandidate[];
  readonly protected: { readonly table: string; readonly count: number; readonly reason: string }[];
  readonly retentionMs: StorageDatabaseRetention;
  readonly corruptedLocations?: { readonly table: 'memory_items' | 'memory_tombstones'; readonly id: string }[];
}

export interface StorageDatabaseApplyResult {
  readonly removed: number;
  readonly ids: string[];
  readonly skipped: { readonly table: string; readonly id: string; readonly reason: string }[];
}

export interface StorageDatabaseCleanupOptions {
  /** Global IM tables lack workspace_identity; excluded from workspace-scoped cleanup unless explicitly true. */
  readonly includeGlobalIm?: boolean;
  /** Session IDs locked by another process or whose lock state could not be safely verified. */
  readonly lockedSessionIds?: ReadonlySet<string>;
}

const KNOWN_TABLES: readonly Omit<StorageDatabaseTableInfo, 'rows'>[] = Object.freeze([
  { table: 'sessions', owner: 'session-registry', retention: 'indefinite', autoCleanable: false, condition: 'authoritative session index; never auto-deleted', protectedReason: 'session_index' },
  { table: 'session_cursors', owner: 'daemon-replay', retention: 'indefinite', autoCleanable: false, condition: 'replay cursor continuity; never auto-deleted', protectedReason: 'cursor_continuity' },
  { table: 'durable_tasks', owner: 'durable', retention: '7d dedup after terminal', autoCleanable: true, condition: 'terminal (completed/failed/aborted), older than dedup window, owned by workspace, no active session/children, no unreconciled tool_outcome_unknown, no unexpired durable_submissions' },
  { table: 'durable_submissions', owner: 'durable', retention: '7d dedup', autoCleanable: false, condition: 'cascade-protected via durable_tasks dedup window', protectedReason: 'dedup_key_cascade' },
  { table: 'run_receipts', owner: 'host-control', retention: 'indefinite', autoCleanable: false, condition: 'run audit receipt; never auto-deleted', protectedReason: 'run_audit' },
  { table: 'cache_ledger', owner: 'session-compaction', retention: '30d', autoCleanable: true, condition: 'older than retention, owned by workspace, and session not active' },
  { table: 'memory_extractions', owner: 'memory', retention: '30d unreferenced', autoCleanable: true, condition: 'older than retention and unreferenced by memory_items or memory_tombstones' },
  { table: 'memory_items', owner: 'memory', retention: 'indefinite', autoCleanable: false, condition: 'consolidated memory including pinned items; use memory.forget', protectedReason: 'memory_state' },
  { table: 'memory_tombstones', owner: 'memory', retention: 'indefinite', autoCleanable: false, condition: 'prevents forgotten extractions from re-emerging on consolidation', protectedReason: 'tombstone_protection' },
  { table: 'worktrees', owner: 'worktree', retention: 'manual only', autoCleanable: false, condition: 'requires owner session, dirty/untracked/submodule/unmerged checks', protectedReason: 'manual_worktree_safety' },
  { table: 'team_tasks', owner: 'team', retention: 'manual only', autoCleanable: false, condition: 'collaboration state; never auto-deleted', protectedReason: 'team_state' },
  { table: 'team_messages', owner: 'team', retention: 'manual only', autoCleanable: false, condition: 'collaboration message log; never auto-deleted', protectedReason: 'team_messages' },
  { table: 'goals', owner: 'goal', retention: 'manual only', autoCleanable: false, condition: 'session goal history; never auto-deleted', protectedReason: 'goal_state' },
  { table: 'automations', owner: 'automation', retention: 'indefinite', autoCleanable: false, condition: 'registered cron/webhook definitions; never auto-deleted', protectedReason: 'automation_config' },
  { table: 'automation_deliveries', owner: 'automation', retention: '7d dedup after settled', autoCleanable: true, condition: 'older than dedup window and status in (succeeded, failed, skipped); accepted/dispatched/pending/running/unknown protected' },
  { table: 'im_messages', owner: 'im', retention: '7d dedup after settled (global)', autoCleanable: false, condition: 'global table without workspace_identity; excluded from workspace cleanup unless explicitly requested; dispatch_state in (dispatched, failed)', protectedReason: 'global_im_excluded_from_workspace_cleanup' },
  { table: 'im_receipts', owner: 'im', retention: '7d dedup after confirmed/failed (global)', autoCleanable: false, condition: 'global table without workspace_identity; excluded from workspace cleanup unless explicitly requested; status in (confirmed, failed)', protectedReason: 'global_im_excluded_from_workspace_cleanup' },
  { table: 'harness_eval_candidates', owner: 'eval-gate', retention: 'append-only', autoCleanable: false, condition: 'append-only audit table with no-delete trigger', protectedReason: 'eval_append_only' },
  { table: 'harness_eval_runs', owner: 'eval-gate', retention: 'append-only', autoCleanable: false, condition: 'append-only audit table with no-delete trigger', protectedReason: 'eval_append_only' },
  { table: 'harness_eval_audit', owner: 'eval-gate', retention: 'append-only', autoCleanable: false, condition: 'append-only audit table with no-delete trigger', protectedReason: 'eval_append_only' },
  { table: 'harness_eval_active', owner: 'eval-gate', retention: 'indefinite', autoCleanable: false, condition: 'active candidate pointer; excluded from automatic cleanup', protectedReason: 'eval_active_pointer' },
]);

function digest(parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function existingTables(db: SqliteDatabase): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table';").all() as { name: string }[];
  return new Set(rows.map((row) => row.name));
}

function safeCount(db: SqliteDatabase, tables: ReadonlySet<string>, table: string): number {
  if (!tables.has(table)) return 0;
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table};`).get() as { count?: number } | undefined;
  return typeof row?.count === 'number' ? row.count : 0;
}

type StrictStringArrayResult =
  | { readonly ok: true; readonly ids: readonly string[] }
  | { readonly ok: false };

function parseStrictJsonStringArray(raw: unknown): StrictStringArrayResult {
  if (typeof raw !== 'string' || raw === '') return { ok: false };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return { ok: false };
    const ids: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string' || item.length === 0) return { ok: false };
      ids.push(item);
    }
    return { ok: true, ids };
  } catch {
    return { ok: false };
  }
}

function effectiveRetention(override?: Partial<StorageDatabaseRetention>): StorageDatabaseRetention {
  return {
    cacheLedgerMs: override?.cacheLedgerMs ?? DEFAULT_STORAGE_DB_RETENTION.cacheLedgerMs,
    durableDedupMs: override?.durableDedupMs ?? DEFAULT_STORAGE_DB_RETENTION.durableDedupMs,
    automationDedupMs: override?.automationDedupMs ?? DEFAULT_STORAGE_DB_RETENTION.automationDedupMs,
    imDedupMs: override?.imDedupMs ?? DEFAULT_STORAGE_DB_RETENTION.imDedupMs,
    memoryExtractionMs: override?.memoryExtractionMs ?? DEFAULT_STORAGE_DB_RETENTION.memoryExtractionMs,
  };
}

function referencedExtractionIds(
  db: SqliteDatabase,
  tables: ReadonlySet<string>,
): {
  readonly ids: Set<string>;
  readonly corrupted: boolean;
  readonly corruptedLocations: { readonly table: 'memory_items' | 'memory_tombstones'; readonly id: string }[];
} {
  const ids = new Set<string>();
  let corrupted = false;
  const corruptedLocations: { readonly table: 'memory_items' | 'memory_tombstones'; readonly id: string }[] = [];
  if (tables.has('memory_items')) {
    const rows = db.prepare('SELECT id, source_extraction_ids_json FROM memory_items;').all() as { id?: unknown; source_extraction_ids_json?: unknown }[];
    for (const row of rows) {
      const parsed = parseStrictJsonStringArray(row.source_extraction_ids_json);
      if (!parsed.ok) {
        corrupted = true;
        if (corruptedLocations.length < 20 && typeof row.id === 'string') {
          corruptedLocations.push({ table: 'memory_items', id: row.id });
        }
      } else {
        for (const id of parsed.ids) ids.add(id);
      }
    }
  }
  if (tables.has('memory_tombstones')) {
    const rows = db.prepare('SELECT scope, slug, forgotten_extraction_ids_json FROM memory_tombstones;').all() as { scope?: unknown; slug?: unknown; forgotten_extraction_ids_json?: unknown }[];
    for (const row of rows) {
      const parsed = parseStrictJsonStringArray(row.forgotten_extraction_ids_json);
      if (!parsed.ok) {
        corrupted = true;
        if (corruptedLocations.length < 20 && typeof row.slug === 'string') {
          corruptedLocations.push({ table: 'memory_tombstones', id: row.slug });
        }
      } else {
        for (const id of parsed.ids) ids.add(id);
      }
    }
  }
  return { ids, corrupted, corruptedLocations };
}

function isUnknownOutcomeTask(outcomeJson: unknown): boolean {
  return typeof outcomeJson === 'string' && outcomeJson.includes('"tool_outcome_unknown"');
}

function isDurableTerminalStatus(status: string): boolean {
  return status === 'completed' || status === 'failed' || status === 'aborted';
}

function isAutomationDeliverySettled(status: string): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'skipped';
}

function isImMessageSettled(dispatchState: string): boolean {
  return dispatchState === 'dispatched' || dispatchState === 'failed';
}

function isImReceiptSettled(status: string): boolean {
  return status === 'confirmed' || status === 'failed';
}

function taskEligibleForCleanup(
  db: SqliteDatabase,
  tables: ReadonlySet<string>,
  row: {
    id: string;
    owner_session_id: string;
    status: string;
    outcome_json: string | null;
    reconciled_at: number | null;
    updated_at: number;
  },
  activeSessionIds: ReadonlySet<string>,
  cutoff: number,
): string | undefined {
  if (!isDurableTerminalStatus(row.status)) return 'task_not_terminal';
  if (row.updated_at >= cutoff) return 'within_retention_window';
  if (activeSessionIds.has(row.owner_session_id)) return 'session_active';
  if (isUnknownOutcomeTask(row.outcome_json) && row.reconciled_at === null) return 'outcome_unreconciled';
  const child = db.prepare('SELECT 1 AS hit FROM durable_tasks WHERE parent_task_id = ? LIMIT 1;').get(row.id) as { hit?: number } | undefined;
  if (child?.hit === 1) return 'has_child_tasks';
  if (tables.has('durable_submissions')) {
    const sub = db.prepare('SELECT MAX(created_at) AS newest FROM durable_submissions WHERE task_id = ?;').get(row.id) as { newest?: number | null } | undefined;
    if (typeof sub?.newest === 'number' && sub.newest >= cutoff) return 'dedup_key_protected';
  }
  return undefined;
}

export function inspectStorageDatabase(
  db: SqliteDatabase,
): StorageDatabaseInspection {
  const tables = existingTables(db);
  let schemaVersion = 0;
  if (tables.has('schema_migrations')) {
    const row = db.prepare('SELECT MAX(version) AS v FROM schema_migrations;').get() as { v?: number | null } | undefined;
    schemaVersion = typeof row?.v === 'number' ? row.v : 0;
  }
  return {
    schemaVersion,
    tables: KNOWN_TABLES.map((meta) => ({ ...meta, rows: safeCount(db, tables, meta.table) })),
  };
}

export function previewStorageDatabaseCleanup(
  db: SqliteDatabase,
  workspace: string,
  activeSessionIds: ReadonlySet<string>,
  now: number,
  retentionOverride?: Partial<StorageDatabaseRetention>,
  limit = 100,
  options?: StorageDatabaseCleanupOptions,
): StorageDatabasePreview {
  const tables = existingTables(db);
  const retentionMs = effectiveRetention(retentionOverride);
  const includeGlobalIm = options?.includeGlobalIm === true;
  const lockedSessionIds = options?.lockedSessionIds;
  const candidates: StorageDatabaseCandidate[] = [];
  const protectedSummary: { table: string; count: number; reason: string }[] = [];

  const workspaceSessionIds = new Set<string>();
  const allIndexedSessions = new Map<string, string>();
  if (tables.has('sessions')) {
    const rows = db.prepare('SELECT id, workspace_identity FROM sessions;').all() as { id: string; workspace_identity: string }[];
    for (const row of rows) {
      allIndexedSessions.set(row.id, row.workspace_identity);
      if (row.workspace_identity === workspace) workspaceSessionIds.add(row.id);
    }
  }

  // 1. cache_ledger
  if (tables.has('cache_ledger')) {
    const cutoff = now - retentionMs.cacheLedgerMs;
    const rows = db.prepare(
      'SELECT id, session_id, created_at FROM cache_ledger ORDER BY created_at ASC, id ASC;',
    ).all() as { id: string; session_id: string; created_at: number }[];
    let kept = 0;
    let locked = 0;
    let unowned = 0;
    for (const row of rows) {
      if (!workspaceSessionIds.has(row.session_id)) {
        if (!allIndexedSessions.has(row.session_id)) unowned += 1;
        continue;
      }
      if (lockedSessionIds?.has(row.session_id)) {
        locked += 1;
        continue;
      }
      if (row.created_at < cutoff && !activeSessionIds.has(row.session_id) && candidates.length < limit) {
        candidates.push({
          table: 'cache_ledger',
          id: row.id,
          updatedAt: row.created_at,
          fingerprint: digest(['cache_ledger', row.id, row.session_id, row.created_at]),
          reason: 'expired_cache_ledger',
        });
      } else {
        kept += 1;
      }
    }
    if (kept > 0) protectedSummary.push({ table: 'cache_ledger', count: kept, reason: 'within_retention_or_active_session' });
    if (locked > 0) protectedSummary.push({ table: 'cache_ledger', count: locked, reason: 'session_locked_or_unowned' });
    if (unowned > 0) protectedSummary.push({ table: 'cache_ledger', count: unowned, reason: 'unowned_session_not_indexed' });
  }

  // 2. durable_tasks (cascade-protects durable_submissions)
  if (tables.has('durable_tasks')) {
    const cutoff = now - retentionMs.durableDedupMs;
    const rows = db.prepare(
      'SELECT id, owner_session_id, status, outcome_json, reconciled_at, updated_at FROM durable_tasks ORDER BY updated_at ASC, id ASC;',
    ).all() as {
      id: string;
      owner_session_id: string;
      status: string;
      outcome_json: string | null;
      reconciled_at: number | null;
      updated_at: number;
    }[];
    const reasons = new Map<string, number>();
    for (const row of rows) {
      if (!workspaceSessionIds.has(row.owner_session_id)) {
        if (!allIndexedSessions.has(row.owner_session_id)) {
          reasons.set('unowned_session_not_indexed', (reasons.get('unowned_session_not_indexed') ?? 0) + 1);
        }
        continue;
      }
      if (lockedSessionIds?.has(row.owner_session_id)) {
        reasons.set('session_locked_or_unowned', (reasons.get('session_locked_or_unowned') ?? 0) + 1);
        continue;
      }
      const blockReason = taskEligibleForCleanup(db, tables, row, activeSessionIds, cutoff);
      if (blockReason === undefined && candidates.length < limit) {
        candidates.push({
          table: 'durable_tasks',
          id: row.id,
          updatedAt: row.updated_at,
          fingerprint: digest(['durable_tasks', row.id, row.status, row.updated_at, row.reconciled_at, row.outcome_json]),
          reason: 'expired_terminal_task',
        });
      } else if (blockReason !== undefined) {
        reasons.set(blockReason, (reasons.get(blockReason) ?? 0) + 1);
      }
    }
    for (const [reason, count] of reasons) protectedSummary.push({ table: 'durable_tasks', count, reason });
  }

  let corruptedLocations: { readonly table: 'memory_items' | 'memory_tombstones'; readonly id: string }[] = [];
  // 3. memory_extractions (protect referenced by memory_items and memory_tombstones)
  if (tables.has('memory_extractions')) {
    const cutoff = now - retentionMs.memoryExtractionMs;
    const protectedRefs = referencedExtractionIds(db, tables);
    corruptedLocations = protectedRefs.corruptedLocations;
    const rows = db.prepare(
      'SELECT id, workspace_identity, status, updated_at FROM memory_extractions WHERE workspace_identity = ? ORDER BY updated_at ASC, id ASC;',
    ).all(workspace) as { id: string; workspace_identity: string; status: string; updated_at: number }[];
    if (protectedRefs.corrupted) {
      if (rows.length > 0) protectedSummary.push({ table: 'memory_extractions', count: rows.length, reason: 'memory_references_corrupted' });
    } else {
      let kept = 0;
      for (const row of rows) {
        if (row.updated_at < cutoff && !protectedRefs.ids.has(row.id) && candidates.length < limit) {
          candidates.push({
            table: 'memory_extractions',
            id: row.id,
            updatedAt: row.updated_at,
            fingerprint: digest(['memory_extractions', row.id, row.status, row.updated_at]),
            reason: 'expired_unreferenced_extraction',
          });
        } else {
          kept += 1;
        }
      }
      if (kept > 0) protectedSummary.push({ table: 'memory_extractions', count: kept, reason: 'within_retention_or_referenced_by_item_or_tombstone' });
    }
  }

  // 4. automation_deliveries
  if (tables.has('automation_deliveries') && tables.has('automations')) {
    const cutoff = now - retentionMs.automationDedupMs;
    const rows = db.prepare(`
      SELECT d.automation_id, d.event_id, d.status, d.created_at
      FROM automation_deliveries d
      JOIN automations a ON a.id = d.automation_id
      WHERE a.workspace_identity = ?
      ORDER BY d.created_at ASC, d.automation_id ASC, d.event_id ASC;
    `).all(workspace) as { automation_id: string; event_id: string; status: string; created_at: number }[];
    let kept = 0;
    for (const row of rows) {
      const settled = isAutomationDeliverySettled(row.status);
      if (settled && row.created_at < cutoff && candidates.length < limit) {
        candidates.push({
          table: 'automation_deliveries',
          id: row.automation_id,
          secondaryId: row.event_id,
          updatedAt: row.created_at,
          fingerprint: digest(['automation_deliveries', row.automation_id, row.event_id, row.status, row.created_at]),
          reason: 'expired_settled_delivery',
        });
      } else {
        kept += 1;
      }
    }
    if (kept > 0) protectedSummary.push({ table: 'automation_deliveries', count: kept, reason: 'dedup_window_or_inflight' });
  }

  // 5. im_messages & im_receipts (global tables without workspace_identity)
  if (tables.has('im_messages')) {
    if (!includeGlobalIm) {
      const count = safeCount(db, tables, 'im_messages');
      if (count > 0) protectedSummary.push({ table: 'im_messages', count, reason: 'global_im_excluded_from_workspace_cleanup' });
    } else {
      const cutoff = now - retentionMs.imDedupMs;
      const rows = db.prepare(
        'SELECT message_key, dispatch_state, created_at FROM im_messages ORDER BY created_at ASC, message_key ASC;',
      ).all() as { message_key: string; dispatch_state: string; created_at: number }[];
      let kept = 0;
      for (const row of rows) {
        const settled = isImMessageSettled(row.dispatch_state);
        if (settled && row.created_at < cutoff && candidates.length < limit) {
          candidates.push({
            table: 'im_messages',
            id: row.message_key,
            updatedAt: row.created_at,
            fingerprint: digest(['im_messages', row.message_key, row.dispatch_state, row.created_at]),
            reason: 'expired_settled_im_message',
          });
        } else {
          kept += 1;
        }
      }
      if (kept > 0) protectedSummary.push({ table: 'im_messages', count: kept, reason: 'dedup_window_or_inflight' });
    }
  }

  if (tables.has('im_receipts')) {
    if (!includeGlobalIm) {
      const count = safeCount(db, tables, 'im_receipts');
      if (count > 0) protectedSummary.push({ table: 'im_receipts', count, reason: 'global_im_excluded_from_workspace_cleanup' });
    } else {
      const cutoff = now - retentionMs.imDedupMs;
      const rows = db.prepare(
        'SELECT operation_id, status, updated_at FROM im_receipts ORDER BY updated_at ASC, operation_id ASC;',
      ).all() as { operation_id: string; status: string; updated_at: number }[];
      let kept = 0;
      for (const row of rows) {
        const settled = isImReceiptSettled(row.status);
        if (settled && row.updated_at < cutoff && candidates.length < limit) {
          candidates.push({
            table: 'im_receipts',
            id: row.operation_id,
            updatedAt: row.updated_at,
            fingerprint: digest(['im_receipts', row.operation_id, row.status, row.updated_at]),
            reason: 'expired_settled_im_receipt',
          });
        } else {
          kept += 1;
        }
      }
      if (kept > 0) protectedSummary.push({ table: 'im_receipts', count: kept, reason: 'dedup_window_or_uncertain_partial' });
    }
  }

  // 6. Explicitly excluded asset groups (counts only)
  for (const [table, reason] of [
    ['worktrees', 'manual_worktree_safety'],
    ['team_tasks', 'team_state'],
    ['team_messages', 'team_messages'],
    ['goals', 'goal_state'],
    ['harness_eval_candidates', 'eval_append_only'],
    ['harness_eval_runs', 'eval_append_only'],
    ['harness_eval_audit', 'eval_append_only'],
    ['harness_eval_active', 'eval_active_pointer'],
  ] as const) {
    const count = safeCount(db, tables, table);
    if (count > 0) protectedSummary.push({ table, count, reason });
  }

  return {
    candidates,
    protected: protectedSummary,
    retentionMs,
    ...(corruptedLocations.length === 0 ? {} : { corruptedLocations }),
  };
}

export function applyStorageDatabaseCleanup(
  db: SqliteDatabase,
  workspace: string,
  candidates: readonly StorageDatabaseCandidate[],
  activeSessionIds: ReadonlySet<string>,
  now: number,
  retentionOverride?: Partial<StorageDatabaseRetention>,
  options?: StorageDatabaseCleanupOptions,
): StorageDatabaseApplyResult {
  if (candidates.length === 0) return { removed: 0, ids: [], skipped: [] };
  const retentionMs = effectiveRetention(retentionOverride);
  const includeGlobalIm = options?.includeGlobalIm === true;
  const lockedSessionIds = options?.lockedSessionIds;

  return db.transaction((tx) => {
    const tables = existingTables(tx);
    const protectedRefs = referencedExtractionIds(tx, tables);
    const sessionOwner = (sessionId: string): string | undefined => {
      if (!tables.has('sessions')) return undefined;
      const row = tx.prepare('SELECT workspace_identity FROM sessions WHERE id = ?;').get(sessionId) as
        | { workspace_identity?: string }
        | undefined;
      return typeof row?.workspace_identity === 'string' ? row.workspace_identity : undefined;
    };
    const ids: string[] = [];
    const skipped: { table: string; id: string; reason: string }[] = [];

    for (const candidate of candidates) {
      if (!tables.has(candidate.table)) {
        skipped.push({ table: candidate.table, id: candidate.id, reason: 'table_missing' });
        continue;
      }
      if (candidate.table === 'cache_ledger') {
        const row = tx.prepare('SELECT id, session_id, created_at FROM cache_ledger WHERE id = ?;').get(candidate.id) as
          | { id: string; session_id: string; created_at: number }
          | undefined;
        if (!row) { skipped.push({ table: candidate.table, id: candidate.id, reason: 'missing' }); continue; }
        if (sessionOwner(row.session_id) !== workspace) { skipped.push({ table: candidate.table, id: candidate.id, reason: 'workspace_mismatch_or_unowned' }); continue; }
        const fp = digest(['cache_ledger', row.id, row.session_id, row.created_at]);
        if (fp !== candidate.fingerprint) { skipped.push({ table: candidate.table, id: candidate.id, reason: 'changed' }); continue; }
        if (activeSessionIds.has(row.session_id)) { skipped.push({ table: candidate.table, id: candidate.id, reason: 'session_active' }); continue; }
        if (lockedSessionIds?.has(row.session_id)) { skipped.push({ table: candidate.table, id: candidate.id, reason: 'session_locked_or_unowned' }); continue; }
        if (row.created_at >= now - retentionMs.cacheLedgerMs) { skipped.push({ table: candidate.table, id: candidate.id, reason: 'within_retention_window' }); continue; }
        tx.prepare('DELETE FROM cache_ledger WHERE id = ?;').run(row.id);
        ids.push(`cache_ledger:${row.id}`);
        continue;
      }
      if (candidate.table === 'durable_tasks') {
        const row = tx.prepare(
          'SELECT id, owner_session_id, status, outcome_json, reconciled_at, updated_at FROM durable_tasks WHERE id = ?;',
        ).get(candidate.id) as {
          id: string;
          owner_session_id: string;
          status: string;
          outcome_json: string | null;
          reconciled_at: number | null;
          updated_at: number;
        } | undefined;
        if (!row) { skipped.push({ table: candidate.table, id: candidate.id, reason: 'missing' }); continue; }
        if (sessionOwner(row.owner_session_id) !== workspace) { skipped.push({ table: candidate.table, id: candidate.id, reason: 'workspace_mismatch_or_unowned' }); continue; }
        const fp = digest(['durable_tasks', row.id, row.status, row.updated_at, row.reconciled_at, row.outcome_json]);
        if (fp !== candidate.fingerprint) { skipped.push({ table: candidate.table, id: candidate.id, reason: 'changed' }); continue; }
        if (lockedSessionIds?.has(row.owner_session_id)) { skipped.push({ table: candidate.table, id: candidate.id, reason: 'session_locked_or_unowned' }); continue; }
        const blockReason = taskEligibleForCleanup(tx, tables, row, activeSessionIds, now - retentionMs.durableDedupMs);
        if (blockReason !== undefined) { skipped.push({ table: candidate.table, id: candidate.id, reason: blockReason }); continue; }
        tx.prepare('DELETE FROM durable_tasks WHERE id = ?;').run(row.id);
        ids.push(`durable_tasks:${row.id}`);
        continue;
      }
      if (candidate.table === 'memory_extractions') {
        const row = tx.prepare('SELECT id, workspace_identity, status, updated_at FROM memory_extractions WHERE id = ?;').get(candidate.id) as
          | { id: string; workspace_identity: string; status: string; updated_at: number }
          | undefined;
        if (!row) { skipped.push({ table: candidate.table, id: candidate.id, reason: 'missing' }); continue; }
        if (row.workspace_identity !== workspace) { skipped.push({ table: candidate.table, id: candidate.id, reason: 'workspace_mismatch_or_unowned' }); continue; }
        const fp = digest(['memory_extractions', row.id, row.status, row.updated_at]);
        if (fp !== candidate.fingerprint) { skipped.push({ table: candidate.table, id: candidate.id, reason: 'changed' }); continue; }
        if (protectedRefs.corrupted) { skipped.push({ table: candidate.table, id: candidate.id, reason: 'memory_references_corrupted' }); continue; }
        if (protectedRefs.ids.has(row.id)) { skipped.push({ table: candidate.table, id: candidate.id, reason: 'referenced_by_item_or_tombstone' }); continue; }
        if (row.updated_at >= now - retentionMs.memoryExtractionMs) { skipped.push({ table: candidate.table, id: candidate.id, reason: 'within_retention_window' }); continue; }
        tx.prepare('DELETE FROM memory_extractions WHERE id = ?;').run(row.id);
        ids.push(`memory_extractions:${row.id}`);
        continue;
      }
      if (candidate.table === 'automation_deliveries') {
        const eventId = candidate.secondaryId ?? '';
        if (!tables.has('automations')) {
          skipped.push({ table: candidate.table, id: `${candidate.id}:${eventId}`, reason: 'workspace_mismatch_or_unowned' });
          continue;
        }
        const row = tx.prepare(`
          SELECT d.automation_id, d.event_id, d.status, d.created_at, a.workspace_identity
          FROM automation_deliveries d
          JOIN automations a ON a.id = d.automation_id
          WHERE d.automation_id = ? AND d.event_id = ?;
        `).get(candidate.id, eventId) as { automation_id: string; event_id: string; status: string; created_at: number; workspace_identity: string } | undefined;
        if (!row) { skipped.push({ table: candidate.table, id: `${candidate.id}:${eventId}`, reason: 'missing' }); continue; }
        if (row.workspace_identity !== workspace) { skipped.push({ table: candidate.table, id: `${candidate.id}:${eventId}`, reason: 'workspace_mismatch_or_unowned' }); continue; }
        const fp = digest(['automation_deliveries', row.automation_id, row.event_id, row.status, row.created_at]);
        if (fp !== candidate.fingerprint) { skipped.push({ table: candidate.table, id: `${candidate.id}:${eventId}`, reason: 'changed' }); continue; }
        const settled = isAutomationDeliverySettled(row.status);
        if (!settled || row.created_at >= now - retentionMs.automationDedupMs) {
          skipped.push({ table: candidate.table, id: `${candidate.id}:${eventId}`, reason: settled ? 'within_retention_window' : 'inflight_or_unknown' });
          continue;
        }
        tx.prepare('DELETE FROM automation_deliveries WHERE automation_id = ? AND event_id = ?;').run(row.automation_id, row.event_id);
        ids.push(`automation_deliveries:${row.automation_id}:${row.event_id}`);
        continue;
      }
      if (candidate.table === 'im_messages') {
        if (!includeGlobalIm) { skipped.push({ table: candidate.table, id: candidate.id, reason: 'global_im_excluded_from_workspace_cleanup' }); continue; }
        const row = tx.prepare('SELECT message_key, dispatch_state, created_at FROM im_messages WHERE message_key = ?;').get(candidate.id) as
          | { message_key: string; dispatch_state: string; created_at: number }
          | undefined;
        if (!row) { skipped.push({ table: candidate.table, id: candidate.id, reason: 'missing' }); continue; }
        const fp = digest(['im_messages', row.message_key, row.dispatch_state, row.created_at]);
        if (fp !== candidate.fingerprint) { skipped.push({ table: candidate.table, id: candidate.id, reason: 'changed' }); continue; }
        const settled = isImMessageSettled(row.dispatch_state);
        if (!settled || row.created_at >= now - retentionMs.imDedupMs) {
          skipped.push({ table: candidate.table, id: candidate.id, reason: settled ? 'within_retention_window' : 'inflight_or_uncertain' });
          continue;
        }
        tx.prepare('DELETE FROM im_messages WHERE message_key = ?;').run(row.message_key);
        ids.push(`im_messages:${row.message_key}`);
        continue;
      }
      if (candidate.table === 'im_receipts') {
        if (!includeGlobalIm) { skipped.push({ table: candidate.table, id: candidate.id, reason: 'global_im_excluded_from_workspace_cleanup' }); continue; }
        const row = tx.prepare('SELECT operation_id, status, updated_at FROM im_receipts WHERE operation_id = ?;').get(candidate.id) as
          | { operation_id: string; status: string; updated_at: number }
          | undefined;
        if (!row) { skipped.push({ table: candidate.table, id: candidate.id, reason: 'missing' }); continue; }
        const fp = digest(['im_receipts', row.operation_id, row.status, row.updated_at]);
        if (fp !== candidate.fingerprint) { skipped.push({ table: candidate.table, id: candidate.id, reason: 'changed' }); continue; }
        const settled = isImReceiptSettled(row.status);
        if (!settled || row.updated_at >= now - retentionMs.imDedupMs) {
          skipped.push({ table: candidate.table, id: candidate.id, reason: settled ? 'within_retention_window' : 'uncertain_or_partial' });
          continue;
        }
        tx.prepare('DELETE FROM im_receipts WHERE operation_id = ?;').run(row.operation_id);
        ids.push(`im_receipts:${row.operation_id}`);
      }
    }

    return { removed: ids.length, ids, skipped };
  });
}
