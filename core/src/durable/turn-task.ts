/**
 * Durable Turn task adapter mapping Run phases onto the durable state machine.
 * Enforces single retry ownership: HTTP transport retries live in model adapters,
 * while durable recovery only requeues non-dispatched or pure/idempotent phases.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import type { DurableEngine } from './engine.js';
import type { DurableTaskRecord, SideEffectClass } from './types.js';

/**
 * Phases recorded for a Turn parent task.
 *
 * @experimental
 */
export type TurnTaskPhase = 'preparing' | 'model_request' | 'tool_batch' | 'settling' | 'completed';

/**
 * Handle controlling the durable lifecycle of one user-initiated Run/Turn.
 *
 * @experimental
 */
export interface DurableTurnTask {
  readonly taskId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly deduplicated: boolean;
  start(): DurableTaskRecord;
  enterPhase(phase: TurnTaskPhase, checkpoint?: unknown): DurableTaskRecord;
  recordToolBatchStart(
    callIds: readonly string[],
    sideEffectClass: SideEffectClass,
    toolNames?: Readonly<Record<string, string>>,
  ): DurableTaskRecord;
  recordToolBatchSettled(callIds: readonly string[]): DurableTaskRecord;
  recordToolOutcome(callId: string, status: 'completed' | 'failed' | 'aborted', code?: string): void;
  complete(outcome?: { readonly code?: string; readonly value?: unknown }): DurableTaskRecord;
  fail(code: string, detail?: string): DurableTaskRecord[];
  abort(reason?: string): DurableTaskRecord[];
}

/**
 * Create or deduplicate a durable parent task for one Turn/Run.
 *
 * @experimental
 */
export function createDurableTurnTask(options: {
  readonly engine: DurableEngine;
  readonly sessionId: string;
  readonly runId: string;
  readonly requestId?: string;
  readonly maxAttempts?: number;
  readonly checkpoint?: unknown;
  readonly sessionDir?: string;
}): DurableTurnTask {
  const requestId = options.requestId ?? `turn:${options.sessionId}:${options.runId}`;
  const submission = options.engine.submit({
    requestId,
    sessionId: options.sessionId,
    kind: 'turn',
    phase: 'preparing',
    sideEffectClass: 'idempotent',
    maxAttempts: options.maxAttempts ?? 1,
    checkpoint: options.checkpoint ?? { runId: options.runId },
    sessionDir: options.sessionDir ?? null,
  });

  const taskId = submission.taskId;
  const toolRequestId = (callId: string): string => `tool:${options.sessionId}:${options.runId}:${callId}`;

  return {
    taskId,
    sessionId: options.sessionId,
    runId: options.runId,
    deduplicated: submission.deduplicated,

    start() {
      return options.engine.start(taskId);
    },

    enterPhase(phase, checkpoint) {
      return options.engine.commitPhase(taskId, {
        phase,
        ...(checkpoint === undefined ? {} : { checkpoint }),
      });
    },

    recordToolBatchStart(callIds, sideEffectClass, toolNames) {
      // Execute tool task creation, start, dispatched flag, and parent phase update
      // in a single atomic SQLite transaction so a crash cannot leave an external
      // side-effect tool started without `dispatched = true`.
      return options.engine.store.db.transaction(() => {
        for (const callId of callIds) {
          const toolName = toolNames?.[callId];
          const sub = options.engine.submit({
            requestId: toolRequestId(callId),
            sessionId: options.sessionId,
            parentTaskId: taskId,
            kind: 'tool',
            phase: 'dispatched',
            sideEffectClass,
            maxAttempts: sideEffectClass === 'external_side_effect' ? 1 : 2,
            checkpoint: { runId: options.runId, callId, ...(toolName === undefined ? {} : { tool: toolName }) },
            sessionDir: options.sessionDir ?? null,
          });
          options.engine.start(sub.taskId);
          if (sideEffectClass === 'external_side_effect') {
            options.engine.markDispatched(sub.taskId);
          }
        }
        return options.engine.commitPhase(taskId, {
          phase: 'tool_batch',
          checkpoint: { runId: options.runId, callIds: [...callIds] },
        });
      });
    },

    recordToolBatchSettled(callIds) {
      return options.engine.store.db.transaction(() => {
        for (const callId of callIds) {
          const existingTaskId = options.engine.store.getSubmissionTaskId(toolRequestId(callId));
          if (existingTaskId !== undefined) {
            const current = options.engine.get(existingTaskId);
            if (current !== undefined && current.status !== 'completed' && current.status !== 'failed' && current.status !== 'aborted') {
              options.engine.complete(existingTaskId, { code: 'settled' });
            }
          }
        }
        const parent = options.engine.get(taskId);
        if (parent !== undefined && parent.status !== 'completed' && parent.status !== 'failed' && parent.status !== 'aborted') {
          return options.engine.commitPhase(taskId, {
            phase: 'model_request',
            checkpoint: { runId: options.runId, lastSettledCallIds: [...callIds] },
          });
        }
        return parent!;
      });
    },

    recordToolOutcome(callId, status, code) {
      const existingTaskId = options.engine.store.getSubmissionTaskId(toolRequestId(callId));
      if (existingTaskId === undefined) return;
      const current = options.engine.get(existingTaskId);
      if (current === undefined || current.status === 'completed' || current.status === 'failed' || current.status === 'aborted') return;
      if (status === 'completed') options.engine.complete(existingTaskId, { code: code ?? 'settled' });
      else if (status === 'aborted') options.engine.abort(existingTaskId, code ?? 'cancelled');
      else options.engine.fail(existingTaskId, { code: code ?? 'tool_failed' });
    },

    complete(outcome) {
      return options.engine.complete(taskId, outcome);
    },

    fail(code, detail) {
      return options.engine.fail(taskId, { code, ...(detail === undefined ? {} : { detail }) });
    },

    abort(reason) {
      return options.engine.abort(taskId, reason);
    },
  };
}
