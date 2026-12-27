/**
 * Minimal RFC 6455 WebSocket bridge for `ligule web` (128 KiB inbound frame cap).
 *
 * @experimental Introduced in v0.1.8; contract may evolve before v0.2.0.
 */
import { createHash } from 'node:crypto';
import type { Duplex } from 'node:stream';
import type { IncomingMessage } from 'node:http';

export const WEB_WS_MAX_FRAME_BYTES = 128 * 1024;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const WS_OPCODE_CONT = 0x0;
const WS_OPCODE_TEXT = 0x1;
const WS_OPCODE_BINARY = 0x2;
const WS_OPCODE_CLOSE = 0x8;
const WS_OPCODE_PING = 0x9;
const WS_OPCODE_PONG = 0xA;
const MAX_CONTINUATION_FRAMES = 256;

export type WebClientKind = 'web';

export interface WebSocketConnection {
  readonly clientKind: WebClientKind;
  readonly closed: boolean;
  sendJson(payload: unknown): void;
  sendText(text: string): void;
  close(code?: number, reason?: string): void;
}

export interface WebSocketBridgeHandlers {
  onOpen?(conn: WebSocketConnection): void;
  onMessage(conn: WebSocketConnection, message: unknown): Promise<void> | void;
  onClose?(conn: WebSocketConnection): void;
  onError?(conn: WebSocketConnection, error: unknown): void;
}

export function computeWebSocketAccept(key: string): string {
  return createHash('sha1').update(`${key.trim()}${WS_GUID}`).digest('base64');
}

export function encodeWebSocketFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.byteLength;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

