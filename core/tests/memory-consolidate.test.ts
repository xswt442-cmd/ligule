import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import {
  consolidateMemories,
  forgetMemoryItem,
  listMemoryItems,
  setMemoryItemPinned,
} from '../dist/memory/consolidate.js';
import { parseMemoryConfig } from '../dist/memory/config.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';

test('consolidateMemories deduplicates extractions, prunes expired non-pinned items, commits isolated Git baseline, and leaves user repo clean', async () => {
  const scratch = join(process.cwd(), 'testplace', 'tmp');
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'mem-consolidate-'));
  const userRepo = join(root, 'user-repo');
  const memoriesDir = join(root, 'ligule-home', 'memories');
  await mkdir(userRepo, { recursive: true });
  await mkdir(memoriesDir, { recursive: true });
  await writeFile(join(userRepo, 'README.md'), '# user repo\n', 'utf8');
  spawnSync('git', ['init'], { cwd: userRepo, windowsHide: true });
  spawnSync('git', ['config', '--local', 'user.name', 'Test'], { cwd: userRepo, windowsHide: true });
  spawnSync('git', ['config', '--local', 'user.email', 'test@local'], { cwd: userRepo, windowsHide: true });
  spawnSync('git', ['add', '-A'], { cwd: userRepo, windowsHide: true });
  spawnSync('git', ['commit', '-m', 'init'], { cwd: userRepo, windowsHide: true });

  const db = openSqliteDatabase({ path: join(root, 'state.sqlite') });
  try {
    applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
    const now = 1_800_000_000_000;
    const oldTs = now - 60 * 86_400_000;
    const config = parseMemoryConfig({ enabled: true, maxUnusedDays: 30 });

    // Seed two fresh extractions with the same (scope, slug) for deduplication.
    db.prepare(`
      INSERT INTO memory_extractions (id, session_id, workspace_identity, status, raw_memory, rollout_summary, slug, scope, source_last_seq, created_at, updated_at)
      VALUES (?, ?, ?, 'succeeded', ?, ?, ?, ?, ?, ?, ?);
    `).run('ext-1', 's1', 'ws-a', 'Always run pnpm run build.', 'Build rule summary', 'build-rule', 'ws-a', 2, now - 1000, now - 1000);
    db.prepare(`
      INSERT INTO memory_extractions (id, session_id, workspace_identity, status, raw_memory, rollout_summary, slug, scope, source_last_seq, created_at, updated_at)
      VALUES (?, ?, ?, 'succeeded', ?, ?, ?, ?, ?, ?, ?);
    `).run('ext-2', 's2', 'ws-a', 'Verify check:docs after doc edits.', 'Doc rule summary', 'build-rule', 'ws-a', 4, now - 500, now - 500);

    // Seed one stale non-pinned item (must be pruned) and one stale pinned item (must survive).
    db.prepare(`
      INSERT INTO memory_items (id, scope, slug, title, summary, body, source_extraction_ids_json, pinned, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?, ?);
    `).run('item-stale', 'ws-a', 'stale-note', 'Stale', 'Stale', 'Should be pruned', 0, oldTs, oldTs);
    db.prepare(`
      INSERT INTO memory_items (id, scope, slug, title, summary, body, source_extraction_ids_json, pinned, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?, ?);
    `).run('item-pinned', 'global', 'keep-me', 'Keep', 'Keep', 'Pinned survives decay', 1, oldTs, oldTs);

    const res = await consolidateMemories({ db, config, memoriesDir, now });
    assert.equal(res.consolidatedCount, 1);
    assert.equal(res.prunedCount, 1);
    assert.equal(res.gitAvailable, true);
    assert.equal(res.gitCommitted, true);
    assert.ok(res.commitSha && res.commitSha.length >= 7);

    const items = listMemoryItems(db, { scope: 'ws-a' });
    assert.equal(items.some((i) => i.slug === 'stale-note'), false, 'stale non-pinned item must be pruned');
    assert.equal(items.some((i) => i.slug === 'keep-me' && i.pinned), true, 'pinned item must survive decay');
    const merged = items.find((i) => i.slug === 'build-rule');
    assert.ok(merged);
    assert.equal(merged.body.includes('pnpm run build'), true);
    assert.equal(merged.body.includes('check:docs'), true);
    assert.deepEqual([...merged.sourceExtractionIds].sort(), ['ext-1', 'ext-2']);

    const mdPath = join(memoriesDir, 'ws-a', 'build-rule.md');
    assert.equal(existsSync(mdPath), true);
    assert.match(await readFile(mdPath, 'utf8'), /pnpm run build/);
    assert.equal(existsSync(join(memoriesDir, '.git')), true);

    const memLog = spawnSync('git', ['log', '--oneline', '-n', '3'], { cwd: memoriesDir, encoding: 'utf8', windowsHide: true });
    assert.equal(memLog.status, 0);
    assert.match(memLog.stdout, /memory: consolidate 1 items/);

    // User project repo must stay completely untouched.
    const userStatus = spawnSync('git', ['status', '--porcelain'], { cwd: userRepo, encoding: 'utf8', windowsHide: true });
    assert.equal(userStatus.stdout.trim(), '');

    // Forget removes SQLite row, deletes Markdown, and commits updated Git baseline.
    setMemoryItemPinned(db, 'global', 'keep-me', false);
    const forgotten = await forgetMemoryItem({ db, memoriesDir, scope: 'ws-a', slug: 'build-rule' });
    assert.equal(forgotten.removed, true);
    assert.equal(forgotten.gitCommitted, true);
    assert.equal(existsSync(mdPath), false);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
