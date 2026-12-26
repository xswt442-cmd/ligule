/**
 * TUI adapter for connecting to a local resident Daemon, routing Host protocol
 * requests/notifications/approvals over the Daemon socket, and replaying missed
 * frames by monotonic cursor after reconnect.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import { KernelError, type HostRequest } from '@ligule/core/tui.js';
import {
  connectDaemonClient,
  isProcessAlive,
  readDaemonDescriptor,
  type DaemonClient,
} from '@ligule/core/daemon.js';
import type { TuiClient } from './app.js';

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

export interface DaemonTuiClientBridge {
  readonly client: TuiClient;
  readonly daemonClient: DaemonClient;
  attachSession(sessionId: string, afterCursor?: number): Promise<{
    readonly latestCursor: number;
    readonly frames: readonly { readonly cursor: number; readonly kind: string; readonly payload: Record<string, unknown> }[];
    readonly truncated: boolean;
    readonly provisionalOutput?: unknown;
  }>;
  lastCursor(sessionId: string): number;
  close(): void;
}

/**
 * Connect to an active local Daemon descriptor and attach to `sessionId` starting from `afterCursor`.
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
        frames: readonly { cursor: number; kind: string; readonly payload: Record<string, unknown> }[];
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

/**
 * Create a full `TuiClient` backed by the running local Daemon for `projectRoot`.
 * Routes protocol requests, notifications, and interactive approval/question replies
 * through the authenticated Daemon connection without spawning an in-process Host.
 *
 * @experimental
 */
export async function connectTuiClientToDaemon(projectRoot: string): Promise<DaemonTuiClientBridge> {
  const descriptor = await readDaemonDescriptor();
  if (descriptor === undefined || !isProcessAlive(descriptor.pid)) {
    throw new KernelError('daemon_not_running', { detail: 'no active local daemon found; start one with `ligule daemon start`' });
  }
  const daemonClient = await connectDaemonClient(descriptor, 'tui');
  await daemonClient.request('workspace.register', { workspace: projectRoot });

  const cursors = new Map<string, number>();
  const notificationHandlers = new Set<(message: Record<string, unknown>) => void>();
  const requestHandlers = new Set<(message: HostRequest) => unknown | Promise<unknown>>();
  const pendingInboundRequests = new Map<string, { readonly sessionId: string; readonly requestId: string; readonly kind: 'approval' | 'question' }>();

  daemonClient.onNotification((notification) => {
    if (notification.sessionId !== '' && notification.cursor > (cursors.get(notification.sessionId) ?? 0)) {
      cursors.set(notification.sessionId, notification.cursor);
    }
    const payload = notification.payload;
    const innerNotify = typeof payload.notify === 'string' ? payload.notify : notification.notify;
    if (innerNotify === 'approval.request' || innerNotify === 'question.request') {
      const reqId = typeof payload.requestId === 'string' ? payload.requestId : `daemon-req-${notification.cursor}`;
      const kind: 'approval' | 'question' = innerNotify === 'question.request' ? 'question' : 'approval';
      pendingInboundRequests.set(reqId, { sessionId: notification.sessionId, requestId: reqId, kind });
      const inbound: HostRequest = {
        id: reqId,
        method: innerNotify,
        params: payload,
      };
      for (const handler of requestHandlers) {
        void Promise.resolve(handler(inbound)).then((result) => {
          if (result !== undefined && pendingInboundRequests.has(reqId)) {
            pendingInboundRequests.delete(reqId);
            void daemonClient.request(kind === 'question' ? 'question.respond' : 'approval.respond', {
              sessionId: notification.sessionId,
              requestId: reqId,
              response: typeof result === 'object' && result !== null ? result : { value: result },
            });
          }
        });
      }
      return;
    }
    const message: Record<string, unknown> = {
      ...payload,
      notify: innerNotify,
      ...(notification.sessionId === '' ? {} : { sessionId: notification.sessionId }),
      cursor: notification.cursor,
    };
    for (const handler of notificationHandlers) handler(message);
  });

  const client: TuiClient = {
    request(method: string, params?: unknown) {
      const body = typeof params === 'object' && params !== null && !Array.isArray(params)
        ? { projectRoot, ...(params as Record<string, unknown>) }
        : { projectRoot };
      return daemonClient.request(method, body) as ReturnType<TuiClient['request']>;
    },
    onNotification(handler: (message: Record<string, unknown>) => void) {
      notificationHandlers.add(handler);
      return () => { notificationHandlers.delete(handler); };
    },
    onRequest(handler: (message: HostRequest) => unknown | Promise<unknown>) {
      requestHandlers.add(handler);
      return () => { requestHandlers.delete(handler); };
    },
    reply(id: string, result: unknown) {
      const tracked = pendingInboundRequests.get(id);
      if (tracked === undefined) return;
      pendingInboundRequests.delete(id);
      void daemonClient.request(tracked.kind === 'question' ? 'question.respond' : 'approval.respond', {
        sessionId: tracked.sessionId,
        requestId: tracked.requestId,
        response: typeof result === 'object' && result !== null ? result : { value: result },
      });
    },
    notify() {},
  } as TuiClient;

  return {
    client,
    daemonClient,
    async attachSession(sessionId: string, afterCursor?: number) {
      const since = afterCursor ?? cursors.get(sessionId) ?? 0;
      const attached = await daemonClient.request<{
        latestCursor: number;
        frames: readonly { cursor: number; kind: string; payload: Record<string, unknown> }[];
        truncated: boolean;
        provisionalOutput?: unknown;
      }>('session.attach', { sessionId, afterCursor: since, projectRoot });
      cursors.set(sessionId, Math.max(since, attached.latestCursor));
      return attached;
    },
    lastCursor(sessionId: string) {
      return cursors.get(sessionId) ?? 0;
    },
    close() {
      daemonClient.close();
    },
  };
}
