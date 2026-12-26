import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createCompactTool } from '../dist/tools/compact.js';
import { createCompaction } from '../dist/session/compaction.js';
import { createSessionLog } from '../dist/session/session.js';
import { recordCacheLedgerEntry } from '../dist/session/cache-ledger.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';
import { hasCode } from './helpers/assertions.ts';

test('compact tool supports fromRef/toRef, topic, status cache health, search, and decompress', async () => {
  const scratch = join(process.cwd(), 'testplace', 'tmp');
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, 'compact-v2-'));
  const db = openSqliteDatabase({ path: join(dir, 'state.sqlite') });
  try {
    applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
    const id = 'compact-v2';
    const session = createSessionLog({ directory: dir, id });
    const pad = 'filler '.repeat(60);
    await session.append({ kind: 'user', text: `first turn SECRET_TOKEN_42 ${pad}` });
    await session.append({ kind: 'assistant', text: `first answer ${pad}` });
    await session.append({ kind: 'turn', ignorable: true, status: 'completed', userSeq: 0, iterations: 1, modelCalls: 1 });
    await session.append({ kind: 'user', text: 'active turn' });

    recordCacheLedgerEntry(db, {
      sessionId: id,
      purpose: 'agent',
      provider: 'messages',
      model: 'claude',
      prefixHash: 'ph-1',
      toolsHash: 'th-1',
      historyHeadHash: 'hh-1',
      inputTokens: 1000,
      hitInputTokens: 920,
      missInputTokens: 80,
      creationInputTokens: 0,
      outputTokens: 20,
    });

    const compaction = createCompaction({
      provider: { async *stream() { yield { type: 'finish' as const, reason: 'stop' as const }; } },
      session,
      directory: dir,
      id,
      limits: { contextTokens: 16000, compactThresholdRatio: 0.7, compactRetainRatio: 0.2, resultBytes: 8192 },
    });
    const tool = createCompactTool({ compaction: () => compaction, session, directory: dir, id, sqlite: db });

    // Conflict between fromSeq and fromRef fails immediately.
    await assert.rejects(
      () => tool.run({ action: 'compress', fromSeq: 0, fromRef: 'm0002', toRef: 'm0001', summary: 'bad' }, { config: {} }),
      (err) => hasCode(err, 'compact_range_invalid'),
    );

    const compressed = await tool.run({ action: 'compress', fromRef: 'm0000', toRef: 'm0001', topic: 'secret', summary: 'folded turn 0' }, { config: {} });
    assert.match(compressed.text, /m0000\.\.m0001/);

    const status = await tool.run({ action: 'status' }, { config: {} });
    assert.match(status.text, /young=1, old=0, inactive=0/);
    assert.match(status.text, /cache health: requests=1, input=1000, hit=920/);

    const blocks = await tool.run({ action: 'blocks' }, { config: {} });
    assert.match(blocks.text, /tier=1, gen=young, survived=0, active=true, topic=secret/);

    const found = await tool.run({ action: 'search', query: 'SECRET_TOKEN_42' }, { config: {} });
    assert.match(found.text, /\[event m0000 seq=0 role=user folded=true\]/);

    const restored = await tool.run({ action: 'decompress', blockId: 1 }, { config: {} });
    assert.match(restored.text, /history_rewritten/);
    assert.equal(((await session.modelView()) as { text?: string }[])[0].text?.includes('SECRET_TOKEN_42'), true);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
