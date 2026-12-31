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
  let hasTruncatedGap = false;
  let diskNextEventSeq: number | null = null;
  let attached: {
    latestCursor: number;
    frames: readonly { cursor: number; kind: string; payload: Record<string, unknown> }[];
    truncated: boolean;
    recoveredFromDisk?: boolean;
    nextEventSeq?: number | null;
  };
  try {
    attached = await client.request('session.attach', { sessionId, afterCursor: cursor });
  } catch (error) {
    client.close();
    throw error;
  }
  hasTruncatedGap = attached.truncated;
  diskNextEventSeq = attached.recoveredFromDisk ? (attached.nextEventSeq ?? null) : null;
  if (!attached.truncated) {
    cursor = Math.max(cursor, attached.latestCursor);
  } else if (attached.frames.length > 0 && !attached.recoveredFromDisk) {
    cursor = Math.max(cursor, attached.frames[attached.frames.length - 1]!.cursor);
  }
  client.onNotification((notification) => {
    if (!hasTruncatedGap && notification.sessionId === sessionId && notification.cursor > cursor) {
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
        frames: readonly { cursor: number; kind: string; payload: Record<string, unknown> }[];
        truncated: boolean;
        recoveredFromDisk?: boolean;
        nextEventSeq?: number | null;
      }>('session.replay', {
        sessionId,
        afterCursor: cursor,
        ...(diskNextEventSeq === null ? {} : { afterEventSeq: diskNextEventSeq }),
      });
      hasTruncatedGap = replayed.truncated;
      diskNextEventSeq = replayed.recoveredFromDisk && replayed.truncated ? (replayed.nextEventSeq ?? diskNextEventSeq) : null;
      if (!replayed.truncated) {
        cursor = Math.max(cursor, replayed.latestCursor);
      } else if (replayed.frames.length > 0 && !replayed.recoveredFromDisk) {
        cursor = Math.max(cursor, replayed.frames[replayed.frames.length - 1]!.cursor);
      }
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
  const attachingBuffers = new Map<string, { readonly sessionId: string; readonly cursor: number; readonly notify: string; readonly payload: Record<string, unknown> }[]>();
  const pendingRecoveryBuffers = new Map<string, { readonly sessionId: string; readonly cursor: number; readonly notify: string; readonly payload: Record<string, unknown> }[]>();
  const recoveryGaps = new Set<string>();
  const notificationHandlers = new Set<(message: Record<string, unknown>) => void>();
  const requestHandlers = new Set<(message: HostRequest) => unknown | Promise<unknown>>();
  const pendingInboundRequests = new Map<string, { readonly sessionId: string; readonly requestId: string; readonly kind: 'approval' | 'question' }>();
  const pendingSessionRequests = new Map<string, Map<string, HostRequest>>();
  const bufferedInitialFrames: { readonly sessionId: string; readonly cursor: number; readonly kind: string; readonly payload: Record<string, unknown> }[] = [];

  const normalizeReplayFrame = (frame: { readonly cursor: number; readonly kind: string; readonly payload: Record<string, unknown> }): { readonly cursor: number; readonly kind: string; readonly payload: Record<string, unknown> } => {
    if (
      frame.kind === 'event'
      && typeof frame.payload.kind === 'string'
      && typeof frame.payload.notify !== 'string'
      && frame.payload.event === undefined
    ) {
      return {
        cursor: frame.cursor,
        kind: frame.kind,
        payload: { notify: 'event', event: frame.payload },
      };
    }
    return frame;
  };

  const dispatchFrame = (notification: { readonly sessionId: string; readonly cursor: number; readonly notify: string; readonly payload: Record<string, unknown> }, skipCursorCheck = false): void => {
    if (!skipCursorCheck && notification.sessionId !== '' && notification.cursor <= (cursors.get(notification.sessionId) ?? 0)) {
      return;
    }
    if (!skipCursorCheck && notification.sessionId !== '' && notification.cursor > (cursors.get(notification.sessionId) ?? 0)) {
      cursors.set(notification.sessionId, notification.cursor);
    }
    const payload = notification.payload;
    const innerNotify = typeof payload.notify === 'string' ? payload.notify : notification.notify;
    const clearPendingRequest = (reqId: string): void => {
      const tracked = pendingInboundRequests.get(reqId);
      pendingInboundRequests.delete(reqId);
      if (tracked !== undefined) {
        const byReq = pendingSessionRequests.get(tracked.sessionId);
        if (byReq !== undefined) {
          byReq.delete(reqId);
          if (byReq.size === 0) pendingSessionRequests.delete(tracked.sessionId);
        }
      }
    };
    if (innerNotify === 'approval.settled' || innerNotify === 'question.settled' || innerNotify === 'interaction.cancelled') {
      if (typeof payload.requestId === 'string') clearPendingRequest(payload.requestId);
    }
    if (innerNotify === 'approval.request' || innerNotify === 'question.request') {
      const reqId = typeof payload.requestId === 'string' ? payload.requestId : `daemon-req-${notification.cursor}`;
      const kind: 'approval' | 'question' = innerNotify === 'question.request' ? 'question' : 'approval';
      pendingInboundRequests.set(reqId, { sessionId: notification.sessionId, requestId: reqId, kind });
      const inbound: HostRequest = {
        id: reqId,
        method: innerNotify,
        params: payload,
      };
      let byReq = pendingSessionRequests.get(notification.sessionId);
      if (byReq === undefined) {
        byReq = new Map();
        pendingSessionRequests.set(notification.sessionId, byReq);
      }
      byReq.set(reqId, inbound);
      for (const handler of requestHandlers) {
        void Promise.resolve(handler(inbound)).then((result) => {
          if (result !== undefined && pendingInboundRequests.has(reqId)) {
            clearPendingRequest(reqId);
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
      dispatchFrame({ sessionId: frame.sessionId, cursor: frame.cursor, notify: frame.kind, payload: frame.payload }, true);
    }
  };

  daemonClient.onNotification((notification) => {
    if (notification.sessionId !== '') {
      const liveBuffer = attachingBuffers.get(notification.sessionId);
      if (liveBuffer !== undefined) {
        liveBuffer.push(notification);
        return;
      }
      if (recoveryGaps.has(notification.sessionId)) {
        const saved = pendingRecoveryBuffers.get(notification.sessionId) ?? [];
        saved.push(notification);
        pendingRecoveryBuffers.set(notification.sessionId, saved);
        return;
      }
    }
    dispatchFrame(notification);
  });

  const attachSession = async (sessionId: string, afterCursor?: number) => {
    const since = afterCursor ?? cursors.get(sessionId) ?? 0;
    const liveBuffer: { readonly sessionId: string; readonly cursor: number; readonly notify: string; readonly payload: Record<string, unknown> }[] = [
      ...(pendingRecoveryBuffers.get(sessionId) ?? []),
    ];
    pendingRecoveryBuffers.delete(sessionId);
    attachingBuffers.set(sessionId, liveBuffer);
    type ReplayFrame = { readonly cursor: number; readonly kind: string; readonly payload: Record<string, unknown> };
    type AttachResponse = {
      readonly latestCursor: number;
      readonly frames: readonly ReplayFrame[];
      readonly truncated: boolean;
      readonly recoveredFromDisk?: boolean;
      readonly nextEventSeq?: number | null;
      readonly provisionalOutput?: unknown;
    };
    let attached: AttachResponse;
    const collectedFrames: ReplayFrame[] = [];
    let truncated = false;
    let recoveredFromDisk = false;
    let serverLatestCursor = since;
    let lastNonDiskDeliveredCursor = since;
    let attachSucceeded = false;
    try {
      attached = await daemonClient.request<AttachResponse>('session.attach', { sessionId, afterCursor: since, projectRoot });
      serverLatestCursor = Math.max(serverLatestCursor, attached.latestCursor);
      recoveredFromDisk = attached.recoveredFromDisk === true;
      truncated = attached.truncated;
      collectedFrames.push(...attached.frames.map(normalizeReplayFrame));
      let nextEventSeq = attached.nextEventSeq ?? null;
      let pageCursor = attached.frames.length > 0 ? attached.frames[attached.frames.length - 1]!.cursor : since;
      if (!recoveredFromDisk && attached.frames.length > 0) {
        lastNonDiskDeliveredCursor = Math.max(lastNonDiskDeliveredCursor, pageCursor);
      }
      for (let pageIndex = 0; truncated && pageIndex < 64; pageIndex += 1) {
        const page = await daemonClient.request<AttachResponse>('session.replay', {
          sessionId,
          afterCursor: pageCursor,
          ...(recoveredFromDisk && typeof nextEventSeq === 'number' ? { afterEventSeq: nextEventSeq } : {}),
          projectRoot,
        });
        serverLatestCursor = Math.max(serverLatestCursor, page.latestCursor);
        truncated = page.truncated;
        if (page.frames.length === 0) break;
        collectedFrames.push(...page.frames.map(normalizeReplayFrame));
        pageCursor = page.frames[page.frames.length - 1]!.cursor;
        if (page.recoveredFromDisk) {
          recoveredFromDisk = true;
          nextEventSeq = page.nextEventSeq ?? nextEventSeq;
        } else if (!recoveredFromDisk) {
          lastNonDiskDeliveredCursor = Math.max(lastNonDiskDeliveredCursor, pageCursor);
        }
      }
      attachSucceeded = true;
    } catch (error) {
      recoveryGaps.add(sessionId);
      if (liveBuffer.length > 0) {
        const existing = pendingRecoveryBuffers.get(sessionId) ?? [];
        pendingRecoveryBuffers.set(sessionId, [...existing, ...liveBuffer]);
      }
      throw error;
    } finally {
      attachingBuffers.delete(sessionId);
    }

    let mergedFrames: ReplayFrame[];
    if (recoveredFromDisk) {
      const diskByKey = new Map<string, ReplayFrame>();
      for (const frame of collectedFrames) {
        const innerEvent = typeof frame.payload.event === 'object' && frame.payload.event !== null
          ? (frame.payload.event as Record<string, unknown>)
          : undefined;
        const seq = typeof innerEvent?.seq === 'number' ? innerEvent.seq : frame.payload.seq;
        const key = typeof seq === 'number' ? `seq:${seq}` : `cur:${frame.cursor}`;
        diskByKey.set(key, frame);
      }
      const diskOrdered = [...diskByKey.values()].sort((a, b) => {
        const aEv = typeof a.payload.event === 'object' && a.payload.event !== null ? (a.payload.event as Record<string, unknown>) : undefined;
        const bEv = typeof b.payload.event === 'object' && b.payload.event !== null ? (b.payload.event as Record<string, unknown>) : undefined;
        const sa = typeof aEv?.seq === 'number' ? aEv.seq : typeof a.payload.seq === 'number' ? a.payload.seq : a.cursor - 1;
        const sb = typeof bEv?.seq === 'number' ? bEv.seq : typeof b.payload.seq === 'number' ? b.payload.seq : b.cursor - 1;
        return sa - sb;
      });
      const liveByCursor = new Map<number, ReplayFrame>();
      for (const frame of liveBuffer) {
        if (since === 0 || frame.cursor > since) {
          liveByCursor.set(frame.cursor, { cursor: frame.cursor, kind: frame.notify, payload: frame.payload });
        }
      }
      const liveOrdered = [...liveByCursor.values()].sort((a, b) => a.cursor - b.cursor);
      mergedFrames = [...diskOrdered, ...liveOrdered];
    } else {
      const byCursor = new Map<number, ReplayFrame>();
      for (const frame of collectedFrames) {
        if (frame.cursor > since) byCursor.set(frame.cursor, frame);
      }
      for (const frame of liveBuffer) {
        if (frame.cursor > since) {
          byCursor.set(frame.cursor, { cursor: frame.cursor, kind: frame.notify, payload: frame.payload });
        }
      }
      mergedFrames = [...byCursor.values()].sort((a, b) => a.cursor - b.cursor);
    }

    // Skip approval/question requests already settled or cancelled by a later frame in the same batch.
    const settledIds = new Set<string>();
    for (const frame of mergedFrames) {
      const inner = typeof frame.payload.notify === 'string' ? frame.payload.notify : frame.kind;
      if ((inner === 'approval.settled' || inner === 'question.settled' || inner === 'interaction.cancelled') && typeof frame.payload.requestId === 'string') {
        settledIds.add(frame.payload.requestId);
      }
    }
    const toDeliver = mergedFrames.filter((frame) => {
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
        dispatchFrame({ sessionId, cursor: frame.cursor, notify: frame.kind, payload: frame.payload }, true);
      }
    }
    if (attachSucceeded && !truncated) {
      recoveryGaps.delete(sessionId);
      const maxLiveCursor = liveBuffer.reduce((max, frame) => Math.max(max, frame.cursor), 0);
      cursors.set(sessionId, Math.max(since, serverLatestCursor, maxLiveCursor, cursors.get(sessionId) ?? 0));
    } else if (truncated) {
      recoveryGaps.add(sessionId);
      if (!recoveredFromDisk) {
        cursors.set(sessionId, Math.max(since, lastNonDiskDeliveredCursor, cursors.get(sessionId) ?? 0));
      }
    }
    return {
      latestCursor: serverLatestCursor,
      frames: toDeliver,
      truncated,
      ...(attached.provisionalOutput === undefined ? {} : { provisionalOutput: attached.provisionalOutput }),
    };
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
      const cached = new Set(Array.from(pendingSessionRequests.values()).flatMap(requests => [...requests.values()]));
      flushBufferedFrames();
      for (const byReq of pendingSessionRequests.values()) {
        for (const inbound of byReq.values()) {
          if (!cached.has(inbound)) continue;
          void Promise.resolve(handler(inbound)).then((result) => {
            if (result !== undefined && pendingInboundRequests.has(inbound.id)) {
              const tracked = pendingInboundRequests.get(inbound.id)!;
              pendingInboundRequests.delete(inbound.id);
              const sessionMap = pendingSessionRequests.get(tracked.sessionId);
              if (sessionMap !== undefined) {
                sessionMap.delete(inbound.id);
                if (sessionMap.size === 0) pendingSessionRequests.delete(tracked.sessionId);
              }
              void daemonClient.request(tracked.kind === 'question' ? 'question.respond' : 'approval.respond', {
                sessionId: tracked.sessionId,
                requestId: tracked.requestId,
                response: typeof result === 'object' && result !== null ? result : { value: result },
              });
            }
          });
        }
      }
      return () => { requestHandlers.delete(handler); };
    },
    reply(id: string, result: unknown) {
      const tracked = pendingInboundRequests.get(id);
      if (tracked === undefined) return;
      pendingInboundRequests.delete(id);
      const sessionMap = pendingSessionRequests.get(tracked.sessionId);
      if (sessionMap !== undefined) {
        sessionMap.delete(id);
        if (sessionMap.size === 0) pendingSessionRequests.delete(tracked.sessionId);
      }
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
