/**
 * Reconciles durable recovery outcomes (`unknownOutcomeTaskIds`) with append-only
 * Session JSONL logs so dispatched external side-effect tools interrupted by a crash
 * are durably recorded with explicit `tool_outcome_unknown` events and never replayed.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import type { DurableEngine } from './engine.js';
import type { DurableResumeSummary } from './types.js';
import { createSessionLog } from '../session/session.js';
import { OUTCOME_UNKNOWN } from '../session/repair.js';

export interface ReconcileUnknownOutcomesOptions {
  readonly engine: DurableEngine;
  readonly resumeReport: DurableResumeSummary;
  /** Resolve the on-disk session directory for a given session ID. Return undefined to skip. */
  readonly resolveSessionDirectory: (sessionId: string) => string | undefined | Promise<string | undefined>;
}

export interface ReconciledUnknownOutcome {
  readonly taskId: string;
  readonly sessionId: string;
  readonly callId: string;
  readonly tool: string;
  readonly written: boolean;
}

/**
 * Append explicit `tool_outcome_unknown` tool events into Session JSONL for any
 * `unknownOutcomeTaskIds` reported by `durable.resume()` whose `callId` does not
 * already have a recorded tool result event. Idempotent across repeated calls.
 *
 * @experimental
 */
export async function reconcileUnknownOutcomesToSessionLogs(
  options: ReconcileUnknownOutcomesOptions,
): Promise<ReconciledUnknownOutcome[]> {
  const results: ReconciledUnknownOutcome[] = [];
  if (options.resumeReport.unknownOutcomeTaskIds.length === 0) return results;

  for (const taskId of options.resumeReport.unknownOutcomeTaskIds) {
    const task = options.engine.get(taskId);
    if (task === undefined) continue;
    const checkpoint = (typeof task.checkpoint === 'object' && task.checkpoint !== null && !Array.isArray(task.checkpoint)
      ? task.checkpoint
      : {}) as Record<string, unknown>;
    const callId = typeof checkpoint.callId === 'string' && checkpoint.callId !== ''
      ? checkpoint.callId
      : typeof checkpoint.subrunId === 'string' && checkpoint.subrunId !== ''
        ? checkpoint.subrunId
        : task.id;
    const tool = typeof checkpoint.tool === 'string' && checkpoint.tool !== ''
      ? checkpoint.tool
      : task.kind;
    const directory = await options.resolveSessionDirectory(task.ownerSessionId);
    if (directory === undefined) {
      results.push({ taskId, sessionId: task.ownerSessionId, callId, tool, written: false });
      continue;
    }

    const log = createSessionLog({ directory, id: task.ownerSessionId });
    await log.acquire();
    try {
      const events = await log.read();
      const alreadyRecorded = events.some((event) => event.kind === 'tool' && event.callId === callId);
      if (alreadyRecorded) {
        results.push({ taskId, sessionId: task.ownerSessionId, callId, tool, written: false });
        continue;
      }
      await log.append({
        kind: 'tool',
        tool,
        callId,
        args: {},
        result: {
          content: 'tool call was dispatched before a crash; its external effect is unknown and was not replayed',
          failed: true,
          code: OUTCOME_UNKNOWN,
          reason: 'dispatched without a recorded result; its effect may have landed',
        },
        recovery: { safeToRedo: false, source: 'durable_resume', taskId },
      });
      results.push({ taskId, sessionId: task.ownerSessionId, callId, tool, written: true });
    } finally {
      await log.close();
    }
  }
  return results;
}
