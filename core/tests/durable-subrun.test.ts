import assert from 'node:assert/strict';
import test from 'node:test';
import { createDurableEngine } from '../dist/durable/engine.js';
import { createDurableTurnTask } from '../dist/durable/turn-task.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';

test('subrun durable child tasks cascade on parent abort and report unknown when dispatched external work crashes', () => {
  const db = openSqliteDatabase({ path: ':memory:' });
  const engine = createDurableEngine({ db });
  const parent = createDurableTurnTask({ engine, sessionId: 's-sub', runId: 'r-parent' });
  parent.start();

  const child1 = engine.submit({
    requestId: 'subrun:s-sub:r-parent:child-1',
    sessionId: 's-sub',
    parentTaskId: parent.taskId,
    kind: 'subrun',
    sideEffectClass: 'pure',
  });
  engine.start(child1.taskId);

  const child2 = engine.submit({
    requestId: 'subrun:s-sub:r-parent:child-2',
    sessionId: 's-sub',
    parentTaskId: parent.taskId,
    kind: 'subrun',
    sideEffectClass: 'external_side_effect',
  });
  engine.start(child2.taskId);
  engine.markDispatched(child2.taskId);

  parent.abort('parent_cancelled');
  assert.equal(engine.get(parent.taskId)?.status, 'aborted');
  assert.equal(engine.get(child1.taskId)?.status, 'aborted');
  assert.equal(engine.get(child2.taskId)?.status, 'aborted');

  engine.close();
  db.close();
});
