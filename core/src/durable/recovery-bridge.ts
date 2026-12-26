/**
 * Reconciles durable recovery outcomes (`unknownOutcomeTaskIds`) with append-only
 * Session JSONL logs so dispatched external side-effect tools interrupted by a crash
 * are durably recorded with explicit `tool_outcome_unknown` events and never replayed.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { DurableEngine } from './engine.js';
import type { DurableResumeSummary } from './types.js';
import { createSessionLog } from '../session/session.js';
import { OUTCOME_UNKNOWN } from '../session/repair.js';

export interface ReconcileUnknownOutcomesOptions {
  readonly engine: DurableEngine;
  readonly resumeReport: DurableResumeSummary;
  /** Resolve the on-disk session directory for a given session ID. Return undefined to skip. */
  readonly resolveSessionDirectory: (sessionId: string) => string | undefined | Promise<string | undefined>;
  /** Optional hook notified when reconciling an individual task is deferred (e.g. `session_locked`). */
  readonly onTaskError?: (info: { readonly taskId: string; readonly sessionId: string; readonly error: unknown }) => void;
}

export interface ReconciledUnknownOutcome {
  readonly taskId: string;
  readonly sessionId: string;
  readonly callId: string;
  readonly tool: string;
  readonly written: boolean;
  readonly deferred?: boolean;
}

/**
 * Append explicit `tool_outcome_unknown` events into Session JSONL for any
 * `unknownOutcomeTaskIds` reported by `durable.resume()` or previously persisted
 * unreconciled `tool_outcome_unknown` tasks. Idempotent across repeated calls.
 * Never synthesizes orphan `kind: 'tool'` events when no matching assistant tool call exists.
 *
 * @experimental
 */
export async function reconcileUnknownOutcomesToSessionLogs(
  options: ReconcileUnknownOutcomesOptions,
): Promise<ReconciledUnknownOutcome[]> {
  const results: ReconciledUnknownOutcome[] = [];
  const taskIdSet = new Set<string>(options.resumeReport.unknownOutcomeTaskIds);
  for (const unreconciled of options.engine.store.listUnreconciledUnknownOutcomes()) {
    taskIdSet.add(unreconciled.id);
  }
  if (taskIdSet.size === 0) return results;

  for (const taskId of taskIdSet) {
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
    const persistedDir = typeof task.sessionDir === 'string' && task.sessionDir !== '' ? task.sessionDir : undefined;
    const directory = persistedDir ?? await options.resolveSessionDirectory(task.ownerSessionId);
    if (directory === undefined || !existsSync(join(directory, `${task.ownerSessionId}.jsonl`))) {
      results.push({ taskId, sessionId: task.ownerSessionId, callId, tool, written: false });
      continue;
    }

    const log = createSessionLog({ directory, id: task.ownerSessionId });
    let acquired = false;
    try {
      await log.acquire();
      acquired = true;
      const events = await log.read();
      const hasMatchingToolCall = task.kind !== 'subrun' && events.some((event) => (
        event.kind === 'assistant'
        && Array.isArray(event.toolCalls)
        && event.toolCalls.some((call) => typeof call === 'object' && call !== null && (call as { id?: unknown }).id === callId)
      ));

      if (hasMatchingToolCall) {
        const alreadyRecorded = events.some((event) => event.kind === 'tool' && event.callId === callId);
        if (alreadyRecorded) {
          options.engine.store.markReconciled(taskId, options.engine.clock.now());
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
        options.engine.store.markReconciled(taskId, options.engine.clock.now());
        results.push({ taskId, sessionId: task.ownerSessionId, callId, tool, written: true });
      } else {
        const alreadyRecovered = events.some((event) => (
          event.kind === 'subrunRecovered'
          && (event as { taskId?: unknown }).taskId === taskId
        ));
        if (alreadyRecovered) {
          options.engine.store.markReconciled(taskId, options.engine.clock.now());
          results.push({ taskId, sessionId: task.ownerSessionId, callId, tool, written: false });
          continue;
        }
        await log.append({
          kind: 'subrunRecovered',
          ignorable: true,
          taskId,
          subrunId: typeof checkpoint.subrunId === 'string' && checkpoint.subrunId !== '' ? checkpoint.subrunId : callId,
          tool,
          reason: OUTCOME_UNKNOWN,
          detail: 'dispatched external task ended without a recorded result; no orphan tool event synthesized',
        });
        options.engine.store.markReconciled(taskId, options.engine.clock.now());
        results.push({ taskId, sessionId: task.ownerSessionId, callId, tool, written: true });
      }
    } catch (error) {
      // Isolate per-session lock, parse, or write failures so unrelated workspaces still recover.
      options.onTaskError?.({ taskId, sessionId: task.ownerSessionId, error });
      results.push({ taskId, sessionId: task.ownerSessionId, callId, tool, written: false, deferred: true });
      continue;
    } finally {
      if (acquired) {
        await log.close();
      }
    }
  }
  return results;
}
