import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createPromptAssembly, prefixDigestOf, PROMPT_BOUNDARY, staticSystemPrefixOf } from '../dist/kernel/prompt.js';
import { parseMemoryConfig } from '../dist/memory/config.js';
import { listMemoryItems } from '../dist/memory/consolidate.js';
import { mountMemoryIndexFragment } from '../dist/memory/prompt-index.js';
import { createMemoryTool } from '../dist/tools/memory.js';
import { createPermissionContext } from '../dist/kernel/permission.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';

test('memory index mounts strictly after PROMPT_BOUNDARY and memory read increments usage_count atomically', async () => {
  const scratch = join(process.cwd(), 'testplace', 'tmp');
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, 'mem-tool-'));
  const db = openSqliteDatabase({ path: join(dir, 'state.sqlite') });
  try {
    applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
    const config = parseMemoryConfig({ enabled: true, maxIndexBytes: 512 });
    const tools = [{ name: 'memory', description: 'm', parameters: {} }];

    // Baseline prompt without memories.
    const promptEmpty = createPromptAssembly({ static: 'STATIC SYSTEM PREFIX' });
    mountMemoryIndexFragment(promptEmpty, db, 'ws-1', config);
    const baseDigest = prefixDigestOf(staticSystemPrefixOf(promptEmpty.render()), tools);

    // Seed two memories (one workspace, one global).
    const now = Date.now();
    db.prepare(`
      INSERT INTO memory_items (id, scope, slug, title, summary, body, source_extraction_ids_json, pinned, usage_count, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?);
    `).run('m-1', 'ws-1', 'repo-layout', 'Repo Layout', 'Core lives under core/', 'Detailed layout notes.', 0, 0, now, now);
    db.prepare(`
      INSERT INTO memory_items (id, scope, slug, title, summary, body, source_extraction_ids_json, pinned, usage_count, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?);
    `).run('m-2', 'global', 'style', 'Style', 'Concise Chinese', 'Write clear concise Chinese.', 1, 2, now, now);

    const promptWithMem = createPromptAssembly({ static: 'STATIC SYSTEM PREFIX' });
    mountMemoryIndexFragment(promptWithMem, db, 'ws-1', config);
    const rendered = promptWithMem.render();
    const withMemDigest = prefixDigestOf(staticSystemPrefixOf(rendered), tools);

    // Static prefix hash MUST stay identical with or without memories.
    assert.equal(withMemDigest.prefixHash, baseDigest.prefixHash);
    const boundaryIdx = rendered.indexOf(PROMPT_BOUNDARY);
    const indexIdx = rendered.indexOf('repo-layout');
    assert.ok(boundaryIdx >= 0 && indexIdx > boundaryIdx, 'memory index must appear after PROMPT_BOUNDARY');
    assert.ok(Buffer.byteLength(rendered.slice(indexIdx), 'utf8') <= 512 + 128);

    const tool = createMemoryTool({
      config,
      sqlite: db,
      workspaceIdentity: 'ws-1',
      memoriesDir: join(dir, 'memories'),
      currentPermission: () => createPermissionContext('workspace-write', 'policy', {
        filesystemRead: 'full',
        filesystemWrite: 'partial',
        network: 'full',
        process: 'full',
      }),
    });
    const status = await tool.run({ action: 'status' });
    assert.match(status.text, /items: 2 \(pinned: 1\)/);

    const search = await tool.run({ action: 'search', query: 'layout' });
    assert.match(search.text, /ws-1\/repo-layout/);

    const read1 = await tool.run({ action: 'read', scope: 'ws-1', slug: 'repo-layout' });
    assert.match(read1.text, /Detailed layout notes\./);
    assert.match(read1.text, /usage_count: 1/);

    await tool.run({ action: 'read', scope: 'ws-1', slug: 'repo-layout' });
    const afterReads = listMemoryItems(db, { scope: 'ws-1' }).find((i) => i.slug === 'repo-layout');
    assert.equal(afterReads?.usageCount, 2);
    assert.ok(afterReads?.lastUsedAt !== null);

    await tool.run({ action: 'pin', scope: 'ws-1', slug: 'repo-layout', pinned: true });
    assert.equal(listMemoryItems(db, { scope: 'ws-1' }).find((i) => i.slug === 'repo-layout')?.pinned, true);

    const forgot = await tool.run({ action: 'forget', scope: 'ws-1', slug: 'repo-layout' });
    assert.match(forgot.text, /forgot memory ws-1\/repo-layout/);
    assert.equal(listMemoryItems(db, { scope: 'ws-1' }).some((i) => i.slug === 'repo-layout'), false);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
