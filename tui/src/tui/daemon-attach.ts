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
  readonly initialFrames: readonly { readonly cursor: number; readonly kind: string; readonly payload: Record<string, unknown> }[];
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
  let attached: {
    latestCursor: number;
    frames: readonly { cursor: number; kind: string; payload: Record<string, unknown> }[];
    truncated: boolean;
  };
  try {
    attached = await client.request('session.attach', { sessionId, afterCursor: cursor });
  } catch (error) {
    client.close();
    throw error;
  }
  cursor = Math.max(cursor, attached.latestCursor);
  client.onNotification((notification) => {
    if (notification.sessionId === sessionId && notification.cursor > cursor) {
      cursor = notification.cursor;
    }
  });
  return {
    client,
    sessionId,
    initialFrames: attached.frames,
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
  try {
    await daemonClient.request('workspace.register', { workspace: projectRoot });
  } catch (error) {
    daemonClient.close();
    throw error;
  }

  const LONG_RUNNING_METHODS = new Set(['run.start', 'run.resume', 'session.compact']);
  const cursors = new Map<string, number>();
  const notificationHandlers = new Set<(message: Record<string, unknown>) => void>();
  const requestHandlers = new Set<(message: HostRequest) => unknown | Promise<unknown>>();
  const pendingInboundRequests = new Map<string, { readonly sessionId: string; readonly requestId: string; readonly kind: 'approval' | 'question' }>();
  const bufferedInitialFrames: { readonly sessionId: string; readonly cursor: number; readonly kind: string; readonly payload: Record<string, unknown> }[] = [];

  const dispatchFrame = (notification: { readonly sessionId: string; readonly cursor: number; readonly notify: string; readonly payload: Record<string, unknown> }): void => {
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
  };

  const flushBufferedFrames = (): void => {
    if (bufferedInitialFrames.length === 0) return;
    if (notificationHandlers.size === 0 && requestHandlers.size === 0) return;
    const batch = bufferedInitialFrames.splice(0, bufferedInitialFrames.length);
    for (const frame of batch) {
      dispatchFrame({ sessionId: frame.sessionId, cursor: frame.cursor, notify: frame.kind, payload: frame.payload });
    }
  };

  daemonClient.onNotification(dispatchFrame);

  const attachSession = async (sessionId: string, afterCursor?: number) => {
    const since = afterCursor ?? cursors.get(sessionId) ?? 0;
    const attached = await daemonClient.request<{
      latestCursor: number;
      frames: readonly { cursor: number; kind: string; payload: Record<string, unknown> }[];
      truncated: boolean;
      provisionalOutput?: unknown;
    }>('session.attach', { sessionId, afterCursor: since, projectRoot });
    // Skip approval/question requests already settled by a later frame in the same batch.
    const settledIds = new Set<string>();
    for (const frame of attached.frames) {
      const inner = typeof frame.payload.notify === 'string' ? frame.payload.notify : frame.kind;
      if ((inner === 'approval.settled' || inner === 'question.settled') && typeof frame.payload.requestId === 'string') {
        settledIds.add(frame.payload.requestId);
      }
    }
    const toDeliver = attached.frames.filter((frame) => {
      const inner = typeof frame.payload.notify === 'string' ? frame.payload.notify : frame.kind;
      if ((inner === 'approval.request' || inner === 'question.request') && typeof frame.payload.requestId === 'string') {
        return !settledIds.has(frame.payload.requestId);
      }
      return true;
    });
    if (notificationHandlers.size === 0 && requestHandlers.size === 0) {
      for (const frame of toDeliver) bufferedInitialFrames.push({ sessionId, ...frame });
    } else {
      for (const frame of toDeliver) {
        dispatchFrame({ sessionId, cursor: frame.cursor, notify: frame.kind, payload: frame.payload });
      }
    }
    cursors.set(sessionId, Math.max(since, attached.latestCursor, cursors.get(sessionId) ?? 0));
    return attached;
  };

  const client: TuiClient = {
    request(method: string, params?: unknown) {
      const paramObj = typeof params === 'object' && params !== null && !Array.isArray(params)
        ? (params as Record<string, unknown>)
        : {};
      const body = { projectRoot, ...paramObj };
      const timeoutMs = LONG_RUNNING_METHODS.has(method) ? 0 : undefined;
      const promise = daemonClient.request<Record<string, unknown>>(method, body, timeoutMs);
      if (method === 'session.create' || method === 'session.open' || method === 'session.observe') {
        return promise.then(async (result) => {
          const nextId = typeof result?.sessionId === 'string'
            ? result.sessionId
            : typeof paramObj.sessionId === 'string'
              ? paramObj.sessionId
              : '';
          if (nextId !== '') {
            await attachSession(nextId).catch(() => {});
          }
          return result;
        }) as ReturnType<TuiClient['request']>;
      }
      if (method === 'session.close') {
        return promise.then(async (result) => {
          const closedId = typeof paramObj.sessionId === 'string' ? paramObj.sessionId : '';
          if (closedId !== '') {
            await daemonClient.request('session.detach', { sessionId: closedId }).catch(() => {});
          }
          return result;
        }) as ReturnType<TuiClient['request']>;
      }
      return promise as ReturnType<TuiClient['request']>;
    },
    onNotification(handler: (message: Record<string, unknown>) => void) {
      notificationHandlers.add(handler);
      flushBufferedFrames();
      return () => { notificationHandlers.delete(handler); };
    },
    onRequest(handler: (message: HostRequest) => unknown | Promise<unknown>) {
      requestHandlers.add(handler);
      flushBufferedFrames();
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
    attachSession,
    lastCursor(sessionId: string) {
      return cursors.get(sessionId) ?? 0;
    },
    close() {
      daemonClient.close();
    },
  };
}
