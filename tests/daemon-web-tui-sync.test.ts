import { strict as assert } from 'node:assert';
import { request as httpRequest } from 'node:http';
import { randomBytes } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { startWebServer } from '../core/dist/web/index.js';
import {
  Box,
  createElement as h,
  render,
  Text,
  useInput,
  useState,
} from '../tui/dist/tui/renderer/index.js';

function encodeMaskedClientText(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const mask = randomBytes(4);
  const header = payload.byteLength < 126
    ? Buffer.from([0x81, 0x80 | payload.byteLength])
    : (() => {
        const buf = Buffer.allocUnsafe(4);
        buf[0] = 0x81;
        buf[1] = 0x80 | 126;
        buf.writeUInt16BE(payload.byteLength, 2);
        return buf;
      })();
  const masked = Buffer.allocUnsafe(payload.byteLength);
  for (let i = 0; i < payload.byteLength; i += 1) {
    masked[i] = payload[i]! ^ mask[i & 3]!;
  }
  return Buffer.concat([header, mask, masked]);
}

function decodeServerText(buf: Buffer): string {
  let len = buf[1]! & 0x7f;
  let offset = 2;
  if (len === 126) {
    len = buf.readUInt16BE(2);
    offset = 4;
  }
  return buf.subarray(offset, offset + len).toString('utf8');
}

function authCookie(port: number, token: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: `/auth?token=${encodeURIComponent(token)}`,
    }, (res) => {
      const raw = String(res.headers['set-cookie']?.[0] ?? '');
      res.resume();
      resolve(raw.split(';')[0]!);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('Cross-end Web + differential TUI synchronization', () => {
  it('syncs approval closure across TUI and Web and replays missed events by cursor', async () => {
    const events: Array<{ seq: number; kind: string; payload: unknown }> = [];
    let pendingApproval: { id: string; resolvedBy?: string } | undefined = { id: 'appr-1' };
    const listeners = new Set<(event: { seq: number; kind: string; payload: unknown }) => void>();

    const emit = (kind: string, payload: unknown) => {
      const event = { seq: events.length + 1, kind, payload };
      events.push(event);
      for (const listener of listeners) listener(event);
    };

    const resolveApproval = (id: string, by: 'tui' | 'web'): boolean => {
      if (pendingApproval === undefined || pendingApproval.id !== id || pendingApproval.resolvedBy !== undefined) {
        return false;
      }
      pendingApproval.resolvedBy = by;
      emit('approval.resolved', { id, by });
      return true;
    };

    const server = await startWebServer({
      port: 0,
      onOpen(conn) {
        const listener = (event: { seq: number; kind: string; payload: unknown }) => {
          conn.sendJson({ type: 'session.event', ...event });
        };
        listeners.add(listener);
        conn.sendJson({ type: 'attached', clientKind: conn.clientKind });
      },
      onMessage(conn, raw) {
        const msg = raw as { type?: string; cursor?: number; id?: string };
        if (msg.type === 'session.replay') {
          const from = msg.cursor ?? 0;
          const missed = events.filter((e) => e.seq > from);
          conn.sendJson({ type: 'session.replayed', events: missed });
        } else if (msg.type === 'approval.respond' && typeof msg.id === 'string') {
          const ok = resolveApproval(msg.id, 'web');
          conn.sendJson({ type: 'approval.result', id: msg.id, accepted: ok });
        }
      },
    });

    try {
      const cookie = await authCookie(server.port, server.launchToken);
      const webEvents: Array<Record<string, unknown>> = [];

      const ws = await new Promise<{ send(obj: unknown): void; close(): void }>((resolve, reject) => {
        const req = httpRequest({
          host: '127.0.0.1',
          port: server.port,
          path: '/ws',
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
            Origin: `http://127.0.0.1:${server.port}`,
            Cookie: cookie,
          },
        });
        req.on('upgrade', (_res, socket) => {
          socket.on('data', (chunk: Buffer) => {
            const parsed = JSON.parse(decodeServerText(chunk)) as Record<string, unknown>;
            webEvents.push(parsed);
          });
          resolve({
            send: (obj: unknown) => { socket.write(encodeMaskedClientText(JSON.stringify(obj))); },
            close: () => { socket.destroy(); },
          });
        });
        req.on('error', reject);
        req.end();
      });

      // Attach differential TUI approval view
      const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin });
      const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
      function TuiApproval() {
        const [done, setDone] = useState(false);
        useInput((input) => {
          if (input === 'y') {
            resolveApproval('appr-1', 'tui');
            setDone(true);
          }
        });
        return h(Box, null, h(Text, null, done ? 'approved' : 'pending'));
      }
      const tui = render(h(TuiApproval), {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        exitOnCtrlC: false,
      });

      // TUI approves; Web receives resolution immediately
      stdin.write('y');
      await tui.waitUntilRenderFlush();
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(pendingApproval?.resolvedBy, 'tui');
      assert.equal(webEvents.some((e) => e.kind === 'approval.resolved'), true);

      // Web tries duplicate resolution -> rejected
      ws.send({ type: 'approval.respond', id: 'appr-1' });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(webEvents.some((e) => e.type === 'approval.result' && e.accepted === false), true);

      // Simulate disconnect + background completion + replay by cursor
      const lastSeq = events.at(-1)?.seq ?? 0;
      ws.close();
      emit('run.completed', { status: 'exited' });

      const replayed = await new Promise<Array<{ seq: number; kind: string }>>((resolve, reject) => {
        const req = httpRequest({
          host: '127.0.0.1',
          port: server.port,
          path: '/ws',
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
            Origin: `http://127.0.0.1:${server.port}`,
            Cookie: cookie,
          },
        });
        req.on('upgrade', (_res, socket) => {
          socket.on('data', (chunk: Buffer) => {
            const parsed = JSON.parse(decodeServerText(chunk)) as { type?: string; events?: Array<{ seq: number; kind: string }> };
            if (parsed.type === 'session.replayed') {
              socket.destroy();
              resolve(parsed.events ?? []);
            }
          });
          socket.write(encodeMaskedClientText(JSON.stringify({ type: 'session.replay', cursor: lastSeq })));
        });
        req.on('error', reject);
        req.end();
      });

      assert.equal(replayed.length, 1);
      assert.equal(replayed[0]!.kind, 'run.completed');
      tui.unmount();
    } finally {
      await server.close();
    }
  });
});
