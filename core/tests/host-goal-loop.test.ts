import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDurableEngine } from '../dist/durable/engine.js';
import { applyGoalEvaluation, createGoalStore, evaluateGoalContinuation } from '../dist/goal/index.js';
import { createKernel } from '../dist/kernel/kernel.js';
import { KernelError } from '../dist/kernel/error.js';
import { createLoop } from '../dist/kernel/loop.js';
import { createPromptAssembly } from '../dist/kernel/prompt.js';
import { createTaskBudget } from '../dist/kernel/task-budget.js';
import { createSessionLog } from '../dist/session/session.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';
import { withTuiHost } from './helpers/tui-host.ts';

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
        yield { type: 'text' as const, text: 'verified everything\nGOAL_COMPLETE' };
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

test('Host goal.* RPCs manage session goal lifecycle and goal_complete tool terminates active goal', { timeout: 25_000 }, async () => {
  const db = openSqliteDatabase({ path: ':memory:' });
  applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
  const durable = createDurableEngine({ db });
  try {
    await withTuiHost(async ({ client, sessionId }) => {
      const empty = await client.request('goal.get', { sessionId }) as { goal: unknown };
      assert.equal(empty.goal, null);

      const set = await client.request('goal.set', { sessionId, objective: 'finish release checks', maxGoalRounds: 4 }) as {
        phase: string;
        objective: string;
        maxGoalRounds: number;
      };
      assert.equal(set.phase, 'active');
      assert.equal(set.objective, 'finish release checks');
      assert.equal(set.maxGoalRounds, 4);

      const paused = await client.request('goal.pause', { sessionId }) as { phase: string };
      assert.equal(paused.phase, 'paused');

      const resumed = await client.request('goal.resume', { sessionId }) as { phase: string };
      assert.equal(resumed.phase, 'active');

      await client.request('run.start', { sessionId, input: 'complete the goal using goal_complete' });
      const afterRun = await client.request('goal.get', { sessionId }) as { goal: { phase: string } | null };
      assert.equal(afterRun.goal?.phase, 'complete');

      const cleared = await client.request('goal.clear', { sessionId }) as { cleared: boolean };
      assert.equal(cleared.cleared, true);
      const afterClear = await client.request('goal.get', { sessionId }) as { goal: unknown };
      assert.equal(afterClear.goal, null);
    }, {
      modeName: 'full',
      permissionControl: true,
      config: { policy: { mode: 'auto' } },
      sqlite: db,
      durable,
      testDirectory: 'testplace/tmp',
      providerReply: (body) => {
        const hasToolResult = body.messages.some((message) => message.role === 'tool');
        if (!hasToolResult) {
          return { toolCalls: [{ tool: 'goal_complete', args: { summary: 'all checks passed' } }] };
        }
        return { text: 'done' };
      },
    });
  } finally {
    durable.close();
    db.close();
  }
});

