/**
 * Durable task state machine engine with single-transaction checkpoints,
 * idempotent submissions, crash recovery with no-replay enforcement,
 * injectable-clock sleep/signal waits, and cascading parent-child cancellation.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import { randomUUID } from 'node:crypto';
import { KernelError } from '../errors.js';
import type { SqliteDatabase } from '../storage/sqlite.js';
import { createDurableScheduler, type DurableScheduler } from './scheduler.js';
import { createDurableTaskStore, type DurableTaskStore } from './store.js';
import {
  isTerminalStatus,
  SYSTEM_DURABLE_CLOCK,
  type DurableClock,
  type DurableOwnershipFence,
  type DurableResumeSummary,
  type DurableSubmissionInput,
  type DurableSubmissionResult,
  type DurableTaskOutcome,
  type DurableTaskRecord,
} from './types.js';

/**
 * Options for `createDurableEngine`.
 *
 * @experimental
 */
export interface DurableEngineOptions {
  readonly db: SqliteDatabase;
  readonly clock?: DurableClock;
  readonly onWake?: (tasks: readonly DurableTaskRecord[]) => void;
  readonly migrate?: boolean;
  readonly ownerId?: string;
  readonly ownerPid?: number;
  readonly leaseMs?: number;
}

/**
 * Public API of Ligule's durable task state machine.
 *
 * @experimental
 */
export interface DurableEngine {
  readonly store: DurableTaskStore;
  readonly scheduler: DurableScheduler;
  readonly clock: DurableClock;
  /** Idempotently submit a new task keyed by `requestId`. */
  submit(input: DurableSubmissionInput): DurableSubmissionResult;
  /** Fetch a task by ID. */
  get(taskId: string): DurableTaskRecord | undefined;
  /** Transition a task to `running` and increment its attempt count. */
  start(taskId: string): DurableTaskRecord;
  /** Atomically mark a task's current phase as dispatched before executing an external call. */
  markDispatched(taskId: string): DurableTaskRecord;
  /** Atomically commit a phase checkpoint and optional state transition. */
  commitPhase(
    taskId: string,
    update: {
      readonly phase: string;
      readonly checkpoint?: unknown;
      readonly dispatched?: boolean;
      readonly status?: 'pending' | 'running';
    },
    extraTx?: (tx: SqliteDatabase) => void,
  ): DurableTaskRecord;
  /** Park the task in `sleeping` until `wakeAt` (ms) without holding a thread. */
  sleepUntil(taskId: string, wakeAt: number, nextPhase: string, checkpoint?: unknown, fence?: DurableOwnershipFence): DurableTaskRecord;
  /** Park the task in `waiting_signal` for `signalKey`, optionally with a timeout. */
  waitSignal(
    taskId: string,
    signalKey: string,
    nextPhase: string,
    options?: { readonly timeoutAt?: number; readonly checkpoint?: unknown },
  ): DurableTaskRecord;
  /** Deliver a signal payload to waiting tasks keyed by `signalKey`. */
  deliverSignal(signalKey: string, payload: unknown): DurableTaskRecord[];
  /** Mark a task completed with an optional structured outcome. */
  complete(taskId: string, outcome?: DurableTaskOutcome, fence?: DurableOwnershipFence): DurableTaskRecord;
  /** Mark a task failed and cascade cancellation to any non-terminal child tasks. */
  fail(taskId: string, outcome?: DurableTaskOutcome, fence?: DurableOwnershipFence): DurableTaskRecord[];
  /** Mark a task aborted and cascade cancellation to any non-terminal child tasks. */
  abort(taskId: string, reason?: string): DurableTaskRecord[];
  /** Scan persisted tasks on startup or tick: enforce no-replay for dispatched external side effects. */
  resume(): DurableResumeSummary;
  /** Return whether the persisted task's owner process/engine is still alive. */
  isOwnerActive(task: DurableTaskRecord): boolean;
  /** Stop the wake scheduler timer. */
  close(): void;
  /** Subscribe to wake events emitted by scheduler ticks and startup recovery. */
  registerWakeHandler(handler: (tasks: readonly DurableTaskRecord[]) => void): () => void;
}

const activeEngineOwners = new Set<string>();

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function requireTask(store: DurableTaskStore, taskId: string, tx?: SqliteDatabase): DurableTaskRecord {
  const task = store.getTask(taskId, tx);
  if (task === undefined) {
    throw new KernelError('durable_task_not_found', { detail: taskId });
  }
  return task;
}

