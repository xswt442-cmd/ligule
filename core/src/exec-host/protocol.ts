/**
 * `ExecHost` v1.0 JSON-RPC framing, handshake negotiation, and non-replaying client.
 *
 * @experimental Introduced in v0.1.8; contract may evolve before v0.2.0.
 */
import { KernelError } from '../errors.js';
import {
  EXEC_HOST_MAX_FRAME_BYTES,
  EXEC_HOST_PROTOCOL_VERSION,
  type ExecHostAuthRequest,
  type ExecHostAuthResponse,
  type ExecHostCapability,
  type ExecHostProtocolVersion,
} from './types.js';

export interface ExecHostRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id: number;
  readonly method: string;
  readonly params?: unknown;
}

export interface ExecHostRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: number;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

export interface ExecHostRpcTransport {
  readonly isOpen: boolean;
  send(frame: Buffer): Promise<void>;
  onMessage(handler: (frame: Buffer) => void): () => void;
  onClose(handler: (reason?: unknown) => void): () => void;
  close(): Promise<void> | void;
}

export function encodeExecHostFrame(payload: ExecHostRpcRequest | ExecHostRpcResponse): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  if (body.byteLength > EXEC_HOST_MAX_FRAME_BYTES) {
    throw new KernelError('exec_host_frame_too_large', {
      detail: `frame size ${body.byteLength} exceeds limit ${EXEC_HOST_MAX_FRAME_BYTES}`,
    });
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(body.byteLength, 0);
  return Buffer.concat([header, body]);
}

export class ExecHostFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Array<ExecHostRpcRequest | ExecHostRpcResponse> {
    this.buffer = this.buffer.byteLength === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const messages: Array<ExecHostRpcRequest | ExecHostRpcResponse> = [];
    while (this.buffer.byteLength >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length > EXEC_HOST_MAX_FRAME_BYTES) {
        this.buffer = Buffer.alloc(0);
        throw new KernelError('exec_host_frame_too_large', {
          detail: `incoming frame size ${length} exceeds limit ${EXEC_HOST_MAX_FRAME_BYTES}`,
        });
      }
      if (this.buffer.byteLength < 4 + length) break;
      const body = this.buffer.subarray(4, 4 + length).toString('utf8');
      this.buffer = this.buffer.subarray(4 + length);
      const parsed: unknown = JSON.parse(body);
      if (typeof parsed !== 'object' || parsed === null) {
        throw new KernelError('exec_host_frame_invalid', { detail: 'decoded RPC frame must be an object' });
      }
      messages.push(parsed as ExecHostRpcRequest | ExecHostRpcResponse);
    }
    return messages;
  }
}

export function verifyExecHostHandshake(
  request: ExecHostAuthRequest,
  response: ExecHostAuthResponse,
  expectedMajor: number = EXEC_HOST_PROTOCOL_VERSION.major,
): ExecHostAuthResponse {
  const remoteProtocol: ExecHostProtocolVersion | undefined = response.protocol;
  if (
    !remoteProtocol
    || typeof remoteProtocol.major !== 'number'
    || typeof remoteProtocol.minor !== 'number'
    || remoteProtocol.major !== expectedMajor
    || request.protocol.major !== expectedMajor
  ) {
    throw new KernelError('exec_host_protocol_unsupported', {
      detail: `expected protocol major ${expectedMajor}, received ${String(remoteProtocol?.major)}`,
    });
  }
  const supported = new Set<ExecHostCapability>(response.capabilities);
  const missing = request.requiredCapabilities.filter((capability) => !supported.has(capability));
  if (missing.length > 0) {
    throw new KernelError('exec_host_protocol_unsupported', {
      detail: `missing required capabilities: ${missing.join(', ')}`,
    });
  }
  return response;
}

interface PendingRpcCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
  dispatched: boolean;
}

export interface ExecHostRpcClientOptions {
  readonly transport: ExecHostRpcTransport;
  readonly reconnect?: () => Promise<ExecHostRpcTransport>;
  readonly defaultTimeoutMs?: number;
}

export class ExecHostRpcClient {
  private transport: ExecHostRpcTransport;
  private readonly reconnect?: () => Promise<ExecHostRpcTransport>;
  private readonly defaultTimeoutMs?: number;
  private readonly pending = new Map<number, PendingRpcCall>();
  private nextId = 1;
  private unsubscribeMessage: () => void = () => {};
  private unsubscribeClose: () => void = () => {};
  private reconnecting: Promise<void> | undefined;