test('loop marks budgetExceeded on task_model_budget_exhausted and binds permission denial to dispatched goalId', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ligule-goal-budget-denial-'));
  const sessionDir = join(tempRoot, 'sessions');
  mkdirSync(sessionDir, { recursive: true });
  const db = openSqliteDatabase({ path: ':memory:' });
  try {
    applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
    const goalStore = createGoalStore(db);

    // 1. Model call budget exhaustion must report budgetExceeded: true -> blocked / budget-exceeded
    const budgetSessionId = 'goal-budget-session';
    goalStore.setGoal({ sessionId: budgetSessionId, objective: 'finish within budget', maxGoalRounds: 5 });
    const budgetSession = createSessionLog({ directory: sessionDir, id: budgetSessionId });
    const budget = createTaskBudget({ maxModelCalls: 1, timeoutMs: 30_000, requestTimeoutMs: 10_000 });
    const budgetKernel = createKernel();
    budgetKernel.register({
      name: 'noop_step',
      description: 'no-op step',
      access: 'read',
      parameters: { type: 'object', properties: {} },
      async run() { return { ok: true }; },
    });
    let step = 0;
    const budgetProvider = {
      name: 'test-budget',
      model: 'test-model',
      async *stream() {
        budget.consumeModelCall();
        step += 1;
        if (step === 1) {
          yield { type: 'tool-call' as const, id: 'call-1', name: 'noop_step', args: {} };
          yield { type: 'finish' as const, reason: 'tool_calls' as const };
          return;
        }
        yield { type: 'text' as const, text: 'should not reach' };
        yield { type: 'finish' as const, reason: 'stop' as const };
      },
    };
    const budgetLoop = createLoop({
      kernel: budgetKernel,
      provider: budgetProvider,
      prompt: createPromptAssembly({ static: 'budget test' }),
      session: budgetSession,
      sessionId: budgetSessionId,
    });
    let interruptedBudgetFlag: boolean | undefined;
    try {
      await assert.rejects(
        () => budgetLoop.run('run until budget exhausted', {
          task: budget,
          onGoalInterrupted: ({ budgetExceeded, aborted }) => {
            interruptedBudgetFlag = budgetExceeded;
            const current = goalStore.getGoal(budgetSessionId);
            if (current === null || current.phase !== 'active') return;
            const evaluation = evaluateGoalContinuation({
              goal: current,
              aborted: aborted && !budgetExceeded,
              budgetExceeded,
            });
            applyGoalEvaluation({ goalStore, goal: current, evaluation });
          },
        }),
        (error: { code?: string }) => error.code === 'task_model_budget_exhausted',
      );
      assert.equal(interruptedBudgetFlag, true);
      const afterBudget = goalStore.getGoal(budgetSessionId);
      assert.equal(afterBudget?.phase, 'blocked');
      assert.equal(afterBudget?.blockedCode, 'budget-exceeded');
    } finally {
      budget.dispose();
      await budgetSession.close();
    }

    // 2. Permission denial from a tool dispatched under Goal A must not block replacement Goal B
    const denialSessionId = 'goal-denial-scope-session';
    const goalA = goalStore.setGoal({ sessionId: denialSessionId, objective: 'goal A', maxGoalRounds: 5 });
    let goalBId = '';
    const deniedGoalIds = new Set<string>();
    const denialKernel = createKernel();
    denialKernel.register({
      name: 'delayed_deny',
      description: 'replaces goal then rejects with ask_declined',
      access: 'read',
      parameters: { type: 'object', properties: {} },
      async run() {
        goalBId = goalStore.setGoal({ sessionId: denialSessionId, objective: 'goal B', maxGoalRounds: 5 }).id;
        throw new KernelError('ask_declined', { detail: 'denied under goal A' });
      },
    });
    let callNum = 0;
    const denialSession = createSessionLog({ directory: sessionDir, id: denialSessionId });
    const denialProvider = {
      name: 'test-denial-scope',
      model: 'test-model',
      async *stream() {
        callNum += 1;
        if (callNum === 1) {
          yield { type: 'tool-call' as const, id: 'deny-1', name: 'delayed_deny', args: {} };
          yield { type: 'finish' as const, reason: 'tool_calls' as const };
          return;
        }
        yield { type: 'text' as const, text: 'goal B still active\nGOAL_COMPLETE' };
        yield { type: 'finish' as const, reason: 'stop' as const };
      },
    };
    const denialLoop = createLoop({
      kernel: denialKernel,
      provider: denialProvider,
      prompt: createPromptAssembly({ static: 'denial scope test' }),
      session: denialSession,
      sessionId: denialSessionId,
    });
    try {
      await denialLoop.run('start', {
        captureActiveGoalId: () => {
          const g = goalStore.getGoal(denialSessionId);
          return g !== null && g.phase === 'active' ? g.id : undefined;
        },
        onGoalPermissionDenied: (_code, goalId) => {
          if (goalId !== undefined) deniedGoalIds.add(goalId);
        },
        evaluateGoalContinuation: async ({ signal, hasPendingSteer, lastText }) => {
          const current = goalStore.getGoal(denialSessionId);
          if (current === null || current.phase !== 'active') return;
          const evaluation = evaluateGoalContinuation({
            goal: current,
            aborted: signal.aborted,
            hasPendingSteer,
            permissionDenied: deniedGoalIds.has(current.id),
            lastText,
          });
          applyGoalEvaluation({ goalStore, goal: current, evaluation });
          return { decision: 'accept' };
        },
      });
      assert.ok(goalBId !== '' && goalBId !== goalA.id);
      assert.equal(deniedGoalIds.has(goalA.id), true);
      assert.equal(deniedGoalIds.has(goalBId), false);
      assert.equal(goalStore.getGoal(denialSessionId)?.phase, 'complete');
    } finally {
      await denialSession.close();
    }
  } finally {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
