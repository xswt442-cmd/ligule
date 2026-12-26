/**
 * Minimal TUI helper for attaching to a local resident Daemon and replaying
 * missed frames by monotonic cursor after reconnect.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import {
  connectDaemonClient,
  isProcessAlive,
  readDaemonDescriptor,
  type DaemonClient,
} from '@ligule/core/daemon.js';

export interface TuiDaemonAttachment {
  readonly client: DaemonClient;
  readonly sessionId: string;
  lastCursor(): number;
  replayMissed(): Promise<{
    readonly latestCursor: number;
    readonly frames: readonly { readonly cursor: number; readonly kind: string; readonly payload: Record<string, unknown> }[];
    readonly truncated: boolean;
  }>;
  close(): void;
}

/**
 * Connect to an active local Daemon descriptor (when `--daemon` or `LIGULE_DAEMON=1` is requested)
 * and attach to `sessionId` starting from `afterCursor`.
 *
 * @experimental
 */
export async function attachTuiToDaemon(
  sessionId: string,
  afterCursor = 0,
): Promise<TuiDaemonAttachment | undefined> {
  const descriptor = await readDaemonDescriptor();
  if (descriptor === undefined || !isProcessAlive(descriptor.pid)) return undefined;
  const client = await connectDaemonClient(descriptor, 'tui');
  let cursor = afterCursor;
  const attached = await client.request<{
    latestCursor: number;
    frames: readonly { cursor: number; kind: string; payload: Record<string, unknown> }[];
    truncated: boolean;
  }>('session.attach', { sessionId, afterCursor: cursor });
  cursor = Math.max(cursor, attached.latestCursor);
  client.onNotification((notification) => {
    if (notification.sessionId === sessionId && notification.cursor > cursor) {
      cursor = notification.cursor;
    }
  });
  return {
    client,
    sessionId,
    lastCursor: () => cursor,
    async replayMissed() {
      const replayed = await client.request<{
        latestCursor: number;
        frames: readonly { cursor: number; kind: string; payload: Record<string, unknown> }[];
        truncated: boolean;
      }>('session.replay', { sessionId, afterCursor: cursor });
      cursor = Math.max(cursor, replayed.latestCursor);
      return replayed;
    },
    close() {
      client.close();
    },
  };
}
