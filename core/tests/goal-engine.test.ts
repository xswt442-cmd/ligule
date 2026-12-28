import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyGoalEvaluation,
  createGoalStore,
  DEFAULT_MAX_GOAL_ROUNDS,
  evaluateGoalContinuation,
  MAX_ALLOWED_GOAL_ROUNDS,
  reconcilePendingGoalRounds,
} from '../dist/goal/index.js';
import { createDurableEngine } from '../dist/durable/engine.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';

function createMigratedDb() {
  const db = openSqliteDatabase({ path: ':memory:' });
  applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
  return db;
}

test('goal store enforces CAS revision checks, maxGoalRounds bounds, and blocked metadata', () => {
  const db = createMigratedDb();
  try {
    const store = createGoalStore(db);
    assert.throws(
      () => store.setGoal({ sessionId: 's1', objective: 'ship', maxGoalRounds: 0 }),
      (error: { code?: string }) => error.code === 'goal_max_rounds_invalid',
    );
    assert.throws(
      () => store.setGoal({ sessionId: 's1', objective: 'ship', maxGoalRounds: MAX_ALLOWED_GOAL_ROUNDS + 1 }),
      (error: { code?: string }) => error.code === 'goal_max_rounds_invalid',
    );

    const created = store.setGoal({ sessionId: 's1', objective: 'fix failing tests' });
    assert.equal(created.revision, 1);
    assert.equal(created.phase, 'active');
    assert.equal(created.maxGoalRounds, DEFAULT_MAX_GOAL_ROUNDS);
    assert.equal(created.roundsStarted, 0);

    // Blocked phase requires valid code and message
    assert.throws(
      () => store.updateGoal({ id: created.id, sessionId: 's1', expectedRevision: 1, phase: 'blocked' }),
      (error: { code?: string }) => error.code === 'goal_blocked_code_invalid',
    );
    assert.throws(
      () => store.updateGoal({
        id: created.id,
        sessionId: 's1',
        expectedRevision: 1,
        phase: 'blocked',
        blockedCode: 'max-rounds-reached',
      }),
      (error: { code?: string }) => error.code === 'goal_blocked_message_required',
    );

    const paused = store.pauseGoal('s1', 1);
    assert.equal(paused.phase, 'paused');
    assert.equal(paused.revision, 2);

    // Stale CAS revision rejected
    assert.throws(
      () => store.resumeGoal('s1', 1),
      (error: { code?: string }) => error.code === 'goal_conflict',
    );

    const resumed = store.resumeGoal('s1', 2);
    assert.equal(resumed.phase, 'active');
    assert.equal(resumed.revision, 3);
    assert.equal(store.clearGoal('s1'), true);
    assert.equal(store.getGoal('s1'), null);
  } finally {
    db.close();
  }
});

test('evaluateGoalContinuation and applyGoalEvaluation schedule durable rounds and stop at limits', () => {
  const db = createMigratedDb();
  try {
    const durable = createDurableEngine({ db });
    const store = createGoalStore(db);
    let goal = store.setGoal({ sessionId: 's2', objective: 'refactor module', maxGoalRounds: 2 });

    // Round 1 continue -> schedules durable task and increments roundsStarted
    const eval1 = evaluateGoalContinuation({ goal, lastText: 'progress 1' });
    assert.equal(eval1.action, 'continue');
    const applied1 = applyGoalEvaluation({ goalStore: store, goal, evaluation: eval1, durable });
    goal = applied1.goal;
    assert.equal(goal.roundsStarted, 1);
    assert.ok(applied1.durableTaskId);

    // Round 2 continue
    const eval2 = evaluateGoalContinuation({ goal, lastText: 'progress 2' });
    assert.equal(eval2.action, 'continue');
    goal = applyGoalEvaluation({ goalStore: store, goal, evaluation: eval2, durable }).goal;
    assert.equal(goal.roundsStarted, 2);

    // Round 3 hits max-rounds-reached -> blocked
    const eval3 = evaluateGoalContinuation({ goal, lastText: 'still going' });
    assert.equal(eval3.action, 'block');
    if (eval3.action === 'block') {
      assert.equal(eval3.blockedCode, 'max-rounds-reached');
    }
    goal = applyGoalEvaluation({ goalStore: store, goal, evaluation: eval3, durable }).goal;
    assert.equal(goal.phase, 'blocked');
    assert.equal(goal.blockedCode, 'max-rounds-reached');

    // Replacing a goal mints a fresh ID so DurableEngine requestIds never collide
    const replaced = store.setGoal({ sessionId: 's2', objective: 'brand new objective', maxGoalRounds: 3 });
    assert.notEqual(replaced.id, goal.id);
    assert.equal(replaced.roundsStarted, 0);

    // Pending steer pauses autonomous continuation
    const steerGoal = store.setGoal({ sessionId: 's3', objective: 'task with steer', maxGoalRounds: 5 });
    const steerEval = evaluateGoalContinuation({ goal: steerGoal, hasPendingSteer: true });
    assert.equal(steerEval.action, 'pause');

    // Inline prose mentioning GOAL_COMPLETE must NOT prematurely complete the goal
    const inlineEval = evaluateGoalContinuation({ goal: steerGoal, lastText: 'All done. GOAL_COMPLETE' });
    assert.equal(inlineEval.action, 'continue');

    // Standalone-line completion marker transitions to complete
    const completeEval = evaluateGoalContinuation({ goal: steerGoal, lastText: 'All done.\nGOAL_COMPLETE\n' });
    assert.equal(completeEval.action, 'complete');
    const doneGoal = applyGoalEvaluation({ goalStore: store, goal: steerGoal, evaluation: completeEval }).goal;
    assert.equal(doneGoal.phase, 'complete');

    // reconcilePendingGoalRounds aborts in-flight durable goal_round tasks owned by a dead process and pauses active goals
    const deadDurable = createDurableEngine({ db, ownerId: 'dead-host-owner', ownerPid: 999999 });
    const restartGoal = store.setGoal({ sessionId: 's-restart', objective: 'survive restart', maxGoalRounds: 5 });
    const round1 = applyGoalEvaluation({
      goalStore: store,
      goal: restartGoal,
      evaluation: evaluateGoalContinuation({ goal: restartGoal, lastText: 'still working' }),
      durable: deadDurable,
    });
    deadDurable.close();
    assert.ok(round1.durableTaskId);
    const reconciled = reconcilePendingGoalRounds(durable, store, 's-restart');
    assert.equal(reconciled, 1);
    assert.equal(durable.get(round1.durableTaskId!)?.status, 'aborted');
    assert.equal(store.getGoal('s-restart')?.phase, 'paused');
  } finally {
    db.close();
  }
});
