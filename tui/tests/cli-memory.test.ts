import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS, defaultStateDatabasePath, openSqliteDatabase } from '@ligule/core/tui.js';

const CLI = resolve(import.meta.dirname, '..', 'dist', 'cli.js');

test('ligule memory CLI list, consolidate, and forget operate on real SQLite and isolated LIGULE_HOME', async () => {
  const scratch = join(process.cwd(), 'testplace', 'tmp');
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'cli-memory-'));
  const home = join(root, 'home');
  const project = join(root, 'project');
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });
  await writeFile(join(home, 'config.toml'), '[memory]\nenabled = true\nmaxUnusedDays = 30\n', 'utf8');

  const env = { ...process.env, LIGULE_HOME: home };
  const prevHome = process.env.LIGULE_HOME;
  process.env.LIGULE_HOME = home;
  let db: ReturnType<typeof openSqliteDatabase> | undefined;
  try {
    db = openSqliteDatabase({ path: defaultStateDatabasePath() });
    applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
    const now = Date.now();
    db.prepare(`
      INSERT INTO memory_extractions (id, session_id, workspace_identity, status, raw_memory, rollout_summary, slug, scope, source_last_seq, created_at, updated_at)
      VALUES (?, ?, ?, 'succeeded', ?, ?, ?, ?, ?, ?, ?);
    `).run('cli-ext-1', 'cli-s1', 'global', 'Use pnpm test before release.', 'Release check', 'release-check', 'global', 1, now, now);
    db.close();
    db = undefined;

    const consolidated = spawnSync(process.execPath, [CLI, 'memory', 'consolidate', '--project', project, '--json'], { env, encoding: 'utf8', windowsHide: true });
    assert.equal(consolidated.status, 0, consolidated.stderr);
    const consJson = JSON.parse(consolidated.stdout) as { consolidatedCount: number; gitCommitted: boolean };
    assert.equal(consJson.consolidatedCount, 1);
    assert.equal(consJson.gitCommitted, true);

    const listed = spawnSync(process.execPath, [CLI, 'memory', 'list', '--project', project, '--json'], { env, encoding: 'utf8', windowsHide: true });
    assert.equal(listed.status, 0, listed.stderr);
    const listJson = JSON.parse(listed.stdout) as { enabled: boolean; items: { scope: string; slug: string }[] };
    assert.equal(listJson.enabled, true);
    assert.equal(listJson.items.some((i) => i.scope === 'global' && i.slug === 'release-check'), true);

    const forgotten = spawnSync(process.execPath, [CLI, 'memory', 'forget', 'global/release-check', '--project', project, '--json'], { env, encoding: 'utf8', windowsHide: true });
    assert.equal(forgotten.status, 0, forgotten.stderr);
    const forgetJson = JSON.parse(forgotten.stdout) as { removed: boolean };
    assert.equal(forgetJson.removed, true);
  } finally {
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    db?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
