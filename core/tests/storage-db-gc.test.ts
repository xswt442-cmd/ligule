import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import {
  applyStorageDatabaseCleanup,
  inspectStorageDatabase,
  previewStorageDatabaseCleanup,
} from '../dist/host/storage-db-gc.js';
import {
  applyStorageCleanup,
  inspectStorage,
  previewStorageCleanup,
  type StorageState,
} from '../dist/host/storage-service.js';
import { workspaceIdentity } from '../dist/kernel/workspace.js';
import { acquireSessionLock } from '../dist/session/lock.js';

const DAY_MS = 24 * 60 * 60 * 1000;

test('SQLite migration matrix upgrades sequentially from each supported version and rejects newer schemas', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ligule-p2-mig-'));
  try {
    for (let startVersion = 1; startVersion <= CORE_SCHEMA_MIGRATIONS.length; startVersion += 1) {
      const dbPath = join(root, `v${startVersion}.sqlite`);
      const db = openSqliteDatabase({ path: dbPath });
      try {
        const subset = CORE_SCHEMA_MIGRATIONS.slice(0, startVersion);
        const initial = applyMigrations(db, subset);
        assert.equal(initial.currentVersion, startVersion);
        const upgraded = applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
        assert.equal(upgraded.currentVersion, CORE_SCHEMA_MIGRATIONS.length);
        assert.deepEqual(
          upgraded.appliedVersions,
          CORE_SCHEMA_MIGRATIONS.slice(startVersion).map((m) => m.version),
        );
        // Second startup is idempotent
        const second = applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
        assert.deepEqual(second.appliedVersions, []);
      } finally {
        db.close();
      }
    }

    // Future version must be rejected with sqlite_schema_version_too_new
    const futurePath = join(root, 'future.sqlite');
    const futureDb = openSqliteDatabase({ path: futurePath });
    try {
      applyMigrations(futureDb, CORE_SCHEMA_MIGRATIONS);
      futureDb.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?);').run(
        CORE_SCHEMA_MIGRATIONS.length + 1,
        'future_v999',
        new Date().toISOString(),
      );
      assert.throws(
        () => applyMigrations(futureDb, CORE_SCHEMA_MIGRATIONS),
        (err: unknown) => (err as { code?: string }).code === 'sqlite_schema_version_too_new',
      );
    } finally {
      futureDb.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('storage-db-gc protects dedup keys, unreconciled unknown outcomes, tombstones, and eval tables', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ligule-p2-gc-'));
  try {
    const db = openSqliteDatabase({ path: join(root, 'state.sqlite') });
    try {
      applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
      const workspace = workspaceIdentity(root);
      const now = 1_800_000_000_000;
      const oldTs = now - 40 * DAY_MS;
      const recentTs = now - 2 * DAY_MS;

      db.prepare(`
        INSERT INTO sessions (id, workspace_identity, project_root, format_version, created_at, updated_at, last_seq)
        VALUES (?, ?, ?, 5, ?, ?, 1);
      `).run('sess-old', workspace, root, new Date(oldTs).toISOString(), new Date(oldTs).toISOString());

      // Durable tasks:
      // 1. expired terminal with unexpired submission -> MUST be protected (avoid ON DELETE CASCADE dedup loss)
      // 2. expired terminal with unreconciled tool_outcome_unknown -> MUST be protected
      // 3. expired terminal with expired submission and reconciled -> MAY be deleted
      db.prepare(`
        INSERT INTO durable_tasks (id, kind, owner_session_id, status, phase, checkpoint_json, side_effect_class, dispatched, attempt, max_attempts, outcome_json, reconciled_at, created_at, updated_at)
        VALUES
          ('t-dedup', 'tool', 'sess-old', 'completed', 'done', '{}', 'external_write', 1, 1, 1, '{"code":"ok"}', ?, ?, ?),
          ('t-unknown', 'tool', 'sess-old', 'failed', 'failed', '{}', 'external_write', 1, 1, 1, '{"code":"tool_outcome_unknown","unknown":true}', NULL, ?, ?),
          ('t-clean', 'tool', 'sess-old', 'completed', 'done', '{}', 'read_only', 1, 1, 1, '{"code":"ok"}', ?, ?, ?);
      `).run(oldTs, oldTs, oldTs, oldTs, oldTs, oldTs, oldTs, oldTs);

      db.prepare(`
        INSERT INTO durable_submissions (request_id, session_id, task_id, payload_json, created_at)
        VALUES
          ('req-recent', 'sess-old', 't-dedup', '{}', ?),
          ('req-expired', 'sess-old', 't-clean', '{}', ?);
      `).run(recentTs, oldTs);

      // Memory extractions: one referenced by tombstone, one unreferenced & expired
      db.prepare(`
        INSERT INTO memory_extractions (id, session_id, workspace_identity, status, scope, created_at, updated_at)
        VALUES
          ('ext-tomb', 'sess-old', ?, 'succeeded', 'global', ?, ?),
          ('ext-free', 'sess-old', ?, 'succeeded', 'global', ?, ?);
      `).run(workspace, oldTs, oldTs, workspace, oldTs, oldTs);
      db.prepare(`
        INSERT INTO memory_tombstones (scope, slug, forgotten_at, forgotten_extraction_ids_json)
        VALUES ('global', 'forgotten-item', ?, ?);
      `).run(now, JSON.stringify(['ext-tomb']));

      // Automation deliveries: one settled expired, one inflight
      db.prepare(`
        INSERT INTO automations (id, kind, name, workspace_identity, grant_id, prompt_template, enabled, created_at, updated_at)
        VALUES ('auto-1', 'webhook', 'hook', ?, 'g-1', 'hi', 1, ?, ?);
      `).run(workspace, oldTs, oldTs);
      db.prepare(`
        INSERT INTO automation_deliveries (event_id, automation_id, status, created_at)
        VALUES
          ('ev-old', 'auto-1', 'succeeded', ?),
          ('ev-accepted', 'auto-1', 'accepted', ?),
          ('ev-dispatched', 'auto-1', 'dispatched', ?),
          ('ev-unknown-status', 'auto-1', 'mystery', ?),
          ('ev-pending', 'auto-1', 'pending', ?);
      `).run(oldTs, oldTs, oldTs, oldTs, oldTs);

      // IM receipts: one uncertain expired (protected), one confirmed expired (cleanable)
      db.prepare(`
        INSERT INTO im_receipts (operation_id, chat_key, content_hash, status, created_at, updated_at)
        VALUES
          ('op-uncertain', 'chat-1', 'h1', 'uncertain', ?, ?),
          ('op-confirmed', 'chat-1', 'h2', 'confirmed', ?, ?);
      `).run(oldTs, oldTs, oldTs, oldTs);

      // Eval tables: all 4 excluded
      db.prepare(`
        INSERT INTO harness_eval_candidates (id, content_hash, label, config_json, created_at)
        VALUES ('cand-1', 'hash-1', 'baseline', '{}', ?);
      `).run(oldTs);
      db.prepare(`
        INSERT INTO harness_eval_active (slot, candidate_id, updated_at)
        VALUES ('default', 'cand-1', ?);
      `).run(oldTs);

      // Cache ledger: one expired
      db.prepare(`
        INSERT INTO cache_ledger (id, session_id, purpose, provider, model, prefix_hash, tools_hash, history_head_hash, attribution, created_at)
        VALUES ('cl-old', 'sess-old', 'primary', 'p', 'm', 'a', 'b', 'c', 'cold', ?);
      `).run(oldTs);

      const inspected = inspectStorageDatabase(db);
      assert.equal(inspected.schemaVersion, CORE_SCHEMA_MIGRATIONS.length);
      assert.equal(inspected.tables.find((t) => t.table === 'harness_eval_active')?.autoCleanable, false);
      assert.equal(inspected.tables.find((t) => t.table === 'durable_submissions')?.autoCleanable, false);

      const preview = previewStorageDatabaseCleanup(db, workspace, new Set(), now);
      const keys = preview.candidates.map((c) => `${c.table}:${c.id}${c.secondaryId ? `:${c.secondaryId}` : ''}`).sort();
      assert.deepEqual(keys, [
        'automation_deliveries:auto-1:ev-old',
        'cache_ledger:cl-old',
        'durable_tasks:t-clean',
        'memory_extractions:ext-free',
      ]);
      // Global IM tables are excluded from workspace-scoped cleanup
      assert.equal(preview.protected.some((p) => p.table === 'im_receipts' && p.reason === 'global_im_excluded_from_workspace_cleanup'), true);

      // Apply with session becoming active for sess-old -> cache_ledger & durable_tasks must be skipped
      const applied = applyStorageDatabaseCleanup(db, workspace, preview.candidates, new Set(['sess-old']), now);
      assert.equal(applied.skipped.some((s) => s.table === 'cache_ledger' && s.id === 'cl-old' && s.reason === 'session_active'), true);
      assert.equal(applied.skipped.some((s) => s.table === 'durable_tasks' && s.id === 't-clean' && s.reason === 'session_active'), true);

      // Protected records remain untouched
      assert.equal((db.prepare("SELECT COUNT(*) AS c FROM durable_submissions WHERE request_id = 'req-recent';").get() as { c: number }).c, 1);
      assert.equal((db.prepare("SELECT COUNT(*) AS c FROM durable_tasks WHERE id = 't-unknown';").get() as { c: number }).c, 1);
      assert.equal((db.prepare("SELECT COUNT(*) AS c FROM memory_extractions WHERE id = 'ext-tomb';").get() as { c: number }).c, 1);
      assert.equal((db.prepare("SELECT COUNT(*) AS c FROM im_receipts WHERE operation_id = 'op-uncertain';").get() as { c: number }).c, 1);
      assert.equal((db.prepare("SELECT COUNT(*) AS c FROM im_receipts WHERE operation_id = 'op-confirmed';").get() as { c: number }).c, 1);
      assert.equal((db.prepare("SELECT COUNT(*) AS c FROM automation_deliveries WHERE event_id IN ('ev-pending','ev-accepted','ev-dispatched','ev-unknown-status');").get() as { c: number }).c, 4);
      assert.equal((db.prepare('SELECT COUNT(*) AS c FROM harness_eval_candidates;').get() as { c: number }).c, 1);
      assert.equal((db.prepare('SELECT COUNT(*) AS c FROM harness_eval_active;').get() as { c: number }).c, 1);

      // Re-run with no active session -> t-clean and cl-old deleted; req-recent still preserved
      const preview2 = previewStorageDatabaseCleanup(db, workspace, new Set(), now);
      const applied2 = applyStorageDatabaseCleanup(db, workspace, preview2.candidates, new Set(), now);
      assert.deepEqual(applied2.ids.sort(), ['cache_ledger:cl-old', 'durable_tasks:t-clean']);
      assert.equal((db.prepare("SELECT COUNT(*) AS c FROM durable_submissions WHERE request_id = 'req-recent';").get() as { c: number }).c, 1);
      assert.equal((db.prepare("SELECT COUNT(*) AS c FROM durable_submissions WHERE request_id = 'req-expired';").get() as { c: number }).c, 0);
    } finally {
      db.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('storage-service integrates sqlite inspection and preview/apply cleanly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ligule-p2-svc-'));
  const home = join(root, 'home');
  const project = join(root, 'project');
  const sessions = join(project, '.ligule', 'sessions');
  await mkdir(home, { recursive: true });
  await mkdir(sessions, { recursive: true });
  const prevHome = process.env.LIGULE_HOME;
  process.env.LIGULE_HOME = home;
  const db = openSqliteDatabase({ path: join(home, 'state.sqlite') });
  try {
    applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
    const now = 1_800_000_000_000;
    const oldTs = now - 40 * DAY_MS;
    const workspace = workspaceIdentity(project);
    db.prepare(`
      INSERT INTO sessions (id, workspace_identity, project_root, format_version, created_at, updated_at, last_seq)
      VALUES ('s1', ?, ?, 5, ?, ?, 0);
    `).run(workspace, project, new Date(oldTs).toISOString(), new Date(oldTs).toISOString());
    db.prepare(`
      INSERT INTO cache_ledger (id, session_id, purpose, provider, model, prefix_hash, tools_hash, history_head_hash, attribution, created_at)
      VALUES ('c1', 's1', 'primary', 'p', 'm', 'a', 'b', 'c', 'cold', ?);
    `).run(oldTs);
    await writeFile(join(sessions, 's1.jsonl'), '', 'utf8');

    const env = {
      projectRoot: project,
      directory: sessions,
      config: { boundary: project, workspaceRoot: project },
      sqlite: db,
      activeSessionIds: new Set<string>(),
      now: () => now,
    };
    const state: StorageState = { scans: new Map(), plans: new Map() };
    const inspected = await inspectStorage(env);
    assert.equal(inspected.database?.schemaVersion, CORE_SCHEMA_MIGRATIONS.length);
    const preview = await previewStorageCleanup(env, {}, state) as Record<string, unknown>;
    assert.equal(preview.complete, true);
    assert.equal((preview.databaseCandidates as unknown[]).length, 1);
    const applied = await applyStorageCleanup(env, { confirm: true, planId: preview.planId as string }, state);
    assert.equal(applied.databaseRemoved, 1);
  } finally {
    db.close();
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    await rm(root, { recursive: true, force: true });
  }
});

test('R01/R02: workspace B with no indexed sessions selects zero A rows, protects unowned/reassigned rows, and handles aborted/dispatching statuses', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ligule-p10-r01-'));
  try {
    const db = openSqliteDatabase({ path: join(root, 'state.sqlite') });
    try {
      applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
      const wsA = workspaceIdentity(join(root, 'ws-a'));
      const wsB = workspaceIdentity(join(root, 'ws-b'));
      const now = 1_800_000_000_000;
      const oldTs = now - 40 * DAY_MS;

      db.prepare(`
        INSERT INTO sessions (id, workspace_identity, project_root, format_version, created_at, updated_at, last_seq)
        VALUES ('sess-a', ?, ?, 5, ?, ?, 1);
      `).run(wsA, join(root, 'ws-a'), new Date(oldTs).toISOString(), new Date(oldTs).toISOString());

      db.prepare(`
        INSERT INTO durable_tasks (id, kind, owner_session_id, status, phase, checkpoint_json, side_effect_class, dispatched, attempt, max_attempts, outcome_json, reconciled_at, created_at, updated_at)
        VALUES
          ('t-a-aborted', 'tool', 'sess-a', 'aborted', 'aborted', '{}', 'read_only', 1, 1, 1, '{"code":"aborted"}', ?, ?, ?),
          ('t-orphan', 'tool', 'sess-missing', 'completed', 'done', '{}', 'read_only', 1, 1, 1, '{"code":"ok"}', ?, ?, ?);
      `).run(oldTs, oldTs, oldTs, oldTs, oldTs, oldTs);

      db.prepare(`
        INSERT INTO cache_ledger (id, session_id, purpose, provider, model, prefix_hash, tools_hash, history_head_hash, attribution, created_at)
        VALUES
          ('cl-a', 'sess-a', 'primary', 'p', 'm', 'a', 'b', 'c', 'cold', ?),
          ('cl-orphan', 'sess-missing', 'primary', 'p', 'm', 'a', 'b', 'c', 'cold', ?);
      `).run(oldTs, oldTs);

      // IM dispatching / uncertain stay protected even when includeGlobalIm=true
      db.prepare(`
        INSERT INTO im_messages (message_key, chat_key, seq, source_id, sender_id, addressed, dispatch_state, created_at)
        VALUES
          ('im-dispatching', 'c1', 1, 'tg', 'u1', 1, 'dispatching', ?),
          ('im-unknown', 'c1', 2, 'tg', 'u1', 1, 'mystery', ?),
          ('im-dispatched', 'c1', 3, 'tg', 'u1', 1, 'dispatched', ?);
      `).run(oldTs, oldTs, oldTs);

      // Workspace B has zero indexed sessions -> must select 0 candidates from A or orphans
      const previewB = previewStorageDatabaseCleanup(db, wsB, new Set(), now);
      assert.deepEqual(previewB.candidates, []);
      assert.equal(previewB.protected.some((p) => p.table === 'durable_tasks' && p.reason === 'unowned_session_not_indexed'), true);

      // Workspace A sees its aborted task and cache_ledger, NOT orphans or IM
      const previewA = previewStorageDatabaseCleanup(db, wsA, new Set(), now);
      assert.deepEqual(previewA.candidates.map((c) => `${c.table}:${c.id}`).sort(), [
        'cache_ledger:cl-a',
        'durable_tasks:t-a-aborted',
      ]);

      // Reassign sess-a to wsB after preview -> apply for wsA MUST skip both rows
      db.prepare('UPDATE sessions SET workspace_identity = ? WHERE id = ?;').run(wsB, 'sess-a');
      const appliedA = applyStorageDatabaseCleanup(db, wsA, previewA.candidates, new Set(), now);
      assert.equal(appliedA.removed, 0);
      assert.equal(appliedA.skipped.length, 2);
      assert.ok(appliedA.skipped.every((s) => s.reason === 'workspace_mismatch_or_unowned'));

      // Explicit global IM preview only selects settled 'dispatched', protecting 'dispatching' and 'mystery'
      const previewGlobal = previewStorageDatabaseCleanup(db, wsA, new Set(), now, undefined, 100, { includeGlobalIm: true });
      assert.deepEqual(previewGlobal.candidates.filter((c) => c.table === 'im_messages').map((c) => c.id), ['im-dispatched']);
    } finally {
      db.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('P11 A1: storage cleanup protects cross-process locked sessions and cleans after unlock', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ligule-p11-a1-'));
  try {
    const projectRoot = join(root, 'ws');
    const sessionDir = join(root, 'sessions');
    await mkdir(projectRoot, { recursive: true });
    await mkdir(sessionDir, { recursive: true });
    const originalDir = join(root, 'original');
    await mkdir(originalDir);
    const lockedPath = join(originalDir, 'sess-locked.jsonl');
    const freePath = join(sessionDir, 'sess-free.jsonl');
    await writeFile(lockedPath, '', 'utf8');
    await writeFile(freePath, '', 'utf8');

    const db = openSqliteDatabase({ path: join(root, 'state.sqlite') });
    try {
      applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
      const ws = workspaceIdentity(projectRoot);
      const now = 1_800_000_000_000;
      const oldTs = now - 40 * DAY_MS;

      db.prepare(`
        INSERT INTO sessions (id, workspace_identity, project_root, format_version, created_at, updated_at, last_seq)
        VALUES
          ('sess-locked', ?, ?, 5, ?, ?, 1),
          ('sess-free', ?, ?, 5, ?, ?, 1);
      `).run(ws, projectRoot, new Date(oldTs).toISOString(), new Date(oldTs).toISOString(), ws, projectRoot, new Date(oldTs).toISOString(), new Date(oldTs).toISOString());

      db.prepare(`
        INSERT INTO durable_tasks (id, kind, owner_session_id, status, phase, checkpoint_json, side_effect_class, dispatched, attempt, max_attempts, outcome_json, reconciled_at, created_at, updated_at)
        VALUES
          ('t-locked', 'tool', 'sess-locked', 'completed', 'done', '{}', 'read_only', 1, 1, 1, '{"code":"ok"}', ?, ?, ?),
          ('t-free', 'tool', 'sess-free', 'completed', 'done', '{}', 'read_only', 1, 1, 1, '{"code":"ok"}', ?, ?, ?);
      `).run(oldTs, oldTs, oldTs, oldTs, oldTs, oldTs);

      db.prepare(`
        INSERT INTO cache_ledger (id, session_id, purpose, provider, model, prefix_hash, tools_hash, history_head_hash, attribution, created_at)
        VALUES
          ('cl-locked', 'sess-locked', 'primary', 'p', 'm', 'a', 'b', 'c', 'cold', ?),
          ('cl-free', 'sess-free', 'primary', 'p', 'm', 'a', 'b', 'c', 'cold', ?);
      `).run(oldTs, oldTs);

      const env = {
        projectRoot,
        directory: sessionDir,
        config: { boundary: projectRoot, host: { sessionDirectory: sessionDir } },
        sqlite: db,
        activeSessionIds: new Set<string>(),
        now: () => now,
      };
      const state: StorageState = { scans: new Map(), plans: new Map() };

      db.prepare("UPDATE durable_tasks SET session_dir = ? WHERE id = 't-locked'").run(originalDir);
      const lock = await acquireSessionLock(lockedPath);
      try {
        const preview = await previewStorageCleanup(env, { limit: 50 }, state) as {
          complete: boolean;
          planId?: string;
          databaseCandidates?: { table: string; id: string }[];
          databaseProtected?: { table: string; reason: string }[];
        };
        assert.equal(preview.complete, true);
        const ids = (preview.databaseCandidates ?? []).map((c) => `${c.table}:${c.id}`).sort();
        assert.deepEqual(ids, ['cache_ledger:cl-free', 'durable_tasks:t-free']);
        assert.ok((preview.databaseProtected ?? []).some((p) => p.table === 'durable_tasks' && p.reason === 'session_locked_or_unowned'));
        assert.ok((preview.databaseProtected ?? []).some((p) => p.table === 'cache_ledger' && p.reason === 'session_locked_or_unowned'));

        const applied = await applyStorageCleanup(env, { confirm: true, planId: preview.planId! }, state);
        assert.equal(applied.databaseRemoved, 2);
      } finally {
        await lock.release();
      }

      // After unlock, sess-locked rows become cleanable.
      const previewAfter = await previewStorageCleanup(env, { limit: 50 }, state) as {
        complete: boolean;
        planId?: string;
        databaseCandidates?: { table: string; id: string }[];
      };
      const idsAfter = (previewAfter.databaseCandidates ?? []).map((c) => `${c.table}:${c.id}`).sort();
      assert.deepEqual(idsAfter, ['cache_ledger:cl-locked', 'durable_tasks:t-locked']);
      const relocked = await acquireSessionLock(lockedPath);
      try {
        const applied = await applyStorageCleanup(env, { confirm: true, planId: previewAfter.planId! }, state);
        assert.equal(applied.databaseRemoved, 0);
        assert.equal(applied.databaseSkipped?.length, 2);
      } finally {
        await relocked.release();
      }
      const finalPlan = await previewStorageCleanup(env, {}, state);
      assert.ok('planId' in finalPlan);
      const appliedAfter = await applyStorageCleanup(env, { confirm: true, planId: finalPlan.planId }, state);
      assert.equal(appliedAfter.databaseRemoved, 2);
    } finally {
      db.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('P11 A5: corrupted memory reference JSON blocks memory_extractions GC in preview and apply', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ligule-p11-a5-'));
  try {
    const db = openSqliteDatabase({ path: join(root, 'state.sqlite') });
    try {
      applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
      const ws = workspaceIdentity(join(root, 'ws'));
      const now = 1_800_000_000_000;
      const oldTs = now - 40 * DAY_MS;

      db.prepare(`
        INSERT INTO memory_extractions (id, session_id, workspace_identity, status, scope, created_at, updated_at)
        VALUES ('ext-old', 's1', ?, 'succeeded', 'global', ?, ?);
      `).run(ws, oldTs, oldTs);

      // Valid empty array allows cleanup
      db.prepare(`
        INSERT INTO memory_items (id, scope, slug, title, summary, body, source_extraction_ids_json, pinned, created_at, updated_at)
        VALUES ('mi-1', ?, 'valid-empty', 't', 's', 'b', '[]', 0, ?, ?);
      `).run(ws, oldTs, oldTs);
      const okPreview = previewStorageDatabaseCleanup(db, ws, new Set(), now);
      assert.deepEqual(okPreview.candidates.map((c) => `${c.table}:${c.id}`), ['memory_extractions:ext-old']);

      // Inject invalid JSON after preview -> apply MUST skip with memory_references_corrupted
      db.prepare('UPDATE memory_items SET source_extraction_ids_json = ? WHERE scope = ? AND slug = ?;').run('{bad', ws, 'valid-empty');
      const blockedApply = applyStorageDatabaseCleanup(db, ws, okPreview.candidates, new Set(), now);
      assert.equal(blockedApply.removed, 0);
      assert.deepEqual(blockedApply.skipped, [{ table: 'memory_extractions', id: 'ext-old', reason: 'memory_references_corrupted' }]);

      // Non-array JSON in memory_items blocks preview
      db.prepare('UPDATE memory_items SET source_extraction_ids_json = ? WHERE scope = ? AND slug = ?;').run('{}', ws, 'valid-empty');
      const nonArrayPreview = previewStorageDatabaseCleanup(db, ws, new Set(), now);
      assert.deepEqual(nonArrayPreview.candidates, []);
      assert.ok(nonArrayPreview.protected.some((p) => p.table === 'memory_extractions' && p.reason === 'memory_references_corrupted'));
      assert.deepEqual(nonArrayPreview.corruptedLocations, [{ table: 'memory_items', id: 'mi-1' }]);

      // Restore valid memory_items, corrupt memory_tombstones with non-string element
      db.prepare('UPDATE memory_items SET source_extraction_ids_json = ? WHERE scope = ? AND slug = ?;').run('[]', ws, 'valid-empty');
      db.prepare(`
        INSERT INTO memory_tombstones (scope, slug, forgotten_at, forgotten_extraction_ids_json)
        VALUES (?, 'tomb-bad', ?, '[123]');
      `).run(ws, oldTs);
      const tombPreview = previewStorageDatabaseCleanup(db, ws, new Set(), now);
      assert.deepEqual(tombPreview.candidates, []);
      assert.ok(tombPreview.protected.some((p) => p.table === 'memory_extractions' && p.reason === 'memory_references_corrupted'));
      assert.deepEqual(tombPreview.corruptedLocations, [{ table: 'memory_tombstones', id: 'tomb-bad' }]);

      // Repairing the corrupted tombstone allows subsequent cleanup to proceed
      db.prepare('UPDATE memory_tombstones SET forgotten_extraction_ids_json = ? WHERE scope = ? AND slug = ?;').run('[]', ws, 'tomb-bad');
      const repairedPreview = previewStorageDatabaseCleanup(db, ws, new Set(), now);
      assert.deepEqual(repairedPreview.candidates.map((c) => `${c.table}:${c.id}`), ['memory_extractions:ext-old']);
      assert.equal(repairedPreview.corruptedLocations, undefined);
    } finally {
      db.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
