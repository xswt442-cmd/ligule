import type { Frame } from '../protocol';
import type { ClientTransport, ConnectionState } from './types';
import type { StreamSettleWatermarks } from '../session-stream';

export interface WsTransportSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: unknown) => void): void;
}

export interface WsTransportOptions {
  readonly url?: string;
  readonly createSocket?: (url: string) => WsTransportSocket;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly getReplayCursor?: () => { readonly sessionId: string; readonly cursor: number; readonly watermarks?: StreamSettleWatermarks } | undefined;
}

const WS_OPEN = 1;
const MAX_WS_QUEUE_LENGTH = 64;

function defaultWsUrl(): string {
  if (typeof window === 'undefined' || !window.location) return 'ws://127.0.0.1:3080/ws';
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws`;
}

export function createWsTransport(options: WsTransportOptions = {}): ClientTransport {
  const url = options.url ?? defaultWsUrl();
  const baseBackoffMs = options.baseBackoffMs ?? 250;
  const maxBackoffMs = options.maxBackoffMs ?? 10_000;
  const createSocket = options.createSocket ?? ((target: string) => new WebSocket(target) as unknown as WsTransportSocket);

  const frameHandlers = new Set<(text: string) => void>();
  const faultHandlers = new Set<(reason: string) => void>();
  const notificationHandlers = new Set<(message: Frame) => void>();
  const connectionHandlers = new Set<(state: ConnectionState) => void>();
  const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: unknown) => void; timer?: ReturnType<typeof setTimeout> }>();
  const queue: Array<{ readonly id?: string; readonly payload: string }> = [];

  let socket: WsTransportSocket | undefined;
  let closed = false;
  let attempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let nextId = 1;

  const emitConnection = (state: ConnectionState): void => {
    for (const handler of connectionHandlers) handler(state);
  };

  const emitFault = (reason: string): void => {
    for (const handler of faultHandlers) handler(reason);
  };

  const handleRawMessage = (raw: string): void => {
    for (const handler of frameHandlers) handler(raw);
    let parsed: Frame;
    try {
      parsed = JSON.parse(raw) as Frame;
    } catch {
      return;
    }
    if (typeof parsed.id === 'string' && pending.has(parsed.id)) {
      const entry = pending.get(parsed.id)!;
      pending.delete(parsed.id);
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      if (parsed.error !== undefined) {
        entry.reject(new Error(parsed.error.message ?? parsed.error.code ?? 'ws_rpc_error'));
      } else {
        entry.resolve(parsed.result);
      }
      return;
    }
    if (typeof parsed.notify === 'string') {
      for (const handler of notificationHandlers) handler(parsed);
    }
  };

  const flushQueue = (): void => {
    while (socket !== undefined && socket.readyState === WS_OPEN && queue.length > 0) {
      socket.send(queue.shift()!.payload);
    }
  };

  const connect = (): void => {
    if (closed) return;
    emitConnection(attempt === 0 ? 'connecting' : 'reconnecting');
    const ws = createSocket(url);
    socket = ws;

    ws.addEventListener('open', () => {
      if (closed || socket !== ws) return;
      const reconnected = attempt > 0;
      attempt = 0;
      emitConnection('connected');
      if (reconnected) {
        const cursor = options.getReplayCursor?.();
        if (cursor !== undefined) {
          const attachId = `ws-attach-${nextId++}`;
          const timer = setTimeout(() => {
            pending.delete(attachId);
          }, 15_000);
          timer.unref?.();
          pending.set(attachId, {
            timer,
            reject: () => {
              emitFault('ws_attach_failed');
            },
            resolve: (result) => {
              if (result === null || typeof result !== 'object') return;
              const initial = result as {
                readonly frames?: readonly { readonly cursor: number; readonly kind: string; readonly payload?: Record<string, unknown> }[];
                readonly pendingInteractions?: readonly Record<string, unknown>[];
                readonly truncated?: boolean;
                readonly nextEventSeq?: number | null;
                readonly recoveredFromDisk?: boolean;
                readonly provisionalOutput?: unknown;
                readonly activeRunId?: string | null;
                readonly latestCursor?: number;
              };
              const emittedCursors = new Set<number>();
              const settledIds = new Set<string>();
              const seenReqIds = new Set<string>();
              let emittedProvisional = false;
              let provisionalSuperseded = false;
              let heldProvisional: unknown = undefined;
              const targetRunId = typeof initial.activeRunId === 'string' && initial.activeRunId !== ''
                ? initial.activeRunId
                : (typeof initial.provisionalOutput === 'object' && initial.provisionalOutput !== null && typeof (initial.provisionalOutput as { runId?: unknown }).runId === 'string'
                  ? (initial.provisionalOutput as { runId: string }).runId
                  : undefined);
              const emitHeldProvisionalIfNeeded = (): void => {
                if (emittedProvisional || provisionalSuperseded || heldProvisional === undefined || heldProvisional === null) return;
                emittedProvisional = true;
                const draftMsg = { notify: 'provisional.output', sessionId: cursor.sessionId, provisionalOutput: heldProvisional, watermarks: cursor.watermarks } as unknown as Frame;
                const raw = JSON.stringify(draftMsg);
                for (const handler of frameHandlers) handler(raw);
                for (const handler of notificationHandlers) handler(draftMsg);
              };
              const dispatchAttachPage = (page: {
                readonly frames?: readonly { readonly cursor: number; readonly kind: string; readonly payload?: Record<string, unknown> }[];
                readonly pendingInteractions?: readonly Record<string, unknown>[];
                readonly recoveredFromDisk?: boolean;
                readonly provisionalOutput?: unknown;
              }, isInitial: boolean): void => {
                const frames = Array.isArray(page.frames) ? page.frames : [];
                for (const frame of frames) {
                  const payload = frame.payload ?? {};
                  const inner = typeof payload.notify === 'string' ? payload.notify : frame.kind;
                  if ((inner === 'approval.settled' || inner === 'question.settled' || inner === 'interaction.cancelled') && typeof payload.requestId === 'string') {
                    settledIds.add(payload.requestId);
                  }
                }
                const emitSyntheticRequest = (kind: 'approval' | 'question', raw: Record<string, unknown>, fallbackId: string): void => {
                  const reqId = typeof raw.requestId === 'string' && raw.requestId !== '' ? raw.requestId : fallbackId;
                  if (reqId === '' || settledIds.has(reqId) || seenReqIds.has(reqId)) return;
                  seenReqIds.add(reqId);
                  const owner = typeof raw.sessionId === 'string' && raw.sessionId !== '' ? raw.sessionId : cursor.sessionId;
                  const method = kind === 'question' ? 'question.request' : 'approval.request';
                  const frame = JSON.stringify({
                    id: reqId,
                    method,
                    params: { ...raw, sessionId: owner, requestId: reqId },
                  });
                  for (const handler of frameHandlers) handler(frame);
                };
                for (const frame of frames) {
                  if (emittedCursors.has(frame.cursor)) continue;
                  emittedCursors.add(frame.cursor);
                  const payload = frame.payload ?? {};
                  const inner = typeof payload.notify === 'string' ? payload.notify : frame.kind;
                  if (inner === 'approval.request' || inner === 'question.request') {
                    emitSyntheticRequest(inner === 'question.request' ? 'question' : 'approval', payload, `attach-${frame.cursor}`);
                    continue;
                  }
                  const isRawDiskEvent = frame.kind === 'event' && payload.notify === undefined && typeof payload.kind === 'string';
                  const evObj = isRawDiskEvent
                    ? payload
                    : (inner === 'event' && typeof payload.event === 'object' && payload.event !== null ? payload.event as Record<string, unknown> : undefined);
                  if (evObj?.kind === 'turn') {
                    const evRunId = typeof evObj.runId === 'string' ? evObj.runId : undefined;
                    if (targetRunId !== undefined) {
                      if (evRunId === targetRunId) provisionalSuperseded = true;
                    } else if (typeof initial.latestCursor === 'number' && frame.cursor > initial.latestCursor) {
                      provisionalSuperseded = true;
                    }
                  }
                  const message: Frame = isRawDiskEvent
                    ? { notify: 'event', sessionId: cursor.sessionId, cursor: frame.cursor, event: payload }
                    : { ...payload, notify: inner, sessionId: cursor.sessionId, cursor: frame.cursor };
                  const raw = JSON.stringify(message);
                  for (const handler of frameHandlers) handler(raw);
                  for (const handler of notificationHandlers) handler(message);
                }
                if (Array.isArray(page.pendingInteractions)) {
                  for (const item of page.pendingInteractions) {
                    if (item !== null && typeof item === 'object') {
                      emitSyntheticRequest(item.kind === 'question' ? 'question' : 'approval', item, '');
                    }
                  }
                }
                if (isInitial && page.provisionalOutput !== undefined && page.provisionalOutput !== null) {
                  heldProvisional = page.provisionalOutput;
                }
              };
              dispatchAttachPage(initial, true);
              // Drain remaining replay pages when truncated/hasMore.
              let pagesRemaining = 512;
              let lastCursor = Array.isArray(initial.frames) && initial.frames.length > 0
                ? initial.frames[initial.frames.length - 1]!.cursor
                : cursor.cursor;
              let lastEventSeq = typeof initial.nextEventSeq === 'number' ? initial.nextEventSeq : undefined;
              const requestNextPage = (truncated: boolean | undefined): void => {
                if (truncated !== true || closed || socket !== ws) {
                  emitHeldProvisionalIfNeeded();
                  return;
                }
                if (pagesRemaining <= 0) {
                  emitFault('ws_replay_incomplete');
                  return;
                }
                pagesRemaining -= 1;
                const replayId = `ws-replay-${nextId++}`;
                const replayTimer = setTimeout(() => {
                  pending.delete(replayId);
                  emitFault('ws_replay_incomplete');
                }, 15_000);
                replayTimer.unref?.();
                pending.set(replayId, {
                  timer: replayTimer,
                  reject: () => { emitFault('ws_replay_failed'); },
                  resolve: (nextResult) => {
                    if (nextResult === null || typeof nextResult !== 'object') {
                      emitFault('ws_replay_incomplete');
                      return;
                    }
                    const page = nextResult as typeof initial & { readonly hasMore?: boolean };
                    const nextFrames = Array.isArray(page.frames) ? page.frames : [];
                    if (nextFrames.length === 0) {
                      emitFault('ws_replay_incomplete');
                      return;
                    }
                    dispatchAttachPage(page, false);
                    const advancedCursor = nextFrames[nextFrames.length - 1]!.cursor;
                    const advancedSeq = typeof page.nextEventSeq === 'number' ? page.nextEventSeq : lastEventSeq;
                    if (advancedCursor <= lastCursor && (advancedSeq === undefined || advancedSeq === lastEventSeq)) {
                      emitFault('ws_replay_incomplete');
                      return;
                    }
                    lastCursor = Math.max(lastCursor, advancedCursor);
                    lastEventSeq = advancedSeq;
                    requestNextPage(page.hasMore === true || page.truncated === true);
                  },
                });
                ws.send(JSON.stringify({
                  id: replayId,
                  method: 'session.replay',
                  params: {
                    sessionId: cursor.sessionId,
                    afterCursor: lastCursor,
                    ...(lastEventSeq === undefined ? {} : { afterEventSeq: lastEventSeq }),
                  },
                }));
              };
              requestNextPage(initial.truncated);
            },
          });
          ws.send(JSON.stringify({
            id: attachId,
            method: 'session.attach',
            params: {
              sessionId: cursor.sessionId,
              afterCursor: cursor.cursor,
            },
          }));
        }
      }
      flushQueue();
    });

    ws.addEventListener('message', (event) => {
      const data = typeof event === 'object' && event !== null && 'data' in event ? (event as { data: unknown }).data : event;
      if (typeof data === 'string') handleRawMessage(data);
    });

    ws.addEventListener('error', () => {
      emitFault('ws_transport_error');
    });

    ws.addEventListener('close', () => {
      if (closed || socket !== ws) return;
      socket = undefined;
      emitConnection('disconnected');
      for (const [id, entry] of pending.entries()) {
        pending.delete(id);
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        entry.reject(new Error('ws_disconnected'));
      }
      // Drop queued frames so rejected/pre-disconnect calls are never replayed after reconnect.
      queue.length = 0;
      emitFault('ws_disconnected');
      const delay = Math.min(maxBackoffMs, baseBackoffMs * (2 ** attempt));
      attempt += 1;
      reconnectTimer = setTimeout(connect, delay);
      reconnectTimer.unref?.();
    });
  };

  connect();

  const hasWebNotifications = typeof Notification !== 'undefined';

  return {
    kind: 'ws',
    capabilities: Object.freeze({
      nativeFileDialog: false,
      nativeNotifications: false,
      webNotifications: hasWebNotifications,
      quitConfirmation: false,
    }),
    ...(hasWebNotifications ? {
      notifications: {
        permission: async () => Notification.permission === 'granted',
        requestPermission: async () => {
          const result = await Notification.requestPermission();
          return result === 'granted' ? 'granted' : result === 'denied' ? 'denied' : 'default';
        },
        show: async (payload) => {
          if (Notification.permission !== 'granted') return;
          new Notification(payload.kind, { body: payload.sessionName || payload.target?.sessionId || '' });
        },
        onOpen: async () => () => {},
        updateTray: async () => {},
      },
    } : {}),
    send(frame: string): void {
      if (closed) {
        emitFault('ws_closed');
        return;
      }
      if (socket !== undefined && socket.readyState === WS_OPEN) {
        socket.send(frame);
      } else if (attempt > 0) {
        // Fail fast while disconnected/reconnecting instead of queueing for ghost replay.
        emitFault('ws_disconnected');
      } else if (queue.length < MAX_WS_QUEUE_LENGTH) {
        queue.push({ payload: frame });
      } else {
        emitFault('ws_queue_overflow');
      }
    },
    onFrame(handle) {
      frameHandlers.add(handle);
      return () => frameHandlers.delete(handle);
    },
    onLog() {
      return () => {};
    },
    onFault(handle) {
      faultHandlers.add(handle);
      return () => faultHandlers.delete(handle);
    },
    request(method, params, timeoutMs = 30_000): Promise<unknown> {
      if (closed) return Promise.reject(new Error('ws_closed'));
      if ((socket === undefined || socket.readyState !== WS_OPEN) && attempt > 0) {
        return Promise.reject(new Error('ws_disconnected'));
      }
      const id = `ws-${nextId++}`;
      const payload = JSON.stringify({ id, method, params });
      return new Promise((resolve, reject) => {
        const timer = timeoutMs > 0
          ? setTimeout(() => {
              const entry = pending.get(id);
              if (entry === undefined) return;
              pending.delete(id);
              const qIdx = queue.findIndex((item) => item.id === id);
              if (qIdx !== -1) queue.splice(qIdx, 1);
              entry.reject(new Error(`request ${method} timed out`));
            }, timeoutMs)
          : undefined;
        timer?.unref?.();
        pending.set(id, { resolve, reject, timer });
        if (socket !== undefined && socket.readyState === WS_OPEN) {
          socket.send(payload);
        } else if (queue.length < MAX_WS_QUEUE_LENGTH) {
          queue.push({ id, payload });
        } else {
          const entry = pending.get(id);
          if (entry !== undefined) {
            pending.delete(id);
            if (entry.timer !== undefined) clearTimeout(entry.timer);
            entry.reject(new Error('ws_queue_overflow'));
          }
        }
      });
    },
    onNotification(handler) {
      notificationHandlers.add(handler);
      return () => notificationHandlers.delete(handler);
    },
    onConnectionChange(handler) {
      connectionHandlers.add(handler);
      if (closed) handler('disconnected');
      else if (socket !== undefined && socket.readyState === WS_OPEN) handler('connected');
      else handler(attempt === 0 ? 'connecting' : 'reconnecting');
      return () => connectionHandlers.delete(handler);
    },
    close(): void {
      closed = true;
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      if (socket !== undefined) {
        socket.close(1000, 'client closed');
        socket = undefined;
      }
      for (const [id, entry] of pending.entries()) {
        pending.delete(id);
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        entry.reject(new Error('ws_closed'));
      }
      queue.length = 0;
      emitFault('ws_closed');
      emitConnection('disconnected');
    },
  };
}
