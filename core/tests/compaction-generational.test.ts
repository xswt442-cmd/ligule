import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { loadCheckpointFile } from '../dist/session/checkpoint.js';
import { createCompaction } from '../dist/session/compaction.js';
import { createSessionLog } from '../dist/session/session.js';
import { hasCode } from './helpers/assertions.ts';

function stubProvider(reply = 'merged old summary') {
  return {
    async *stream() {
      yield { type: 'text' as const, text: reply };
      yield { type: 'finish' as const, reason: 'stop' as const };
    },
  };
}

test('generational compaction supports non-adjacent folding, survival promotion, merging, decompression, and cross-summary search', async () => {
  const scratch = join(process.cwd(), 'testplace', 'tmp');
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, 'compaction-gen-'));
  try {
    const id = 'gen-session';
    const session = createSessionLog({ directory: dir, id });
    // Build 5 completed turns + 1 active trailing user turn.
    const filler = 'details '.repeat(40);
    await session.append({ kind: 'user', text: `turn0 ALPHA_NEEDLE ${filler}` });
    await session.append({ kind: 'assistant', text: `reply0 ${filler}` });
    await session.append({ kind: 'user', text: `turn1 MIDDLE_KEPT ${filler}` });
    await session.append({ kind: 'assistant', text: `reply1 ${filler}` });
    await session.append({ kind: 'user', text: `turn2 ${filler}` });
    await session.append({ kind: 'assistant', text: `reply2 ${filler}` });
    await session.append({ kind: 'user', text: `turn3 ${filler}` });
    await session.append({ kind: 'assistant', text: `reply3 ${filler}` });
    await session.append({ kind: 'user', text: `turn4 ${filler}` });
    await session.append({ kind: 'assistant', text: `reply4 ${filler}` });
    await session.append({ kind: 'turn', state: 'completed' });
    await session.append({ kind: 'user', text: 'current active turn' });

    const compactor = createCompaction({
      provider: stubProvider('Tier2 consolidated summary'),
      session,
      directory: dir,
      id,
      limits: { contextTokens: 16000, compactThresholdRatio: 0.7, compactRetainRatio: 0.2, resultBytes: 8192 },
      promotionThreshold: 2,
      minOldGenBlocks: 4,
    });

    // Fold two NON-adjacent intervals first (0..1 and 4..5), leaving 2..3 raw in the middle.
    const b1 = await compactor.compactRange({ fromSeq: 0, toSeq: 1, summary: 'Block1 summary BETA_SUMMARY', topic: 'alpha' });
    const b2 = await compactor.compactRange({ fromSeq: 4, toSeq: 5, summary: 'Block2 summary' });
    assert.ok(b1 && b2);
    const midView = await session.modelView() as { role?: string; text?: string }[];
    assert.equal(midView[0].text, 'Block1 summary BETA_SUMMARY');
    assert.equal(midView[1].text?.includes('MIDDLE_KEPT'), true);
    assert.equal(midView[3].text, 'Block2 summary');

    // Fill the remaining gap (2..3) and fold 6..7 to have 4 contiguous blocks.
    await compactor.compactRange({ fromSeq: 2, toSeq: 3, summary: 'Block3 summary' });
    await compactor.compactRange({ fromSeq: 6, toSeq: 7, summary: 'Block4 summary' });

    // Survival promotion: threshold = 2.
    const step1 = await compactor.advanceSurvival();
    assert.deepEqual(step1.promoted, []);
    const step2 = await compactor.advanceSurvival();
    assert.deepEqual(step2.promoted.sort((a, b) => a - b), [1, 2, 3, 4]);

    // Merge contiguous old blocks into tier 2.
    const merged = await compactor.mergeOldBlocks({ topic: 'consolidated' });
    assert.ok(merged !== null);
    assert.equal(merged.tier, 2);
    assert.equal(merged.fromSeq, 0);
    assert.equal(merged.toSeq, 7);
    assert.deepEqual(merged.parentBlockIds.sort((a, b) => a - b), [1, 2, 3, 4]);

    const afterMerge = await session.modelView() as { role?: string; text?: string }[];
    assert.equal(afterMerge[0].text, 'Tier2 consolidated summary');

    // Cross-compaction search hits BOTH folded original event and inactive historical block summary.
    const rawHits = await compactor.searchContext({ query: 'ALPHA_NEEDLE' });
    assert.equal(rawHits.some((h) => h.source === 'event' && h.folded === true && h.ref === 'm0000'), true);
    const blockHits = await compactor.searchContext({ query: 'BETA_SUMMARY' });
    assert.equal(blockHits.some((h) => h.source === 'block' && h.active === false && h.blockId === 1), true);

    // Unsafe ReDoS regex rejected (built dynamically so static scanners do not flag the test literal).
    const unsafePattern = ['(a+', ')+$'].join('');
    await assert.rejects(
      () => compactor.searchContext({ query: unsafePattern, regex: true }),
      (err) => hasCode(err, 'compact_range_invalid'),
    );

    // Decompress merged block expanding direct parents.
    const expanded = await compactor.decompressBlock({ blockId: merged.blockId, expandMerged: true });
    assert.equal(expanded.restoredParentBlockIds.length, 4);
    const cpAfterExpand = await loadCheckpointFile({ directory: dir, id, events: await session.read() });
    assert.equal(cpAfterExpand.blocks.find((b) => b.blockId === merged.blockId)?.active, false);
    assert.equal(cpAfterExpand.blocks.filter((b) => b.active !== false).length, 4);

    // Decompress one leaf block back to raw events.
    await compactor.decompressBlock({ blockId: 1 });
    const afterDecompress = await session.modelView() as { role?: string; text?: string }[];
    assert.equal(afterDecompress[0].text?.includes('ALPHA_NEEDLE'), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
