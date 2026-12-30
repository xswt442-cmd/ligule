/**
 * Durable signal adapter for pending approval and user-question interactions.
 * Guarantees unique settlement, source attribution (`human` vs `controller`),
 * and idempotent rejection of duplicate or stale responses.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import type { DurableEngine } from './engine.js';
import type { DurableTaskRecord } from './types.js';

/**
 * Caller identity source for approval/question responses.
 * Only `human` responses may persist approval memory rules.
 *
 * @experimental
 */
export type InteractionResponseSource = 'human' | 'controller';

/**
 * Metadata persisted in the durable checkpoint for a pending approval/question.
 *
 * @experimental
 */
export interface DurableInteractionMetadata {
  readonly kind: 'approval' | 'question';
  readonly sessionId: string;
  readonly runId: string;
  readonly requestId: string;
  readonly tool?: string;
  readonly summary?: Record<string, unknown>;
  readonly grantCeiling?: string;
  readonly projectRoot?: string;
  readonly questions?: readonly unknown[];
  readonly requestedAt: number;
}

/**
 * Outcome returned by `settleInteraction()`.
 *
 * @experimental
 */
export interface SettleInteractionResult {
  readonly settled: boolean;
  readonly duplicate: boolean;
  readonly deniedCode?: string;
  readonly signalKey: string;
  readonly mayRemember: boolean;
  readonly taskIds: readonly string[];
}

const PERMISSION_PROFILE_RANK = new Map<string, number>([
  ['read-only', 0],
  ['workspace-write', 1],
  ['full-access', 2],
]);

function exceedsGrantCeiling(ceiling: string | undefined, requestedProfile: unknown): boolean {
  if (ceiling === undefined) return false;
  // Fail-closed: whenever a ceiling is recorded, unknown ceiling or missing/unknown
  // requested profile MUST be rejected rather than silently allowed.
  const ceilingRank = PERMISSION_PROFILE_RANK.get(ceiling);
  if (ceilingRank === undefined) return true;
  if (typeof requestedProfile !== 'string') return true;
  const requestedRank = PERMISSION_PROFILE_RANK.get(requestedProfile);
  if (requestedRank === undefined) return true;
  return requestedRank > ceilingRank;
}

/**
 * Build the deterministic signal key bound to `(sessionId, runId, requestId)`.
 *
 * @experimental
 */
export function interactionSignalKey(sessionId: string, runId: string, requestId: string): string {
  return `interaction:${sessionId}:${runId}:${requestId}`;
}

/**
 * Persist a pending approval or user question as a durable `waiting_signal` node.
 *
 * @experimental
 */
export function parkInteraction(options: {
  readonly engine: DurableEngine;
  readonly taskId: string;
  readonly metadata: DurableInteractionMetadata;
  readonly timeoutAt?: number;
}): DurableTaskRecord {
  const signalKey = interactionSignalKey(
    options.metadata.sessionId,
    options.metadata.runId,
    options.metadata.requestId,
  );
  return options.engine.waitSignal(options.taskId, signalKey, `awaiting_${options.metadata.kind}`, {
    timeoutAt: options.timeoutAt,
    checkpoint: options.metadata,
  });
}

/**
 * Deliver a response to a pending approval or question signal.
 * Duplicate or expired replies return `{ settled: false, duplicate: true }` without mutating state.
 *
 * @experimental
 */
export function settleInteraction(options: {
  readonly engine: DurableEngine;
  readonly sessionId: string;
  readonly runId: string;
  readonly requestId: string;
  readonly source: InteractionResponseSource;
  readonly response: Record<string, unknown>;
  readonly requestedPermissionProfile?: string;
}): SettleInteractionResult {
  const signalKey = interactionSignalKey(options.sessionId, options.runId, options.requestId);
  const waiting = options.engine.store.listBySignalKey(signalKey);
  if (waiting.length === 0) {
    return {
      settled: false,
      duplicate: true,
      signalKey,
      mayRemember: false,
      taskIds: [],
    };
  }
  const requestedProfile = options.requestedPermissionProfile ?? options.response.permissionProfile;
  for (const task of waiting) {
    const metadata = task.checkpoint as Partial<DurableInteractionMetadata> | null;
    if (exceedsGrantCeiling(metadata?.grantCeiling, requestedProfile)) {
      return {
        settled: false,
        duplicate: false,
        deniedCode: 'grant_ceiling_exceeded',
        signalKey,
        mayRemember: false,
        taskIds: [],
      };
    }
  }
  const mayRemember = options.source === 'human';
  const delivered = options.engine.deliverSignal(signalKey, {
    source: options.source,
    mayRemember,
    response: options.response,
    settledAt: options.engine.clock.now(),
  });
  if (delivered.length === 0) {
    return {
      settled: false,
      duplicate: true,
      signalKey,
      mayRemember: false,
      taskIds: [],
    };
  }
  return {
    settled: true,
    duplicate: false,
    signalKey,
    mayRemember,
    taskIds: delivered.map((task) => task.id),
  };
}
