import assert from 'node:assert/strict';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { withTuiHost } from './helpers/tui-host.ts';

test('replay completes a partial tail once and validates subsequent events', async () => {
  await withTuiHost(async ({ client, sessionDirectory, sessionId }) => {
    const path = join(sessionDirectory, `${sessionId}.jsonl`);
    const replay = async () => {
      const page = await client.request('session.replay', { sessionId, afterCursor: 0 }) as { frames: { payload: { seq: number } }[] };
      return page.frames;
    };
    const initial = await replay();
    const seq = Math.max(-1, ...initial.map(frame => frame.payload.seq)) + 1;
    await appendFile(path, JSON.stringify({ kind: 'user', seq, text: '追加' }));
    assert.equal((await replay()).length, initial.length);
    await appendFile(path, '\n');
    assert.equal((await replay()).length, initial.length + 1);
    await appendFile(path, JSON.stringify({kind: 'future', seq: seq + 1, ignorable: true}) + '\n');
    assert.equal((await replay()).length, initial.length + 1);
    await appendFile(path, JSON.stringify({kind: 'future', seq: seq + 2}) + '\n');
    await assert.rejects(replay, { code: 'session_event_unsupported' });
  });
});
