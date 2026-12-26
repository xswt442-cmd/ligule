import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createSessionCompaction } from '../dist/host/session-compaction.js';
import { createConfig } from '../dist/kernel/config.js';
import { PROMPT_BOUNDARY } from '../dist/kernel/prompt.js';
import { queryCacheLedger } from '../dist/session/cache-ledger.js';
import { loadCheckpointFile } from '../dist/session/checkpoint.js';
import { createCompaction } from '../dist/session/compaction.js';
import { createSessionLog } from '../dist/session/session.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';

test('session-compaction observe advances survival, promotes/merges old blocks, and keeps prefix_hash/tools_hash stable', async () => {
  const scratch = join(process.cwd(), 'testplace', 'tmp');
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, 'host-cache-'));
  const db = openSqliteDatabase({ path: join(dir, 'state.sqlite') });
  try {
    applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
    const id = 'host-cache-session';
    const session = createSessionLog({ directory: dir, id });
    const filler = 'content '.repeat(40);
    for (let i = 0; i < 4; i += 1) {
      await session.append({ kind: 'user', text: `q${i} ${filler}` });
      await session.append({ kind: 'assistant', text: `a${i} ${filler}` });
    }
    await session.append({ kind: 'turn', ignorable: true, status: 'completed', userSeq: 6, iterations: 1, modelCalls: 1 });
    await session.append({ kind: 'user', text: 'latest active turn' });

    const provider = {
      name: 'messages',
      model: 'claude-sonnet',
      withModel: () => provider,
      withGeneration: () => provider,
      async *stream() {
        yield { type: 'text' as const, text: 'auto merged tier2 summary' };
        yield { type: 'finish' as const, reason: 'stop' as const };
      },
    };
    const compactor = createCompaction({
      provider,
      session,
      directory: dir,
      id,
      limits: { contextTokens: 16000, compactThresholdRatio: 0.7, compactRetainRatio: 0.2, resultBytes: 8192 },
      promotionThreshold: 2,
      minOldGenBlocks: 4,
      usagePurpose: 'compaction',
    });
    for (let i = 0; i < 4; i += 1) {
      await compactor.compactRange({ fromSeq: i * 2, toSeq: i * 2 + 1, summary: `block ${i + 1}` });
    }

    const state = {
      compaction: compactor,
      generation: { provider, model: {}, options: {} },
    };
    const sc = createSessionCompaction({
      config: createConfig({ user: {} }),
      provider,
      state,
      session,
      directory: dir,
      id,
      sqlite: db,
      telemetryModel: () => ({ provider: 'messages', model: 'claude-sonnet' }),
      reportProgress() {},
    });
    const tools = [{ name: 'read_file', description: 'read', parameters: {} }];
    const usage = (hit: number) => [{
      type: 'usage' as const,
      input: 1000,
      output: 10,
      cache: {
        source: 'anthropic-messages' as const,
        sourceFields: [],
        hitInputTokens: hit,
        missInputTokens: null,
        creationInputTokens: 0,
        uncachedInputTokens: 1000 - hit,
        providerInputIncludesCache: false,
        consistent: true,
      },
    }];

    // Turn 1: initial.
    await sc.loop.observe({ system: `STATIC\n\n${PROMPT_BOUNDARY}\n\ndyn-1`, tools, messages: [{ role: 'user', text: 'raw head' }] }, usage(900));
    // Turn 2: healthy + dynamic tail changed (static prefix unchanged) + promotes all 4 young blocks -> old -> auto-merges into tier 2!
    await sc.loop.observe({ system: `STATIC\n\n${PROMPT_BOUNDARY}\n\ndyn-2`, tools, messages: [{ role: 'user', text: 'raw head' }, { role: 'assistant', text: 'ok' }] }, usage(950));
    // Turn 3: head rewritten by compaction!
    await sc.loop.observe({ system: `STATIC\n\n${PROMPT_BOUNDARY}\n\ndyn-3`, tools, messages: [{ role: 'user', text: 'auto merged tier2 summary' }] }, usage(500));

    const cp = await loadCheckpointFile({ directory: dir, id, events: await session.read() });
    assert.equal(cp.blocks.some((b) => b.active !== false && b.tier === 2 && b.generation === 'old'), true, 'four old blocks should auto-merge into tier 2');

    const rows = queryCacheLedger(db, id, 10).reverse();
    assert.equal(rows.length, 3);
    assert.equal(rows[0].attribution, 'initial');
    assert.equal(rows[1].attribution, 'healthy');
    assert.equal(rows[2].attribution, 'history_rewritten');
    assert.equal(rows[0].prefixHash, rows[1].prefixHash);
    assert.equal(rows[1].prefixHash, rows[2].prefixHash);
    assert.equal(rows[0].toolsHash, rows[2].toolsHash);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
