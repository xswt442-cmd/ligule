/**
 * Authenticated local client for connecting to a running Ligule Daemon.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import { createConnection, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { KernelError } from '../errors.js';
import {
  DAEMON_PROTOCOL_VERSION,
  type DaemonClientKind,
  type DaemonDescriptor,
  type DaemonHandshakeResponse,
} from './transport.js';

export interface DaemonNotification {
  readonly notify: string;
  readonly sessionId: string;
  readonly cursor: number;
  readonly payload: Record<string, unknown>;
}

export interface DaemonClient {
  request<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  onNotification(listener: (notification: DaemonNotification) => void): () => void;
  onError(listener: (error: KernelError) => void): () => void;
  close(): void;
}

/**
 * Connect and authenticate against a running Daemon using its descriptor.
 *
 * @experimental
 */
export async function connectDaemonClient(
  descriptor: Pick<DaemonDescriptor, 'endpoint' | 'instanceId' | 'token' | 'protocolVersion'>,
  clientKind: DaemonClientKind = 'cli',
  options?: { readonly protocolVersion?: number; readonly token?: string; readonly timeoutMs?: number },
): Promise<DaemonClient> {
  const socket: Socket = await new Promise<Socket>((resolve, reject) => {
    const s = createConnection(descriptor.endpoint);
    s.once('connect', () => {
      s.off('error', reject);
      resolve(s);
    });
    s.once('error', reject);
  });

  const rl = createInterface({ input: socket });
  const pending = new Map<number, {
    resolve(value: unknown): void;
    reject(reason: unknown): void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  const listeners = new Set<(notification: DaemonNotification) => void>();
  const errorListeners = new Set<(error: KernelError) => void>();
  let nextId = 1;
  let closed = false;

  const failPending = (error: KernelError): void => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };

  const emitError = (error: KernelError): void => {
    for (const listener of errorListeners) listener(error);
  };

  const handshakeAck = await new Promise<DaemonHandshakeResponse>((resolve, reject) => {
    const timeoutMs = options?.timeoutMs ?? 5_000;
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new KernelError('daemon_handshake_timeout'));
    }, timeoutMs);
    const onFirstLine = (line: string): void => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(line) as DaemonHandshakeResponse);
      } catch (cause) {
        reject(new KernelError('daemon_handshake_invalid', { cause }));
      }
    };
    const onError = (cause: Error): void => {
      clearTimeout(timer);
      reject(new KernelError('daemon_connection_error', { cause, detail: cause.message }));
    };
    rl.once('line', onFirstLine);
    socket.once('error', onError);
    socket.once('close', () => {
      clearTimeout(timer);
      socket.off('error', onError);
      reject(new KernelError('daemon_connection_closed'));
    });
    socket.write(`${JSON.stringify({
      kind: 'handshake',
      protocolVersion: options?.protocolVersion ?? descriptor.protocolVersion ?? DAEMON_PROTOCOL_VERSION,
      instanceId: descriptor.instanceId,
      token: options?.token ?? descriptor.token,
      client: clientKind,
    })}\n`, (err) => {
      if (err) {
        clearTimeout(timer);
        reject(new KernelError('daemon_connection_error', { cause: err, detail: err.message }));
        socket.destroy();
      }
    });
  });

  if (!handshakeAck.ok) {
    rl.close();
    socket.destroy();
    throw new KernelError(handshakeAck.error?.code ?? 'daemon_auth_failed', {
      detail: handshakeAck.error?.detail,
    });
  }

  socket.on('error', (cause: Error) => {
    const err = new KernelError('daemon_connection_error', { cause, detail: cause.message });
    emitError(err);
    failPending(err);
  });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (trimmed === '') return;
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(trimmed) as Record<string, unknown>;
    } catch (cause) {
      const err = new KernelError('daemon_frame_invalid', { cause, detail: 'invalid JSON frame from daemon' });
      emitError(err);
      failPending(err);
      socket.destroy();
      return;
    }
    if (typeof frame.notify === 'string') {
      const notification: DaemonNotification = {
        notify: frame.notify,
        sessionId: String(frame.sessionId ?? ''),
        cursor: Number(frame.cursor ?? 0),
        payload: (typeof frame.payload === 'object' && frame.payload !== null ? frame.payload : {}) as Record<string, unknown>,
      };
      for (const listener of listeners) listener(notification);
      return;
    }
    if (typeof frame.id === 'number') {
      const entry = pending.get(frame.id);
      if (!entry) return;
      pending.delete(frame.id);
      clearTimeout(entry.timer);
      if (frame.ok === true) {
        entry.resolve(frame.result);
      } else {
        const err = frame.error as { code?: string; detail?: string } | undefined;
        entry.reject(new KernelError(err?.code ?? 'daemon_request_failed', { detail: err?.detail }));
      }
    }
  });

  socket.on('close', () => {
    closed = true;
    rl.close();
    failPending(new KernelError('daemon_connection_closed'));
  });

  return {
    request<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<T> {
      if (closed || socket.destroyed) {
        return Promise.reject(new KernelError('daemon_connection_closed'));
      }
      const id = nextId;
      nextId += 1;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new KernelError('daemon_request_timeout', { detail: method }));
        }, timeoutMs);
        pending.set(id, {
          resolve: (value) => resolve(value as T),
          reject,
          timer,
        });
        socket.write(`${JSON.stringify({ id, method, params })}\n`, (err) => {
          if (err) {
            const entry = pending.get(id);
            if (entry) {
              pending.delete(id);
              clearTimeout(entry.timer);
              entry.reject(new KernelError('daemon_connection_error', { cause: err, detail: err.message }));
            }
            socket.destroy();
          }
        });
      });
    },

    onNotification(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },

    onError(listener) {
      errorListeners.add(listener);
      return () => { errorListeners.delete(listener); };
    },

    close() {
      if (closed) return;
      closed = true;
      rl.close();
      socket.end();
      socket.destroy();
    },
  };
}
