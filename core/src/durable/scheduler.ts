/**
 * Single-timer wake scheduler for durable sleeping tasks and signal timeouts.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import type { DurableClock } from './types.js';

/**
 * Coordinates a single active timer pointing at the earliest pending wake/timeout timestamp.
 *
 * @experimental
 */
export interface DurableScheduler {
  reschedule(): void;
  stop(): void;
  hasTimer(): boolean;
}

export function createDurableScheduler(options: {
  readonly clock: DurableClock;
  readonly getNextWakeAt: () => number | null;
  readonly onTick: () => void;
}): DurableScheduler {
  let handle: unknown = undefined;
  let scheduledAt: number | null = null;
  let stopped = false;

  const clear = (): void => {
    if (handle !== undefined) {
      options.clock.clearTimer(handle);
      handle = undefined;
      scheduledAt = null;
    }
  };

  const reschedule = (): void => {
    if (stopped) return;
    const next = options.getNextWakeAt();
    if (next === null) {
      clear();
      return;
    }
    if (handle !== undefined && scheduledAt === next) return;
    clear();
    scheduledAt = next;
    const delayMs = Math.max(0, next - options.clock.now());
    handle = options.clock.setTimer(() => {
      handle = undefined;
      scheduledAt = null;
      if (stopped) return;
      options.onTick();
      reschedule();
    }, delayMs);
  };

  return {
    reschedule,
    stop() {
      stopped = true;
      clear();
    },
    hasTimer: () => handle !== undefined,
  };
}
