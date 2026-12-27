import type { Frame } from '../protocol';
import type { ClientTransport, ConnectionState } from './types';

function sendErrorReason(error: unknown): string {
  if (error !== null && typeof error === 'object') {
    const coded = (error as { code?: unknown }).code;
    if (typeof coded === 'string' && coded !== '') return coded;
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message !== '') {
      const matched = message.match(/\b(desktop_[a-z0-9_]+|host_closed)\b/u);
      return matched?.[1] ?? message;
    }
  }
  return 'host_closed';
}

export function createIpcTransport(): ClientTransport {
  const api = window.liguleDesktop;
  if (api === undefined) throw new Error('desktop_bridge_unavailable');

  const faults = new Set<(reason: string) => void>();
  const notificationHandlers = new Set<(message: Frame) => void>();
  const connectionHandlers = new Set<(state: ConnectionState) => void>();
  const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: unknown) => void; timer?: ReturnType<typeof setTimeout> }>();
  let nextId = 1;

  const stopIncoming = api.onHostFrame((raw) => {
    if (pending.size === 0 && notificationHandlers.size === 0) return;
    let frame: Frame;
    try {
      frame = JSON.parse(raw) as Frame;
    } catch {
      return;
    }
    if (typeof frame.id === 'string' && pending.has(frame.id)) {
      const entry = pending.get(frame.id)!;
      pending.delete(frame.id);
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      if (frame.error !== undefined) entry.reject(new Error(frame.error.message ?? frame.error.code ?? 'host_error'));
      else entry.resolve(frame.result);
      return;
    }
    if (typeof frame.notify === 'string') {
      for (const handler of notificationHandlers) handler(frame);
    }
  });

  let closed = false;

  const emitFault = (reason: string): void => {
    for (const handle of faults) handle(reason);
    for (const [id, entry] of pending.entries()) {
      pending.delete(id);
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
  };

  const stopHostFault = api.onHostFault(emitFault);

  return {
    kind: 'ipc',
    capabilities: Object.freeze({
      nativeFileDialog: true,
      nativeNotifications: true,
      webNotifications: false,
      quitConfirmation: true,
    }),
    notifications: {
      permission: api.notificationPermission,
      requestPermission: api.requestNotificationPermission,
      show: api.showNotification,
      onOpen: async (handle) => api.onNotificationOpen(handle),
      updateTray: api.updateTray,
    },
    send: (frame) => {
      void api.sendHostFrame(frame).catch((error: unknown) => {
        emitFault(sendErrorReason(error));
      });
    },
    onFrame: api.onHostFrame,
    onLog: api.onHostLog,
    onFault: (handle) => {
      faults.add(handle);
      return () => {
        faults.delete(handle);
      };
    },
    restart: api.restartHost,
    defaultWorkspace: api.defaultWorkspace,
    onQuit: api.onQuitRequested,
    quit: api.requestQuit,
    request(method, params, timeoutMs = 30_000): Promise<unknown> {
      if (closed) return Promise.reject(new Error('ipc_closed'));
      const id = `ipc-${nextId++}`;
      return new Promise((resolve, reject) => {
        const timer = timeoutMs > 0
          ? setTimeout(() => {
              const entry = pending.get(id);
              if (entry === undefined) return;
              pending.delete(id);
              entry.reject(new Error(`request ${method} timed out`));
            }, timeoutMs)
          : undefined;
        pending.set(id, { resolve, reject, timer });
        void api.sendHostFrame(JSON.stringify({ id, method, params })).catch((error: unknown) => {
          const entry = pending.get(id);
          if (entry === undefined) return;
          pending.delete(id);
          if (entry.timer !== undefined) clearTimeout(entry.timer);
          entry.reject(error);
        });
      });
    },
    onNotification(handler) {
      notificationHandlers.add(handler);
      return () => notificationHandlers.delete(handler);
    },
    onConnectionChange(handler) {
      connectionHandlers.add(handler);
      handler('connected');
      return () => connectionHandlers.delete(handler);
    },
    close() {
      if (closed) return;
      closed = true;
      stopIncoming();
      stopHostFault();
      for (const [id, entry] of pending.entries()) {
        pending.delete(id);
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        entry.reject(new Error('ipc_closed'));
      }
      for (const handler of connectionHandlers) handler('disconnected');
    },
  };
}
