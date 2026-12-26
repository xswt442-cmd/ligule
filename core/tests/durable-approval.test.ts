import assert from 'node:assert/strict';
import test from 'node:test';
import { createDurableEngine } from '../dist/durable/engine.js';
import { createDurableTurnTask } from '../dist/durable/turn-task.js';
import { parkInteraction, settleInteraction } from '../dist/durable/interaction-signal.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';

test('parallel approval interactions use isolated child tasks and grantCeiling fails closed', () => {
  const db = openSqliteDatabase({ path: ':memory:' });
  const engine = createDurableEngine({ db });
  const turn = createDurableTurnTask({ engine, sessionId: 's-app', runId: 'r-app' });
  turn.start();

  const a1 = engine.submit({
    requestId: 'interaction:approval:s-app:r-app:a1',
    sessionId: 's-app',
    parentTaskId: turn.taskId,
    kind: 'interaction',
  });
  const a2 = engine.submit({
    requestId: 'interaction:approval:s-app:r-app:a2',
    sessionId: 's-app',
    parentTaskId: turn.taskId,
    kind: 'interaction',
  });
  parkInteraction({
    engine,
    taskId: a1.taskId,
    metadata: {
      kind: 'approval',
      sessionId: 's-app',
      runId: 'r-app',
      requestId: 'a1',
      grantCeiling: 'workspace-write',
      requestedAt: engine.clock.now(),
    },
  });
  parkInteraction({
    engine,
    taskId: a2.taskId,
    metadata: {
      kind: 'question',
      sessionId: 's-app',
      runId: 'r-app',
      requestId: 'a2',
      requestedAt: engine.clock.now(),
    },
  });

  // Fail-closed: missing requestedPermissionProfile when grantCeiling is set must be denied.
  const deniedMissing = settleInteraction({
    engine,
    sessionId: 's-app',
    runId: 'r-app',
    requestId: 'a1',
    source: 'controller',
    response: { decision: 'allow' },
  });
  assert.equal(deniedMissing.settled, false);
  assert.equal(deniedMissing.deniedCode, 'grant_ceiling_exceeded');

  // Within ceiling succeeds without touching a2 or parent turn checkpoint.
  const allowed = settleInteraction({
    engine,
    sessionId: 's-app',
    runId: 'r-app',
    requestId: 'a1',
    source: 'controller',
    response: { decision: 'allow' },
    requestedPermissionProfile: 'read-only',
  });
  assert.equal(allowed.settled, true);
  assert.equal(engine.get(a2.taskId)?.status, 'waiting_signal');
  assert.equal(engine.get(turn.taskId)?.status, 'running');

  // Cancelling parent aborts pending question interaction.
  turn.abort('user_cancel');
  assert.equal(engine.get(a2.taskId)?.status, 'aborted');

  engine.close();
  db.close();
});