export function upgradeToWebSocket(
  req: IncomingMessage,
  socket: Duplex,
  handlers: WebSocketBridgeHandlers,
): WebSocketConnection | undefined {
  const key = req.headers['sec-websocket-key'];
  const upgrade = req.headers.upgrade;
  if (
    typeof key !== 'string'
    || key.trim() === ''
    || typeof upgrade !== 'string'
    || upgrade.toLowerCase() !== 'websocket'
  ) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return undefined;
  }

  const accept = computeWebSocketAccept(key);
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n'
    + 'Upgrade: websocket\r\n'
    + 'Connection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${accept}\r\n`
    + '\r\n',
  );

  let isClosed = false;
  let buffer: Buffer = Buffer.alloc(0);
  let fragmentedOpcode: number | null = null;
  let fragmentedChunks: Buffer[] = [];
  let fragmentedBytes = 0;
  let fragmentedCount = 0;

  const closeSocket = (code = 1000, reason = ''): void => {
    if (isClosed) return;
    isClosed = true;
    try {
      const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 123);
      const body = Buffer.allocUnsafe(2 + reasonBuf.byteLength);
      body.writeUInt16BE(code, 0);
      reasonBuf.copy(body, 2);
      if (!socket.destroyed) {
        socket.end(encodeWebSocketFrame(WS_OPCODE_CLOSE, body));
        const destroyTimer = setTimeout(() => {
          if (!socket.destroyed) socket.destroy();
        }, 100);
        destroyTimer.unref?.();
      }
    } catch {
      if (!socket.destroyed) socket.destroy();
    } finally {
      handlers.onClose?.(conn);
    }
  };

  const failClosed = (code: number, reason: string): void => {
    closeSocket(code, reason);
  };

  const conn: WebSocketConnection = Object.freeze({
    clientKind: 'web' as const,
    get closed() {
      return isClosed;
    },
    sendText(text: string): void {
      if (isClosed || socket.destroyed) return;
      socket.write(encodeWebSocketFrame(0x1, Buffer.from(text, 'utf8')));
    },
    sendJson(payload: unknown): void {
      conn.sendText(JSON.stringify(payload));
    },
    close(code = 1000, reason = ''): void {
      closeSocket(code, reason);
    },
  });

  const dispatchText = (payload: Buffer): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload.toString('utf8'));
    } catch (error) {
      handlers.onError?.(conn, error);
      failClosed(1007, 'invalid json');
      return;
    }
    try {
      const result = handlers.onMessage(conn, parsed);
      if (result instanceof Promise) {
        void result.catch((error) => {
          if (handlers.onError !== undefined) handlers.onError(conn, error);
          else failClosed(1011, error instanceof Error ? error.message : 'handler error');
        });
      }
    } catch (error) {
      if (handlers.onError !== undefined) handlers.onError(conn, error);
      else failClosed(1011, error instanceof Error ? error.message : 'handler error');
    }
  };

  const consumeBuffer = (): void => {
    while (!isClosed && buffer.byteLength >= 2) {
      const first = buffer[0]!;
      const second = buffer[1]!;
      const fin = (first & 0x80) !== 0;
      const rsv = first & 0x70;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        failClosed(1002, 'unsupported rsv bits');
        return;
      }
      // RFC 6455: all client-to-server frames must be masked.
      if (!masked) {
        failClosed(1002, 'unmasked client frame');
        return;
      }
      if (length === 126) {
        if (buffer.byteLength < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.byteLength < 10) return;
        const bigLen = buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(WEB_WS_MAX_FRAME_BYTES)) {
          failClosed(1009, 'frame exceeds 128 KiB');
          return;
        }
        length = Number(bigLen);
        offset = 10;
      }

      if (length > WEB_WS_MAX_FRAME_BYTES) {
        failClosed(1009, 'frame exceeds 128 KiB');
        return;
      }
      if (opcode >= 0x8 && (!fin || length > 125)) {
        failClosed(1002, 'invalid control frame');
        return;
      }

      const frameSize = offset + 4 + length;
      if (buffer.byteLength < frameSize) return;

      const maskKey = buffer.subarray(offset, offset + 4);
      const maskedPayload = buffer.subarray(offset + 4, frameSize);
      const payload = Buffer.allocUnsafe(length);
      for (let i = 0; i < length; i += 1) {
        payload[i] = maskedPayload[i]! ^ maskKey[i & 3]!;
      }
      buffer = buffer.subarray(frameSize);

      if (opcode === WS_OPCODE_CLOSE) {
        closeSocket(1000, 'closed by client');
        return;
      }
      if (opcode === WS_OPCODE_PING) {
        if (!socket.destroyed) socket.write(encodeWebSocketFrame(WS_OPCODE_PONG, payload));
        continue;
      }
      if (opcode === WS_OPCODE_PONG) {
        continue;
      }

      if (opcode === WS_OPCODE_CONT) {
        if (fragmentedOpcode === null) {
          failClosed(1002, 'unexpected continuation frame');
          return;
        }
        fragmentedCount += 1;
        if (fragmentedCount > MAX_CONTINUATION_FRAMES) {
          failClosed(1009, 'too many continuation frames');
          return;
        }
        fragmentedBytes += payload.byteLength;
        if (fragmentedBytes > WEB_WS_MAX_FRAME_BYTES) {
          failClosed(1009, 'fragmented message exceeds 128 KiB');
          return;
        }
        if (payload.byteLength > 0) {
          fragmentedChunks.push(payload);
        }
        if (fin) {
          const assembled = Buffer.concat(fragmentedChunks);
          const originalOpcode = fragmentedOpcode;
          fragmentedOpcode = null;
          fragmentedChunks = [];
          fragmentedBytes = 0;
          fragmentedCount = 0;
          if (originalOpcode === WS_OPCODE_TEXT) dispatchText(assembled);
        }
        continue;
      }

      if (opcode === WS_OPCODE_BINARY) {
        failClosed(1003, 'binary frames are not supported');
        return;
      }

      if (opcode === WS_OPCODE_TEXT) {
        if (fragmentedOpcode !== null) {
          failClosed(1002, 'interleaved data frame');
          return;
        }
        if (fin) {
          dispatchText(payload);
        } else {
          fragmentedOpcode = opcode;
          fragmentedChunks = payload.byteLength > 0 ? [payload] : [];
          fragmentedBytes = payload.byteLength;
          fragmentedCount = 0;
        }
        continue;
      }

      failClosed(1003, 'unsupported opcode');
      return;
    }
  };

  socket.on('data', (chunk: Buffer) => {
    buffer = buffer.byteLength === 0 ? chunk : Buffer.concat([buffer, chunk]);
    consumeBuffer();
  });
  socket.on('close', () => {
    if (!isClosed) {
      isClosed = true;
      handlers.onClose?.(conn);
    }
  });
  socket.on('error', (error) => {
    handlers.onError?.(conn, error);
    if (!isClosed) {
      isClosed = true;
      handlers.onClose?.(conn);
    }
  });

  handlers.onOpen?.(conn);
  return conn;
}
