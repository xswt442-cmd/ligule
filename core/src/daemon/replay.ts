/**
 * Monotonic session event cursor & replay buffer for reconnect recovery
 * and multi-client approval/question settlement broadcasts.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */

export interface ReplayedSessionFrame {
  readonly cursor: number;
  readonly sessionId: string;
  readonly kind: 'event' | 'delta' | 'approval.settled' | 'question.settled';
  readonly payload: Record<string, unknown>;
  readonly timestamp: number;
}

export interface SessionReplayBufferOptions {
  readonly maxEntriesPerSession?: number;
}

export interface SessionReplaySnapshot {
  readonly sessionId: string;
  readonly latestCursor: number;
  readonly frames: readonly ReplayedSessionFrame[];
  readonly truncated: boolean;
}

export interface SessionReplayBuffer {
  append(
    sessionId: string,
    kind: ReplayedSessionFrame['kind'],
    payload: Record<string, unknown>,
  ): ReplayedSessionFrame;
  replay(sessionId: string, afterCursor: number, limit?: number): SessionReplaySnapshot;
  latestCursor(sessionId: string): number;
  clear(sessionId: string): void;
}

/**
 * Create an in-memory bounded replay buffer keyed by session ID with
 * strictly monotonic per-session cursors.
 *
 * @experimental
 */
export function createSessionReplayBuffer(options: SessionReplayBufferOptions = {}): SessionReplayBuffer {
  const maxEntries = options.maxEntriesPerSession ?? 512;
  const cursors = new Map<string, number>();
  const buffers = new Map<string, ReplayedSessionFrame[]>();
  const settledRequests = new Map<string, Set<string>>();

  return {
    append(sessionId, kind, payload) {
      const cursor = (cursors.get(sessionId) ?? 0) + 1;
      cursors.set(sessionId, cursor);
      const frame: ReplayedSessionFrame = {
        cursor,
        sessionId,
        kind,
        payload,
        timestamp: Date.now(),
      };
      const list = buffers.get(sessionId) ?? [];
      list.push(frame);
      if (list.length > maxEntries) {
        list.splice(0, list.length - maxEntries);
      }
      buffers.set(sessionId, list);
      if ((kind === 'approval.settled' || kind === 'question.settled') && typeof payload.requestId === 'string') {
        const set = settledRequests.get(sessionId) ?? new Set<string>();
        set.add(payload.requestId);
        settledRequests.set(sessionId, set);
      }
      return frame;
    },

    replay(sessionId, afterCursor, limit = 100) {
      const latestCursor = cursors.get(sessionId) ?? 0;
      const list = buffers.get(sessionId) ?? [];
      const earliest = list.length > 0 ? list[0].cursor : latestCursor + 1;
      const truncated = afterCursor > 0 && afterCursor + 1 < earliest;
      const matching = list.filter((frame) => frame.cursor > afterCursor).slice(0, Math.max(1, limit));
      return {
        sessionId,
        latestCursor,
        frames: matching,
        truncated,
      };
    },

    latestCursor: (sessionId) => cursors.get(sessionId) ?? 0,

    clear(sessionId) {
      cursors.delete(sessionId);
      buffers.delete(sessionId);
      settledRequests.delete(sessionId);
    },
  };
}
