import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import {
  CHECKPOINT_FORMAT_VERSION,
  CHECKPOINT_INPUT_VERSION,
  checkpointPath,
  createBlock,
  createCheckpointFile,
  formatMessageRef,
  loadCheckpointFile,
  parseMessageRef,
  prefixDigest,
  writeCheckpointFile,
} from '../dist/session/checkpoint.js';
import { createSessionLog } from '../dist/session/session.js';

test('formatMessageRef and parseMessageRef round-trip deterministically and reject invalid refs', () => {
  assert.equal(formatMessageRef(0), 'm0000');
  assert.equal(formatMessageRef(42), 'm0042');
  assert.equal(formatMessageRef(12345), 'm12345');
  assert.equal(parseMessageRef('m0000'), 0);
  assert.equal(parseMessageRef('m0042'), 42);
  assert.equal(parseMessageRef(' m12345 '), 12345);
  assert.equal(parseMessageRef('42'), null);
  assert.equal(parseMessageRef('m12'), null);
  assert.equal(parseMessageRef('m-001'), null);
  assert.equal(parseMessageRef('x0001'), null);
  assert.throws(() => formatMessageRef(-1));
});

test('Checkpoint v3 reads legacy v1 and v2 files losslessly and applies generational defaults', async () => {
  assert.equal(CHECKPOINT_FORMAT_VERSION, 3);
  const scratch = join(process.cwd(), 'testplace', 'tmp');
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, 'cp-v3-'));
  try {
    const id = 'cp-compat';
    const session = createSessionLog({ directory: dir, id });
    await session.append({ kind: 'user', text: 'turn zero' });
    await session.append({ kind: 'assistant', text: 'reply zero' });
    await session.append({ kind: 'user', text: 'turn one' });
    await session.append({ kind: 'assistant', text: 'reply one' });
    const events = await session.read();

    // v2 file without generational fields.
    const v2 = {
      formatVersion: 2,
      inputVersion: CHECKPOINT_INPUT_VERSION,
      sessionId: id,
      blocks: [
        { blockId: 1, fromSeq: 0, toSeq: 1, digest: prefixDigest(events.slice(0, 2)), text: 'summary 0..1' },
      ],
    };
    await writeFile(checkpointPath(dir, id), JSON.stringify(v2), 'utf8');
    const readV2 = await loadCheckpointFile({ directory: dir, id, events });
    assert.equal(readV2.reason, '');
    assert.equal(readV2.blocks.length, 1);
    assert.equal(readV2.blocks[0].tier, 1);
    assert.equal(readV2.blocks[0].generation, 'young');
    assert.equal(readV2.blocks[0].survivedCount, 0);
    assert.equal(readV2.blocks[0].active, true);

    // Upgrade to v3 with an inactive audit block overlapping an active merged block.
    const merged = createBlock({
      events: events.slice(0, 4),
      text: 'merged summary',
      fromSeq: 0,
      toSeq: 3,
      blockId: 2,
      tier: 2,
      generation: 'old',
      survivedCount: 0,
      active: true,
      parentBlockIds: [1],
      topic: 'intro',
    });
    const oldInactive = { ...readV2.blocks[0], active: false };
    await writeCheckpointFile(dir, id, createCheckpointFile({ id, blocks: [oldInactive, merged] }));
    const readV3 = await loadCheckpointFile({ directory: dir, id, events });
    assert.equal(readV3.reason, '');
    assert.equal(readV3.blocks.length, 2);
    assert.equal(readV3.blocks[0].active, false);
    assert.equal(readV3.blocks[1].tier, 2);
    assert.deepEqual(readV3.blocks[1].parentBlockIds, [1]);
    assert.equal(readV3.blocks[1].topic, 'intro');

    const view = await session.modelView() as { role?: string; text?: string }[];
    assert.deepEqual(view, [{ role: 'user', text: 'merged summary' }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