/**
 * Create a durable task engine backed by SQLite WAL.
 *
 * @experimental
 */
export function createDurableEngine(options: DurableEngineOptions): DurableEngine {
  const clock = options.clock ?? SYSTEM_DURABLE_CLOCK;
  const store = createDurableTaskStore(options.db, { migrate: options.migrate });
  const engineOwnerId = options.ownerId ?? randomUUID();
  const ownerPid = options.ownerPid ?? process.pid;
  const leaseMs = Math.max(100, options.leaseMs ?? 30_000);
  activeEngineOwners.add(engineOwnerId);
  let closed = false;
  const heartbeatIntervalMs = Math.max(1000, Math.floor(leaseMs / 3));
  const heartbeatTimer = options.db.readOnly ? undefined : setInterval(() => {
    if (closed) return;
    try {
      const now = clock.now();
      store.renewLeases(engineOwnerId, now + leaseMs, now);
    } catch {
      // Database may already be closing or locked briefly; next tick retries.
    }
  }, heartbeatIntervalMs);
  heartbeatTimer?.unref?.();

  const isOwnedByActiveProcess = (task: DurableTaskRecord, now: number): boolean => {
    if (task.ownerId === null || task.ownerId === undefined) return false;
    if (task.ownerId === engineOwnerId) return true;
    if (task.ownerPid === process.pid) {
      return activeEngineOwners.has(task.ownerId);
    }
    if (task.ownerPid !== null && task.ownerPid !== undefined) {
      if (!isPidAlive(task.ownerPid)) return false;
      return task.leaseExpiresAt === null || task.leaseExpiresAt === undefined || now < task.leaseExpiresAt;
    }
    return task.leaseExpiresAt !== null && task.leaseExpiresAt !== undefined && now < task.leaseExpiresAt;
  };

  const processDueInTx = (tx: SqliteDatabase, now: number): {
    readonly woken: DurableTaskRecord[];
    readonly timedOut: DurableTaskRecord[];
  } => {
    const woken: DurableTaskRecord[] = [];
    const timedOut: DurableTaskRecord[] = [];
    for (const task of store.listByStatus(['sleeping'], tx)) {
      if (task.wakeAt !== null && task.wakeAt <= now) {
        const next: DurableTaskRecord = {
          ...task,
          status: 'pending',
          wakeAt: null,
          updatedAt: now,
        };
        store.updateTask(next, tx);
        woken.push(next);
      }
    }
    for (const task of store.listByStatus(['waiting_signal'], tx)) {
      if (task.signalTimeoutAt !== null && task.signalTimeoutAt <= now) {
        const next: DurableTaskRecord = {
          ...task,
          status: 'pending',
          signalKey: null,
          signalTimeoutAt: null,
          signalPayload: { timedOut: true },
          updatedAt: now,
        };
        store.updateTask(next, tx);
        timedOut.push(next);
      }
    }
    return { woken, timedOut };
  };

  const cascadeChildrenInTx = (
    tx: SqliteDatabase,
    rootId: string,
    rootStatus: 'failed' | 'aborted',
    now: number,
  ): DurableTaskRecord[] => {
    const updated: DurableTaskRecord[] = [];
    const queue: string[] = [rootId];
    while (queue.length > 0) {
      const parentId = queue.shift()!;
      const children = store.listChildren(parentId, tx);
      for (const child of children) {
        queue.push(child.id);
        if (isTerminalStatus(child.status)) continue;
        // Leave dispatched external side-effect children in `running` during recovery so
        // `resume()` records `tool_outcome_unknown` instead of masking them as `parent_terminated`.
        if (child.status === 'running' && child.sideEffectClass === 'external_side_effect' && child.dispatched) {
          continue;
        }
        const nextChild: DurableTaskRecord = {
          ...child,
          status: 'aborted',
          wakeAt: null,
          signalKey: null,
          signalTimeoutAt: null,
          outcome: { code: 'parent_terminated', detail: `parent task ${rootId} entered ${rootStatus}` },
          updatedAt: now,
        };
        store.updateTask(nextChild, tx);
        updated.push(nextChild);
      }
    }
    return updated;
  };

  const assertOwnershipFence = (task: DurableTaskRecord, fence?: DurableOwnershipFence): void => {
    if (fence === undefined) return;
    if (fence.expectedStatus !== undefined) {
      if (task.status !== fence.expectedStatus) {
        throw new KernelError(fence.expectedStatus === 'pending' ? 'durable_task_not_pending' : 'durable_task_lease_lost', {
          detail: `${task.id}: expected status=${fence.expectedStatus}, got ${task.status}`,
        });
      }
    } else if (task.status !== 'running') {
      throw new KernelError('durable_task_lease_lost', { detail: `${task.id}: status=${task.status}` });
    }
    if (fence.ownerId !== undefined && task.ownerId !== fence.ownerId) {
      throw new KernelError('durable_task_lease_lost', { detail: `${task.id}: owner mismatch` });
    }
    if (fence.attempt !== undefined && task.attempt !== fence.attempt) {
      throw new KernelError('durable_task_lease_lost', { detail: `${task.id}: attempt mismatch` });
    }
  };

  const cascadeTerminate = (
    rootId: string,
    rootStatus: 'failed' | 'aborted',
    rootOutcome: DurableTaskOutcome,
    fence?: DurableOwnershipFence,
  ): DurableTaskRecord[] => {
    const now = clock.now();
    return options.db.transaction((tx) => {
      const updated: DurableTaskRecord[] = [];
      const root = requireTask(store, rootId, tx);
      assertOwnershipFence(root, fence);
      if (!isTerminalStatus(root.status)) {
        const next: DurableTaskRecord = {
          ...root,
          status: rootStatus,
          wakeAt: null,
          signalKey: null,
          signalTimeoutAt: null,
          outcome: rootOutcome,
          updatedAt: now,
        };
        store.updateTask(next, tx);
        updated.push(next);
      }
      updated.push(...cascadeChildrenInTx(tx, rootId, rootStatus, now));
      return updated;
    });
  };

  const processDue = (): DurableTaskRecord[] => {
    const now = clock.now();
    return options.db.transaction((tx) => {
      const { woken, timedOut } = processDueInTx(tx, now);
      return [...woken, ...timedOut];
    });
  };

  const wakeHandlers = new Set<(tasks: readonly DurableTaskRecord[]) => void>();
  const notifyWake = (tasks: readonly DurableTaskRecord[]): void => {
    if (tasks.length === 0) return;
    if (options.onWake !== undefined) {
      try {
        options.onWake(tasks);
      } catch {
        // Isolate wake callback errors so remaining handlers and scheduler rescheduling continue.
      }
    }
    for (const handler of wakeHandlers) {
      try {
        handler(tasks);
      } catch {
        // Isolate individual handler failures so other workspace hosts and the scheduler still run.
      }
    }
  };

  const scheduler = createDurableScheduler({
    clock,
    getNextWakeAt: () => store.nextWakeAt(),
    onTick: () => {
      const woken = processDue();
      if (woken.length > 0) notifyWake(woken);
    },
  });

  const engine: DurableEngine = {
    store,
    scheduler,
    clock,

    submit(input) {
      if (typeof input.requestId !== 'string' || input.requestId.trim() === '') {
        throw new KernelError('durable_request_id_required');
      }
      if (typeof input.sessionId !== 'string' || input.sessionId.trim() === '') {
        throw new KernelError('durable_session_id_required');
      }
      const now = clock.now();
      return options.db.transaction((tx) => {
        const existingTaskId = store.getSubmissionTaskId(input.requestId, tx);
        if (existingTaskId !== undefined) {
          const existingTask = requireTask(store, existingTaskId, tx);
          if (existingTask.ownerSessionId !== input.sessionId) {
            throw new KernelError('durable_request_session_mismatch', {
              detail: `requestId ${input.requestId} belongs to a different session`,
            });
          }
          return {
            requestId: input.requestId,
            taskId: existingTaskId,
            deduplicated: true,
            task: existingTask,
          };
        }
        const taskId = input.taskId ?? randomUUID();
        const record: DurableTaskRecord = {
          id: taskId,
          kind: input.kind,
          ownerSessionId: input.sessionId,
          parentTaskId: input.parentTaskId ?? null,
          status: 'pending',
          phase: input.phase ?? 'init',
          checkpoint: input.checkpoint ?? {},
          sideEffectClass: input.sideEffectClass ?? 'pure',
          dispatched: false,
          wakeAt: null,
          signalKey: null,
          signalPayload: null,
          signalTimeoutAt: null,
          attempt: 0,
          maxAttempts: input.maxAttempts ?? 1,
          outcome: null,
          ownerId: null,
          ownerPid: null,
          leaseExpiresAt: null,
          reconciledAt: null,
          sessionDir: input.sessionDir ?? null,
          createdAt: now,
          updatedAt: now,
        };
        store.insertTask(record, tx);
        store.insertSubmission({
          requestId: input.requestId,
          sessionId: input.sessionId,
          taskId,
          payload: input.payload ?? {},
          createdAt: now,
        }, tx);
        return {
          requestId: input.requestId,
          taskId,
          deduplicated: false,
          task: record,
        };
      });
    },

    get(taskId) {
      return store.getTask(taskId);
    },

    start(taskId) {
      const now = clock.now();
      return options.db.transaction((tx) => {
        const task = requireTask(store, taskId, tx);
        if (isTerminalStatus(task.status)) {
          throw new KernelError('durable_task_terminal', { detail: `${taskId}: ${task.status}` });
        }
        if (task.status !== 'pending') {
          throw new KernelError('durable_task_not_pending', { detail: `${taskId}: ${task.status}` });
        }
        const next: DurableTaskRecord = {
          ...task,
          status: 'running',
          attempt: task.attempt + 1,
          wakeAt: null,
          ownerId: engineOwnerId,
          ownerPid,
          leaseExpiresAt: now + leaseMs,
          updatedAt: now,
        };
        store.updateTask(next, tx);
        return next;
      });
    },

    markDispatched(taskId) {
      const now = clock.now();
      return options.db.transaction((tx) => {
        const task = requireTask(store, taskId, tx);
        if (isTerminalStatus(task.status)) {
          throw new KernelError('durable_task_terminal', { detail: `${taskId}: ${task.status}` });
        }
        const next: DurableTaskRecord = {
          ...task,
          dispatched: true,
          updatedAt: now,
        };
        store.updateTask(next, tx);
        return next;
      });
    },

    commitPhase(taskId, update, extraTx) {
      const now = clock.now();
      return options.db.transaction((tx) => {
        const task = requireTask(store, taskId, tx);
        if (isTerminalStatus(task.status)) {
          throw new KernelError('durable_task_terminal', { detail: `${taskId}: ${task.status}` });
        }
        const next: DurableTaskRecord = {
          ...task,
          phase: update.phase,
          checkpoint: update.checkpoint === undefined ? task.checkpoint : update.checkpoint,
          dispatched: update.dispatched === undefined ? task.dispatched : update.dispatched,
          status: update.status ?? task.status,
          updatedAt: now,
        };
        store.updateTask(next, tx);
        extraTx?.(tx);
        return next;
      });
    },

    sleepUntil(taskId, wakeAt, nextPhase, checkpoint, fence) {
      const now = clock.now();
      const updated = options.db.transaction((tx) => {
        const task = requireTask(store, taskId, tx);
        assertOwnershipFence(task, fence);
        if (isTerminalStatus(task.status)) {
          throw new KernelError('durable_task_terminal', { detail: `${taskId}: ${task.status}` });
        }
        const next: DurableTaskRecord = {
          ...task,
          status: 'sleeping',
          phase: nextPhase,
          checkpoint: checkpoint === undefined ? task.checkpoint : checkpoint,
          wakeAt,
          signalKey: null,
          signalTimeoutAt: null,
          updatedAt: now,
        };
        store.updateTask(next, tx);
        return next;
      });
      scheduler.reschedule();
      return updated;
    },

    waitSignal(taskId, signalKey, nextPhase, waitOptions) {
      const now = clock.now();
      const updated = options.db.transaction((tx) => {
        const task = requireTask(store, taskId, tx);
        if (isTerminalStatus(task.status)) {
          throw new KernelError('durable_task_terminal', { detail: `${taskId}: ${task.status}` });
        }
        const next: DurableTaskRecord = {
          ...task,
          status: 'waiting_signal',
          phase: nextPhase,
          checkpoint: waitOptions?.checkpoint === undefined ? task.checkpoint : waitOptions.checkpoint,
          signalKey,
          signalPayload: null,
          signalTimeoutAt: waitOptions?.timeoutAt ?? null,
          wakeAt: null,
          updatedAt: now,
        };
        store.updateTask(next, tx);
        return next;
      });
      scheduler.reschedule();
      return updated;
    },

    deliverSignal(signalKey, payload) {
      const now = clock.now();
      const delivered = options.db.transaction((tx) => {
        const waiting = store.listBySignalKey(signalKey, tx);
        const updated: DurableTaskRecord[] = [];
        for (const task of waiting) {
          const next: DurableTaskRecord = {
            ...task,
            status: 'pending',
            signalKey: null,
            signalTimeoutAt: null,
            signalPayload: payload,
            updatedAt: now,
          };
          store.updateTask(next, tx);
          updated.push(next);
        }
        return updated;
      });
      scheduler.reschedule();
      return delivered;
    },

    complete(taskId, outcome = {}, fence) {
      const now = clock.now();
      const completed = options.db.transaction((tx) => {
        const task = requireTask(store, taskId, tx);
        assertOwnershipFence(task, fence);
        if (isTerminalStatus(task.status)) return task;
        const next: DurableTaskRecord = {
          ...task,
          status: 'completed',
          wakeAt: null,
          signalKey: null,
          signalTimeoutAt: null,
          outcome,
          updatedAt: now,
        };
        store.updateTask(next, tx);
        return next;
      });
      scheduler.reschedule();
      return completed;
    },

    fail(taskId, outcome = { code: 'durable_task_failed' }, fence) {
      const result = cascadeTerminate(taskId, 'failed', outcome, fence);
      scheduler.reschedule();
      return result;
    },

    abort(taskId, reason = 'cancelled') {
      const result = cascadeTerminate(taskId, 'aborted', { code: 'durable_task_aborted', detail: reason });
      scheduler.reschedule();
      return result;
    },

    isOwnerActive(task) {
      return isOwnedByActiveProcess(task, clock.now());
    },

    resume() {
      const now = clock.now();
      const requeuedTaskIds: string[] = [];
      const unknownOutcomeTaskIds: string[] = [];
      const failedMaxAttemptTaskIds: string[] = [];
      const timedOutSignalTaskIds: string[] = [];
      const wokenTaskIds: string[] = [];

      options.db.transaction((tx) => {
        const running = store.listByStatus(['running'], tx);
        for (const snapshot of running) {
          const task = store.getTask(snapshot.id, tx);
          if (task === undefined || task.status !== 'running') continue;
          if (isOwnedByActiveProcess(task, now)) continue;
          // Non-negotiable safety invariant: never replay dispatched external side-effect tasks.
          if (task.sideEffectClass === 'external_side_effect' && task.dispatched) {
            store.updateTask({
              ...task,
              status: 'failed',
              ownerId: null,
              ownerPid: null,
              leaseExpiresAt: null,
              outcome: {
                code: 'tool_outcome_unknown',
                unknown: true,
                detail: 'external side-effect task was already dispatched before crash; automatic replay is forbidden',
              },
              updatedAt: now,
            }, tx);
            cascadeChildrenInTx(tx, task.id, 'failed', now);
            unknownOutcomeTaskIds.push(task.id);
            continue;
          }

          if (task.attempt < task.maxAttempts) {
            store.updateTask({
              ...task,
              status: 'pending',
              ownerId: null,
              ownerPid: null,
              leaseExpiresAt: null,
              updatedAt: now,
            }, tx);
            requeuedTaskIds.push(task.id);
          } else {
            store.updateTask({
              ...task,
              status: 'failed',
              ownerId: null,
              ownerPid: null,
              leaseExpiresAt: null,
              outcome: {
                code: 'durable_max_attempts_exceeded',
                detail: `attempt ${task.attempt} reached maxAttempts ${task.maxAttempts}`,
              },
              updatedAt: now,
            }, tx);
            cascadeChildrenInTx(tx, task.id, 'failed', now);
            failedMaxAttemptTaskIds.push(task.id);
          }
        }

        const due = processDueInTx(tx, now);
        for (const task of due.woken) wokenTaskIds.push(task.id);
        for (const task of due.timedOut) timedOutSignalTaskIds.push(task.id);
      });

      scheduler.reschedule();
      if (wokenTaskIds.length > 0) {
        const woken = wokenTaskIds
          .map((taskId) => store.getTask(taskId))
          .filter((task): task is DurableTaskRecord => task !== undefined);
        notifyWake(woken);
      }
      return {
        requeuedTaskIds,
        unknownOutcomeTaskIds,
        failedMaxAttemptTaskIds,
        timedOutSignalTaskIds,
        wokenTaskIds,
      };
    },

    registerWakeHandler(handler) {
      wakeHandlers.add(handler);
      return () => {
        wakeHandlers.delete(handler);
      };
    },

    close() {
      closed = true;
      activeEngineOwners.delete(engineOwnerId);
      if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
      wakeHandlers.clear();
      scheduler.stop();
    },
  };

  return engine;
}
