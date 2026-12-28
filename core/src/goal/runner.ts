/**
 * Goal continuation evaluator and DurableEngine scheduler.
 *
 * @experimental Introduced in v0.1.9; contract may evolve before v0.2.0.
 */
import type { DurableEngine } from '../durable/engine.js';
import type { GoalRecord, GoalStore } from './store.js';

export type GoalEvaluation =
  | { readonly action: 'none' }
  | { readonly action: 'pause'; readonly reason: string }
  | { readonly action: 'block'; readonly blockedCode: string; readonly blockedMessage: string }
  | { readonly action: 'complete' }
  | { readonly action: 'continue'; readonly nextRound: number; readonly prompt: string };

export interface EvaluateGoalContinuationInput {
  readonly goal: GoalRecord | null;
  readonly aborted?: boolean;
  readonly permissionDenied?: boolean;
  readonly budgetExceeded?: boolean;
  readonly goalAchieved?: boolean;
  readonly hasPendingSteer?: boolean;
  readonly lastText?: string;
}

const GOAL_COMPLETE_LINE_RE = /^\s*GOAL_COMPLETE\s*$/m;

export function isGoalMarkedComplete(text: string | undefined): boolean {
  if (typeof text !== 'string') return false;
  return GOAL_COMPLETE_LINE_RE.test(text);
}

export function evaluateGoalContinuation(input: EvaluateGoalContinuationInput): GoalEvaluation {
  const { goal } = input;
  if (goal === null || goal.phase !== 'active') {
    return Object.freeze({ action: 'none' });
  }
  // Human instructions and cancellation always take priority over autonomous continuation.
  if (input.aborted === true) {
    return Object.freeze({ action: 'pause', reason: 'run cancelled by user or signal' });
  }
  if (input.hasPendingSteer === true) {
    return Object.freeze({ action: 'pause', reason: 'paused to prioritize pending user steer input' });
  }
  if (input.permissionDenied === true) {
    return Object.freeze({
      action: 'block',
      blockedCode: 'permission-denied',
      blockedMessage: 'Autonomous goal stopped after permission or approval denial.',
    });
  }
  if (input.budgetExceeded === true) {
    return Object.freeze({
      action: 'block',
      blockedCode: 'budget-exceeded',
      blockedMessage: 'Autonomous goal stopped because the task budget was exceeded.',
    });
  }
  if (input.goalAchieved === true || isGoalMarkedComplete(input.lastText)) {
    return Object.freeze({ action: 'complete' });
  }
  if (goal.roundsStarted >= goal.maxGoalRounds) {
    return Object.freeze({
      action: 'block',
      blockedCode: 'max-rounds-reached',
      blockedMessage: `Reached maxGoalRounds limit (${goal.maxGoalRounds}).`,
    });
  }
  const nextRound = goal.roundsStarted + 1;
  return Object.freeze({
    action: 'continue',
    nextRound,
    prompt: `Continue working toward the active session goal (round ${nextRound}/${goal.maxGoalRounds}): ${goal.objective}\nWhen the goal is fully achieved and verified, call goal_complete with a concise summary (or reply with GOAL_COMPLETE on its own line).`,
  });
}

export interface ApplyGoalEvaluationInput {
  readonly goalStore: GoalStore;
  readonly goal: GoalRecord;
  readonly evaluation: GoalEvaluation;
  readonly durable?: DurableEngine;
  readonly sessionDir?: string;
}

export interface ApplyGoalEvaluationResult {
  readonly goal: GoalRecord;
  readonly durableTaskId?: string;
}

export function applyGoalEvaluation(input: ApplyGoalEvaluationInput): ApplyGoalEvaluationResult {
  const { goalStore, goal, evaluation, durable, sessionDir } = input;
  switch (evaluation.action) {
    case 'none':
      return { goal };
    case 'pause':
      return {
        goal: goalStore.updateGoal({
          id: goal.id,
          sessionId: goal.sessionId,
          expectedRevision: goal.revision,
          phase: 'paused',
        }),
      };
    case 'block':
      return {
        goal: goalStore.updateGoal({
          id: goal.id,
          sessionId: goal.sessionId,
          expectedRevision: goal.revision,
          phase: 'blocked',
          blockedCode: evaluation.blockedCode,
          blockedMessage: evaluation.blockedMessage,
        }),
      };
    case 'complete':
      return {
        goal: goalStore.updateGoal({
          id: goal.id,
          sessionId: goal.sessionId,
          expectedRevision: goal.revision,
          phase: 'complete',
        }),
      };
    case 'continue': {
      const updated = goalStore.incrementRound(goal.id, goal.sessionId, goal.revision);
      let durableTaskId: string | undefined;
      if (durable !== undefined) {
        const submitted = durable.submit({
          requestId: `goal:${goal.id}:round:${updated.roundsStarted}`,
          sessionId: goal.sessionId,
          kind: 'goal_round',
          phase: 'scheduled',
          sideEffectClass: 'idempotent',
          checkpoint: {
            goalId: goal.id,
            round: updated.roundsStarted,
            maxGoalRounds: updated.maxGoalRounds,
            objective: goal.objective,
          },
          ...(sessionDir === undefined ? {} : { sessionDir }),
        });
        durableTaskId = submitted.taskId;
        durable.start(submitted.taskId);
      }
      return { goal: updated, ...(durableTaskId === undefined ? {} : { durableTaskId }) };
    }
  }
}

export function settleGoalRoundTask(
  durable: DurableEngine | undefined,
  taskId: string | undefined,
  outcome: 'completed' | 'aborted' | 'failed',
  detail?: string,
): void {
  if (durable === undefined || taskId === undefined) return;
  try {
    const task = durable.get(taskId);
    if (task === undefined || task.status === 'completed' || task.status === 'failed' || task.status === 'aborted') {
      return;
    }
    if (outcome === 'completed') durable.complete(taskId);
    else if (outcome === 'aborted') durable.abort(taskId, detail);
    else durable.fail(taskId, { detail: detail ?? 'goal round failed' });
  } catch {
    // Task may already have been transitioned by crash recovery.
  }
}

/**
 * Reconcile persisted `goal_round` durable tasks after a Host/Daemon restart so active
 * goals interrupted mid-round pause cleanly instead of leaving orphaned running tasks.
 */
export function reconcilePendingGoalRounds(
  durable: DurableEngine,
  goalStore: GoalStore,
  sessionId?: string,
): number {
  const tasks = durable.store.listByStatus(['pending', 'running', 'sleeping']).filter(
    (task) => task.kind === 'goal_round' && (sessionId === undefined || task.ownerSessionId === sessionId),
  );
  let reconciled = 0;
  for (const task of tasks) {
    if (durable.isOwnerActive(task)) continue;
    durable.abort(task.id, 'interrupted by process restart; goal paused for human resume');
    const goal = goalStore.getGoal(task.ownerSessionId);
    const checkpointGoalId = typeof (task.checkpoint as { goalId?: unknown } | null)?.goalId === 'string'
      ? (task.checkpoint as { goalId: string }).goalId
      : undefined;
    if (goal !== null && goal.phase === 'active' && (checkpointGoalId === undefined || goal.id === checkpointGoalId)) {
      goalStore.updateGoal({
        id: goal.id,
        sessionId: goal.sessionId,
        expectedRevision: goal.revision,
        phase: 'paused',
      });
    }
    reconciled += 1;
  }
  return reconciled;
}
