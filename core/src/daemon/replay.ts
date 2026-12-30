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
  /** True only when history older than `afterCursor` was evicted from memory and requires disk fallback. */
  readonly truncated: boolean;
  /** True when more matching in-memory frames remain beyond `limit`. */
  readonly hasMore: boolean;
  readonly nextCursor: number;
}

export interface SessionReplayBuffer {
  append(
    sessionId: string,
    kind: ReplayedSessionFrame['kind'],
    payload: Record<string, unknown>,
  ): ReplayedSessionFrame;
  appendWithCursor(
    sessionId: string,
    cursor: number,
    kind: ReplayedSessionFrame['kind'],
    payload: Record<string, unknown>,
  ): ReplayedSessionFrame;
  seedCursor(sessionId: string, cursor: number): void;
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

  const pushFrame = (
    sessionId: string,
    cursor: number,
    kind: ReplayedSessionFrame['kind'],
    payload: Record<string, unknown>,
  ): ReplayedSessionFrame => {
    const prev = cursors.get(sessionId) ?? 0;
    const nextCursor = Math.max(prev + 1, cursor);
    cursors.set(sessionId, nextCursor);
    const frame: ReplayedSessionFrame = {
      cursor: nextCursor,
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
    return frame;
  };

  return {
    append(sessionId, kind, payload) {
      return pushFrame(sessionId, (cursors.get(sessionId) ?? 0) + 1, kind, payload);
    },

    appendWithCursor(sessionId, cursor, kind, payload) {
      return pushFrame(sessionId, cursor, kind, payload);
    },

    seedCursor(sessionId, cursor) {
      const prev = cursors.get(sessionId) ?? 0;
      if (cursor > prev) cursors.set(sessionId, cursor);
    },

    replay(sessionId, afterCursor, limit = 100) {
      const latestCursor = cursors.get(sessionId) ?? 0;
      const list = buffers.get(sessionId) ?? [];
      const earliest = list.length > 0 ? list[0].cursor : latestCursor + 1;
      const truncated = list.length > 0 ? afterCursor + 1 < earliest : latestCursor > afterCursor;
      const allMatching = list.filter((frame) => frame.cursor > afterCursor);
      const pageLimit = Math.max(1, limit);
      const matching = allMatching.slice(0, pageLimit);
      const hasMore = allMatching.length > matching.length;
      const nextCursor = matching.length > 0 ? matching[matching.length - 1]!.cursor : afterCursor;
      return {
        sessionId,
        latestCursor,
        frames: matching,
        truncated,
        hasMore,
        nextCursor,
      };
    },

    latestCursor: (sessionId) => cursors.get(sessionId) ?? 0,

    clear(sessionId) {
      cursors.delete(sessionId);
      buffers.delete(sessionId);
    },
  };
}
