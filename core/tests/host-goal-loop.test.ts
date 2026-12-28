import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDurableEngine } from '../dist/durable/engine.js';
import { applyGoalEvaluation, createGoalStore, evaluateGoalContinuation } from '../dist/goal/index.js';
import { createKernel } from '../dist/kernel/kernel.js';
import { createLoop } from '../dist/kernel/loop.js';
import { createPromptAssembly } from '../dist/kernel/prompt.js';
import { createSessionLog } from '../dist/session/session.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';

test('loop drives multiple autonomous goal rounds until GOAL_COMPLETE and persists state across reopen', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ligule-goal-loop-'));
  const sessionDir = join(tempRoot, 'sessions');
  mkdirSync(sessionDir, { recursive: true });
  const dbPath = join(tempRoot, 'state.sqlite');
  let db = openSqliteDatabase({ path: dbPath });
  try {
    applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
    const durable = createDurableEngine({ db });
    const goalStore = createGoalStore(db);
    const sessionId = 'goal-sess-1';
    goalStore.setGoal({ sessionId, objective: 'finish all checks', maxGoalRounds: 5 });

    let calls = 0;
    const provider = {
      name: 'test-goal-provider',
      model: 'test-model',
      async *stream() {
        calls += 1;
        if (calls < 3) {
          yield { type: 'text' as const, text: `working round ${calls}` };
          yield { type: 'finish' as const, reason: 'stop' as const };
          return;
        }
        yield { type: 'text' as const, text: 'verified everything GOAL_COMPLETE' };
        yield { type: 'finish' as const, reason: 'stop' as const };
      },
    };

    const session = createSessionLog({ directory: sessionDir, id: sessionId });
    const kernel = createKernel();
    const loop = createLoop({
      kernel,
      provider,
      prompt: createPromptAssembly({ static: 'goal test' }),
      session,
      sessionId,
    });

    try {
      const result = await loop.run('start goal', {
        evaluateGoalContinuation: async ({ signal, hasPendingSteer, lastText }) => {
          const current = goalStore.getGoal(sessionId);
          if (current === null || current.phase !== 'active') return;
          const evaluation = evaluateGoalContinuation({
            goal: current,
            aborted: signal.aborted,
            hasPendingSteer,
            lastText,
          });
          applyGoalEvaluation({ goalStore, goal: current, evaluation, durable, sessionDir });
          if (evaluation.action === 'continue') {
            return { decision: 'continue', context: evaluation.prompt };
          }
          return { decision: 'accept' };
        },
      });
      assert.equal(calls, 3);
      assert.ok(result.text.includes('GOAL_COMPLETE'));
    } finally {
      await session.close();
    }

    // Reopen SQLite to simulate process restart and verify persisted goal state
    db.close();
    db = openSqliteDatabase({ path: dbPath });
    const reopenedStore = createGoalStore(db);
    const persisted = reopenedStore.getGoal(sessionId);
    assert.ok(persisted);
    assert.equal(persisted.phase, 'complete');
    assert.equal(persisted.roundsStarted, 2);
  } finally {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('loop stops autonomous goal continuation when goal is paused mid-run', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ligule-goal-pause-'));
  const sessionDir = join(tempRoot, 'sessions');
  mkdirSync(sessionDir, { recursive: true });
  const db = openSqliteDatabase({ path: ':memory:' });
  try {
    applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
    const goalStore = createGoalStore(db);
    const sessionId = 'goal-sess-pause';
    goalStore.setGoal({ sessionId, objective: 'keep running', maxGoalRounds: 5 });

    let calls = 0;
    const provider = {
      name: 'test-goal-pause',
      model: 'test-model',
      async *stream() {
        calls += 1;
        if (calls === 1) {
          // Simulate user pausing the goal during round 1
          goalStore.pauseGoal(sessionId);
        }
        yield { type: 'text' as const, text: `round ${calls}` };
        yield { type: 'finish' as const, reason: 'stop' as const };
      },
    };

    const session = createSessionLog({ directory: sessionDir, id: sessionId });
    const loop = createLoop({
      kernel: createKernel(),
      provider,
      prompt: createPromptAssembly({ static: 'goal pause test' }),
      session,
      sessionId,
    });
    try {
      await loop.run('start goal', {
        evaluateGoalContinuation: async ({ signal, hasPendingSteer, lastText }) => {
          const current = goalStore.getGoal(sessionId);
          if (current === null || current.phase !== 'active') return;
          const evaluation = evaluateGoalContinuation({
            goal: current,
            aborted: signal.aborted,
            hasPendingSteer,
            lastText,
          });
          applyGoalEvaluation({ goalStore, goal: current, evaluation });
          if (evaluation.action === 'continue') return { decision: 'continue', context: evaluation.prompt };
          return { decision: 'accept' };
        },
      });
      assert.equal(calls, 1);
      assert.equal(goalStore.getGoal(sessionId)?.phase, 'paused');
      assert.equal(goalStore.getGoal(sessionId)?.roundsStarted, 0);
    } finally {
      await session.close();
    }
  } finally {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
