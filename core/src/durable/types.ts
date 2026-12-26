/**
 * Types for Ligule's durable task state machine.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */

/**
 * Lifecycle state of a durable task.
 *
 * @experimental
 */
export type DurableTaskStatus =
  | 'pending'
  | 'running'
  | 'sleeping'
  | 'waiting_signal'
  | 'completed'
  | 'failed'
  | 'aborted';

/**
 * Task kind tag.
 *
 * @experimental
 */
export type DurableTaskKind = 'turn' | 'tool' | 'subrun' | 'sleep' | (string & {});

/**
 * Side-effect classification controlling crash-recovery safety.
 * Tasks marked `external_side_effect` with `dispatched === true` are NEVER replayed.
 *
 * @experimental
 */
export type SideEffectClass = 'pure' | 'idempotent' | 'external_side_effect';

/**
 * Injectable clock and timer interface for deterministic testing.
 *
 * @experimental
 */
export interface DurableClock {
  now(): number;
  setTimer(fn: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
}

/**
 * Structured outcome persisted when a task reaches a terminal state.
 *
 * @experimental
 */
export interface DurableTaskOutcome {
  readonly code?: string;
  readonly detail?: string;
  readonly unknown?: boolean;
  readonly value?: unknown;
}

/**
 * Ownership fencing token checked atomically before mutating a leased task.
 *
 * @experimental
 */
export interface DurableOwnershipFence {
  readonly ownerId?: string | null;
  readonly attempt?: number;
  readonly expectedStatus?: DurableTaskStatus;
}

/**
 * Persisted durable task record.
 *
 * @experimental
 */
export interface DurableTaskRecord {
  readonly id: string;
  readonly kind: DurableTaskKind;
  readonly ownerSessionId: string;
  readonly parentTaskId: string | null;
  readonly status: DurableTaskStatus;
  readonly phase: string;
  readonly checkpoint: unknown;
  readonly sideEffectClass: SideEffectClass;
  readonly dispatched: boolean;
  readonly wakeAt: number | null;
  readonly signalKey: string | null;
  readonly signalPayload: unknown;
  readonly signalTimeoutAt: number | null;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly outcome: DurableTaskOutcome | null;
  readonly ownerId?: string | null;
  readonly ownerPid?: number | null;
  readonly leaseExpiresAt?: number | null;
  readonly reconciledAt?: number | null;
  readonly sessionDir?: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/**
 * Input for idempotent task submission.
 *
 * @experimental
 */
export interface DurableSubmissionInput {
  readonly requestId: string;
  readonly sessionId: string;
  readonly taskId?: string;
  readonly kind: DurableTaskKind;
  readonly parentTaskId?: string | null;
  readonly phase?: string;
  readonly checkpoint?: unknown;
  readonly sideEffectClass?: SideEffectClass;
  readonly maxAttempts?: number;
  readonly payload?: unknown;
  readonly sessionDir?: string | null;
}

/**
 * Result of `submit()`.
 *
 * @experimental
 */
export interface DurableSubmissionResult {
  readonly requestId: string;
  readonly taskId: string;
  readonly deduplicated: boolean;
  readonly task: DurableTaskRecord;
}

/**
 * Summary returned by `resume()`.
 *
 * @experimental
 */
export interface DurableResumeSummary {
  readonly requeuedTaskIds: readonly string[];
  readonly unknownOutcomeTaskIds: readonly string[];
  readonly failedMaxAttemptTaskIds: readonly string[];
  readonly timedOutSignalTaskIds: readonly string[];
  readonly wokenTaskIds: readonly string[];
}

export const SYSTEM_DURABLE_CLOCK: DurableClock = Object.freeze({
  now: () => Date.now(),
  setTimer: (fn: () => void, delayMs: number) => setTimeout(fn, delayMs),
  clearTimer: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
});

export function isTerminalStatus(status: DurableTaskStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'aborted';
}
