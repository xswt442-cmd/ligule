import type { Frame } from '../protocol';
import type { ClientTransport, ConnectionState } from './types';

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
  readonly getReplayCursor?: () => { readonly sessionId: string; readonly cursor: number } | undefined;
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
          ws.send(JSON.stringify({
            id: `ws-attach-${nextId++}`,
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
