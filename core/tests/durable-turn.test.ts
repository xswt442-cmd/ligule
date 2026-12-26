import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDurableEngine,
  createDurableTurnTask,
  parkInteraction,
  settleInteraction,
} from '../dist/durable/index.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';

test('durable turn task tracks phases, external tools never replay, and abort cascades to subruns', () => {
  const db = openSqliteDatabase({ path: ':memory:' });
  const engine = createDurableEngine({ db });

  const turn = createDurableTurnTask({
    engine,
    sessionId: 's-1',
    runId: 'r-1',
  });
  assert.equal(turn.deduplicated, false);
  turn.start();
  turn.enterPhase('model_request', { attempt: 1 });
  turn.recordToolBatchStart(['call-ext-1'], 'external_side_effect');

  // Attach a subrun child task to the parent turn.
  const subrun = engine.submit({
    requestId: 'subrun:s-1:r-1:sub-1',
    sessionId: 's-1',
    parentTaskId: turn.taskId,
    kind: 'subrun',
  });
  engine.start(subrun.taskId);

  // Crash recovery on a reopened engine marks dispatched external tool as unknown without replaying it.
  engine.close();
  const engine2 = createDurableEngine({ db });
  const summary = engine2.resume();
  assert.equal(summary.unknownOutcomeTaskIds.length, 1);
  const toolTask = engine2.get(summary.unknownOutcomeTaskIds[0]);
  assert.equal(toolTask?.status, 'failed');
  assert.equal(toolTask?.outcome?.unknown, true);
  assert.equal(toolTask?.outcome?.code, 'tool_outcome_unknown');

  // Test cascading abort with a live turn + child subrun.
  const liveTurn = createDurableTurnTask({ engine: engine2, sessionId: 's-1', runId: 'r-live' });
  liveTurn.start();
  const liveSubrun = engine2.submit({
    requestId: 'subrun:s-1:r-live:sub-live',
    sessionId: 's-1',
    parentTaskId: liveTurn.taskId,
    kind: 'subrun',
  });
  engine2.start(liveSubrun.taskId);
  liveTurn.abort('user_cancel');
  assert.equal(engine2.get(liveTurn.taskId)?.status, 'aborted');
  assert.equal(engine2.get(liveSubrun.taskId)?.status, 'aborted');

  engine2.close();
  db.close();
});

test('durable interaction signal enforces unique settlement and human-only memory permission', () => {
  const db = openSqliteDatabase({ path: ':memory:' });
  const engine = createDurableEngine({ db });

  const turn = createDurableTurnTask({ engine, sessionId: 's-2', runId: 'r-2' });
  turn.start();
  parkInteraction({
    engine,
    taskId: turn.taskId,
    metadata: {
      kind: 'approval',
      sessionId: 's-2',
      runId: 'r-2',
      requestId: 'req-app-1',
      tool: 'exec',
      requestedAt: Date.now(),
    },
  });

  // First response settles uniquely.
  const first = settleInteraction({
    engine,
    sessionId: 's-2',
    runId: 'r-2',
    requestId: 'req-app-1',
    source: 'controller',
    response: { decision: 'allow' },
  });
  assert.equal(first.settled, true);
  assert.equal(first.duplicate, false);
  assert.equal(first.mayRemember, false);

  // Duplicate reply is safely rejected without changing state.
  const second = settleInteraction({
    engine,
    sessionId: 's-2',
    runId: 'r-2',
    requestId: 'req-app-1',
    source: 'human',
    response: { decision: 'deny' },
  });
  assert.equal(second.settled, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.mayRemember, false);

  // Human reply on a separate approval permits saving rule memory.
  parkInteraction({
    engine,
    taskId: turn.taskId,
    metadata: {
      kind: 'approval',
      sessionId: 's-2',
      runId: 'r-2',
      requestId: 'req-app-2',
      tool: 'write',
      requestedAt: Date.now(),
    },
  });
  const humanReply = settleInteraction({
    engine,
    sessionId: 's-2',
    runId: 'r-2',
    requestId: 'req-app-2',
    source: 'human',
    response: { decision: 'allow' },
  });
  assert.equal(humanReply.settled, true);
  assert.equal(humanReply.mayRemember, true);

  // Grant ceiling enforcement denies escalated permission profiles.
  parkInteraction({
    engine,
    taskId: turn.taskId,
    metadata: {
      kind: 'approval',
      sessionId: 's-2',
      runId: 'r-2',
      requestId: 'req-app-ceiling',
      tool: 'exec',
      grantCeiling: 'workspace-write',
      requestedAt: engine.clock.now(),
    },
  });
  const escalated = settleInteraction({
    engine,
    sessionId: 's-2',
    runId: 'r-2',
    requestId: 'req-app-ceiling',
    source: 'controller',
    response: { decision: 'allow' },
    requestedPermissionProfile: 'full-access',
  });
  assert.equal(escalated.settled, false);
  assert.equal(escalated.deniedCode, 'grant_ceiling_exceeded');

  engine.close();
  db.close();
});