  constructor(options: ExecHostRpcClientOptions) {
    this.transport = options.transport;
    this.reconnect = options.reconnect;
    this.defaultTimeoutMs = options.defaultTimeoutMs;
    this.attach(options.transport);
  }

  private attach(transport: ExecHostRpcTransport): void {
    this.unsubscribeMessage();
    this.unsubscribeClose();
    this.decoder = new ExecHostFrameDecoder();
    this.transport = transport;
    this.unsubscribeMessage = transport.onMessage((frame) => {
      try {
        this.handleFrame(frame);
      } catch (error) {
        this.failPendingDispatched('exec_host_frame_invalid', error);
      }
    });
    this.unsubscribeClose = transport.onClose((reason) => {
      this.failPendingDispatched('exec_host_outcome_unknown', reason);
    });
  }

  private decoder = new ExecHostFrameDecoder();

  private handleFrame(chunk: Buffer): void {
    const messages = this.decoder.push(chunk);
    for (const parsed of messages) {
      if (typeof parsed !== 'object' || parsed === null || !('id' in parsed)) continue;
      const rawId = (parsed as { id: unknown }).id;
      if (typeof rawId !== 'number') continue;
      const entry = this.pending.get(rawId);
      if (entry === undefined) continue;
      const response = parsed as Partial<ExecHostRpcResponse>;
      if (Object.hasOwn(response, 'error') && response.error !== undefined) {
        this.pending.delete(rawId);
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        const errMsg = typeof response.error === 'object' && response.error !== null && typeof (response.error as { message?: unknown }).message === 'string'
          ? (response.error as { message: string }).message
          : 'invalid ExecHost RPC error payload';
        entry.reject(new KernelError('exec_host_rpc_error', { detail: errMsg }));
        continue;
      }
      this.pending.delete(rawId);
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      entry.resolve(response.result);
    }
  }

  private failPendingDispatched(code: string, reason?: unknown): void {
    for (const [id, entry] of this.pending.entries()) {
      if (!entry.dispatched) continue;
      this.pending.delete(id);
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      entry.reject(new KernelError(code, {
        detail: 'connection closed after request was dispatched; refusing automatic replay',
        cause: reason,
      }));
    }
  }

  async call<T = unknown>(method: string, params?: unknown, timeoutMs: number | undefined = this.defaultTimeoutMs): Promise<T> {
    if (!this.transport.isOpen) {
      if (this.reconnect === undefined) {
        throw new KernelError('exec_host_disconnected', { detail: `transport closed before dispatching ${method}` });
      }
      this.reconnecting ??= this.reconnect()
        .then((next) => { this.attach(next); })
        .finally(() => { this.reconnecting = undefined; });
      await this.reconnecting;
    }

    const id = this.nextId++;
    const payload = encodeExecHostFrame({ jsonrpc: '2.0', id, method, params });

    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs !== undefined && timeoutMs > 0
        ? setTimeout(() => {
            const current = this.pending.get(id);
            if (current === undefined) return;
            this.pending.delete(id);
            current.reject(new KernelError('exec_host_outcome_unknown', {
              detail: `request ${method} timed out after ${timeoutMs}ms; refusing automatic replay`,
            }));
          }, timeoutMs)
        : undefined;

      const entry: PendingRpcCall = {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        dispatched: false,
      };
      this.pending.set(id, entry);

      // Mark dispatched before sending so any transport drop after write initiation
      // fails closed with `exec_host_outcome_unknown` and is never replayed.
      entry.dispatched = true;
      void this.transport.send(payload).catch((error) => {
        const current = this.pending.get(id);
        if (current === undefined) return;
        this.pending.delete(id);
        if (current.timer !== undefined) clearTimeout(current.timer);
        current.reject(new KernelError('exec_host_outcome_unknown', {
          detail: `request ${method} failed while sending; refusing automatic replay`,
          cause: error,
        }));
      });
    });
  }

  async handshake(request: ExecHostAuthRequest): Promise<ExecHostAuthResponse> {
    const response = await this.call<ExecHostAuthResponse>('auth', request);
    try {
      return verifyExecHostHandshake(request, response);
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    this.unsubscribeMessage();
    this.unsubscribeClose();
    this.failPendingDispatched('exec_host_outcome_unknown', 'client closed');
    await this.transport.close();
  }
}
