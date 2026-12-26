/**
 * Authenticated local client for connecting to a running Ligule Daemon.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import { createConnection, type Socket } from 'node:net';
import { KernelError } from '../errors.js';
import {
  DAEMON_PROTOCOL_VERSION,
  MAX_DAEMON_FRAME_BYTES,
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
  descriptor: Pick<DaemonDescriptor, 'endpoint' | 'instanceId' | 'protocolVersion'> & {
    readonly token?: string;
    readonly controlToken?: string;
  },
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

  const pending = new Map<number, {
    resolve(value: unknown): void;
    reject(reason: unknown): void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  const listeners = new Set<(notification: DaemonNotification) => void>();
  const errorListeners = new Set<(error: KernelError) => void>();
  let nextId = 1;
  let closed = false;
  let buffer = Buffer.alloc(0);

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

  const extractLines = (onLine: (line: string) => void): void => {
    while (!closed) {
      const newline = buffer.indexOf(0x0a);
      if (newline < 0) {
        if (buffer.length > MAX_DAEMON_FRAME_BYTES) {
          const err = new KernelError('daemon_frame_too_large', { detail: `frame exceeds ${MAX_DAEMON_FRAME_BYTES} bytes` });
          emitError(err);
          failPending(err);
          closed = true;
          socket.destroy();
        }
        return;
      }
      if (newline > MAX_DAEMON_FRAME_BYTES) {
        const err = new KernelError('daemon_frame_too_large', { detail: `frame exceeds ${MAX_DAEMON_FRAME_BYTES} bytes` });
        emitError(err);
        failPending(err);
        closed = true;
        socket.destroy();
        return;
      }
      const line = buffer.subarray(0, newline).toString('utf8');
      buffer = buffer.subarray(newline + 1);
      onLine(line);
    }
  };

  const handleFrameLine = (line: string): void => {
    const trimmed = line.trim();
    if (trimmed === '') return;
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(trimmed) as Record<string, unknown>;
    } catch (cause) {
      const err = new KernelError('daemon_frame_invalid', { cause, detail: 'invalid JSON frame from daemon' });
      emitError(err);
      failPending(err);
      closed = true;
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
  };

  const handshakeAck = await new Promise<DaemonHandshakeResponse>((resolve, reject) => {
    const timeoutMs = options?.timeoutMs ?? 5_000;
    let settled = false;
    const cleanupHandshakeListeners = (): void => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupHandshakeListeners();
      socket.destroy();
      reject(new KernelError('daemon_handshake_timeout'));
    }, timeoutMs);
    const onError = (cause: Error): void => {
      if (settled) return;
      settled = true;
      cleanupHandshakeListeners();
      reject(new KernelError('daemon_connection_error', { cause, detail: cause.message }));
    };
    const onClose = (): void => {
      if (settled) return;
      settled = true;
      cleanupHandshakeListeners();
      reject(new KernelError('daemon_connection_closed'));
    };
    const onData = (chunk: Buffer): void => {
      if (settled) return;
      buffer = Buffer.concat([buffer, chunk]);
      const newline = buffer.indexOf(0x0a);
      if (newline < 0) {
        if (buffer.length > MAX_DAEMON_FRAME_BYTES) {
          settled = true;
          cleanupHandshakeListeners();
          socket.destroy();
          reject(new KernelError('daemon_frame_too_large'));
        }
        return;
      }
      if (newline > MAX_DAEMON_FRAME_BYTES) {
        settled = true;
        cleanupHandshakeListeners();
        socket.destroy();
        reject(new KernelError('daemon_frame_too_large'));
        return;
      }
      const line = buffer.subarray(0, newline).toString('utf8');
      buffer = buffer.subarray(newline + 1);
      settled = true;
      cleanupHandshakeListeners();
      try {
        resolve(JSON.parse(line) as DaemonHandshakeResponse);
      } catch (cause) {
        reject(new KernelError('daemon_handshake_invalid', { cause }));
      }
    };
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
    const resolvedToken = options?.token
      ?? ((clientKind === 'control' || clientKind === 'cli') && descriptor.controlToken !== undefined
        ? descriptor.controlToken
        : descriptor.token ?? descriptor.controlToken);
    socket.write(`${JSON.stringify({
      kind: 'handshake',
      protocolVersion: options?.protocolVersion ?? descriptor.protocolVersion ?? DAEMON_PROTOCOL_VERSION,
      instanceId: descriptor.instanceId,
      token: resolvedToken,
      client: clientKind,
    })}\n`, (err) => {
      if (err && !settled) {
        settled = true;
        cleanupHandshakeListeners();
        socket.destroy();
        reject(new KernelError('daemon_connection_error', { cause: err, detail: err.message }));
      }
    });
  });

  if (!handshakeAck.ok) {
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

  socket.on('data', (chunk: Buffer) => {
    if (closed) return;
    buffer = Buffer.concat([buffer, chunk]);
    extractLines(handleFrameLine);
  });

  socket.on('close', () => {
    closed = true;
    buffer = Buffer.alloc(0);
    failPending(new KernelError('daemon_connection_closed'));
  });

  // Drain any frames that arrived in the same chunk immediately after handshake ack.
  if (buffer.length > 0) extractLines(handleFrameLine);

  return {
    request<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<T> {
      if (closed || socket.destroyed) {
        return Promise.reject(new KernelError('daemon_connection_closed'));
      }
      const id = nextId;
      nextId += 1;
      return new Promise<T>((resolve, reject) => {
        const timer = timeoutMs > 0 && Number.isFinite(timeoutMs)
          ? setTimeout(() => {
              pending.delete(id);
              reject(new KernelError('daemon_request_timeout', { detail: method }));
            }, timeoutMs)
          : undefined;
        pending.set(id, {
          resolve: (value) => resolve(value as T),
          reject,
          timer: timer as ReturnType<typeof setTimeout>,
        });
        socket.write(`${JSON.stringify({ id, method, params })}\n`, (err) => {
          if (err) {
            const entry = pending.get(id);
            if (entry) {
              pending.delete(id);
              if (entry.timer !== undefined) clearTimeout(entry.timer);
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
      buffer = Buffer.alloc(0);
      socket.end();
      socket.destroy();
    },
  };
}
