/**
 * Sequential atomic schema migrations for Ligule SQLite state storage (v0.1.5 core tables and v0.1.6 cache/memory tables).
 *
 * @experimental Introduced in v0.1.5; v0.1.6 migration added in v0.1.6. Contract may evolve before v0.2.0.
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
 * Core schema migrations required by Ligule (v0.1.5 core tables and v0.1.6 cache ledger / memory tables).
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
  Object.freeze({
    version: 2,
    name: 'v016_cache_and_memory',
    sql: `
      CREATE TABLE IF NOT EXISTS cache_ledger (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        run_id TEXT,
        seq INTEGER,
        purpose TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        prefix_hash TEXT NOT NULL,
        tools_hash TEXT NOT NULL,
        history_head_hash TEXT NOT NULL,
        input_tokens INTEGER,
        hit_input_tokens INTEGER,
        miss_input_tokens INTEGER,
        creation_input_tokens INTEGER,
        output_tokens INTEGER,
        hit_rate REAL,
        attribution TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_cache_ledger_session
        ON cache_ledger (session_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS memory_extractions (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        workspace_identity TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('succeeded', 'succeeded_no_output', 'failed')),
        raw_memory TEXT,
        rollout_summary TEXT,
        slug TEXT,
        scope TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        last_error TEXT,
        source_last_seq INTEGER NOT NULL DEFAULT -1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_used_at INTEGER,
        usage_count INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_memory_extractions_workspace
        ON memory_extractions (workspace_identity, status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS memory_items (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        body TEXT NOT NULL,
        source_extraction_ids_json TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        usage_count INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (scope, slug)
      );

      CREATE INDEX IF NOT EXISTS idx_memory_items_rank
        ON memory_items (scope, pinned DESC, usage_count DESC, last_used_at DESC);
    `,
  }),
  Object.freeze({
    version: 3,
    name: 'v016_durability_hardening',
    sql: `
      ALTER TABLE durable_tasks ADD COLUMN owner_id TEXT;
      ALTER TABLE durable_tasks ADD COLUMN owner_pid INTEGER;
      ALTER TABLE durable_tasks ADD COLUMN lease_expires_at INTEGER;
      ALTER TABLE durable_tasks ADD COLUMN reconciled_at INTEGER;
      ALTER TABLE durable_tasks ADD COLUMN session_dir TEXT;
      ALTER TABLE cache_ledger ADD COLUMN history_prefix_hashes_json TEXT;
      ALTER TABLE memory_extractions ADD COLUMN task_id TEXT;

      CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_extractions_task_id
        ON memory_extractions (task_id) WHERE task_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS memory_tombstones (
        scope TEXT NOT NULL,
        slug TEXT NOT NULL,
        forgotten_at INTEGER NOT NULL,
        PRIMARY KEY (scope, slug)
      );
    `,
  }),
  Object.freeze({
    version: 4,
    name: 'v016_memory_tombstone_sources',
    sql: `
      ALTER TABLE memory_tombstones ADD COLUMN forgotten_extraction_ids_json TEXT NOT NULL DEFAULT '[]';
    `,
  }),
  Object.freeze({
    version: 5,
    name: 'v019_collaboration_and_goals',
    sql: `
      CREATE TABLE IF NOT EXISTS worktrees (
        id TEXT PRIMARY KEY,
        workspace_identity TEXT NOT NULL,
        repo_root TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        branch TEXT NOT NULL,
        base_ref TEXT,
        owner_session_id TEXT,
        status TEXT NOT NULL CHECK (status IN ('active', 'removed')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_worktrees_workspace
        ON worktrees (workspace_identity, status, created_at DESC);

      CREATE TABLE IF NOT EXISTS team_tasks (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        subject TEXT NOT NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'in_progress', 'completed', 'deleted')),
        owner_id TEXT,
        owner_name TEXT,
        blocked_by_json TEXT NOT NULL DEFAULT '[]',
        write_scopes_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_team_tasks_team_status
        ON team_tasks (team_id, status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS team_messages (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        sender_session_id TEXT NOT NULL,
        target_session_id TEXT,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_team_messages_team_created
        ON team_messages (team_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS goals (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        objective TEXT NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('active', 'paused', 'blocked', 'complete')),
        blocked_code TEXT,
        blocked_message TEXT,
        rounds_started INTEGER NOT NULL DEFAULT 0,
        max_goal_rounds INTEGER NOT NULL DEFAULT 10,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_goals_session
        ON goals (session_id, updated_at DESC);
    `,
  }),
  Object.freeze({
    version: 6,
    name: 'v0110_automation_im_eval',
    sql: `
      CREATE TABLE IF NOT EXISTS automations (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('cron', 'webhook')),
        name TEXT NOT NULL,
        workspace_identity TEXT NOT NULL,
        schedule_expr TEXT,
        grant_id TEXT NOT NULL,
        prompt_template TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        next_run_at INTEGER,
        last_run_at INTEGER,
        last_status TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_automations_enabled_kind
        ON automations (enabled, kind, next_run_at ASC);

      CREATE TABLE IF NOT EXISTS automation_deliveries (
        event_id TEXT NOT NULL,
        automation_id TEXT NOT NULL,
        session_id TEXT,
        run_id TEXT,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (automation_id, event_id)
      );

      CREATE INDEX IF NOT EXISTS idx_automation_deliveries_automation
        ON automation_deliveries (automation_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS im_messages (
        message_key TEXT PRIMARY KEY,
        chat_key TEXT NOT NULL,
        seq INTEGER NOT NULL,
        source_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        addressed INTEGER NOT NULL DEFAULT 0 CHECK (addressed IN (0, 1)),
        dispatch_state TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_im_messages_chat_seq
        ON im_messages (chat_key, seq DESC);

      CREATE TABLE IF NOT EXISTS im_receipts (
        operation_id TEXT PRIMARY KEY,
        chat_key TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('confirmed', 'failed', 'partial', 'uncertain')),
        platform_ref TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_im_receipts_chat_updated
        ON im_receipts (chat_key, updated_at DESC);

      CREATE TABLE IF NOT EXISTS harness_eval_candidates (
        id TEXT PRIMARY KEY,
        content_hash TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        config_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS harness_eval_runs (
        id TEXT PRIMARY KEY,
        candidate_id TEXT NOT NULL,
        baseline_id TEXT,
        seed_set_json TEXT NOT NULL,
        sample_count INTEGER NOT NULL,
        mean_delta REAL NOT NULL,
        win_rate REAL NOT NULL,
        health_ok INTEGER NOT NULL CHECK (health_ok IN (0, 1)),
        verdict TEXT NOT NULL CHECK (verdict IN ('promoted', 'rejected', 'rolled_back')),
        details_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS harness_eval_audit (
        id TEXT PRIMARY KEY,
        run_id TEXT,
        action TEXT NOT NULL,
        from_candidate_id TEXT,
        to_candidate_id TEXT,
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS harness_eval_active (
        slot TEXT PRIMARY KEY,
        candidate_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TRIGGER IF NOT EXISTS trg_harness_eval_candidates_no_update
        BEFORE UPDATE ON harness_eval_candidates
        BEGIN
          SELECT RAISE(ABORT, 'harness_eval_candidates is append-only');
        END;

      CREATE TRIGGER IF NOT EXISTS trg_harness_eval_candidates_no_delete
        BEFORE DELETE ON harness_eval_candidates
        BEGIN
          SELECT RAISE(ABORT, 'harness_eval_candidates is append-only');
        END;

      CREATE TRIGGER IF NOT EXISTS trg_harness_eval_runs_no_update
        BEFORE UPDATE ON harness_eval_runs
        BEGIN
          SELECT RAISE(ABORT, 'harness_eval_runs is append-only');
        END;

      CREATE TRIGGER IF NOT EXISTS trg_harness_eval_runs_no_delete
        BEFORE DELETE ON harness_eval_runs
        BEGIN
          SELECT RAISE(ABORT, 'harness_eval_runs is append-only');
        END;

      CREATE TRIGGER IF NOT EXISTS trg_harness_eval_audit_no_update
        BEFORE UPDATE ON harness_eval_audit
        BEGIN
          SELECT RAISE(ABORT, 'harness_eval_audit is append-only');
        END;

      CREATE TRIGGER IF NOT EXISTS trg_harness_eval_audit_no_delete
        BEFORE DELETE ON harness_eval_audit
        BEGIN
          SELECT RAISE(ABORT, 'harness_eval_audit is append-only');
        END;
    `,
  }),
  Object.freeze({
    version: 7,
    name: 'im_inbound_dispatch',
    sql: `
      ALTER TABLE im_messages ADD COLUMN body TEXT;
      ALTER TABLE im_messages ADD COLUMN grant_id TEXT;
      ALTER TABLE im_messages ADD COLUMN session_id TEXT;
      ALTER TABLE im_messages ADD COLUMN run_id TEXT;
      ALTER TABLE im_messages ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE im_messages ADD COLUMN retry_at INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE im_messages ADD COLUMN error_code TEXT;
      CREATE INDEX idx_im_pending ON im_messages (retry_at, created_at) WHERE dispatch_state = 'pending';
    `,
  }),
  Object.freeze({
    version: 8,
    name: 'durable_cleanup_indexes',
    sql: `
      CREATE INDEX IF NOT EXISTS idx_durable_submissions_task_created ON durable_submissions (task_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_durable_tasks_owner_session_dir ON durable_tasks (owner_session_id, session_dir);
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
