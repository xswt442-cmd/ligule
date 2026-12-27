import { strict as assert } from 'node:assert';
import { request as httpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  shouldAutoOpenBrowser,
  startWebServer,
  WEB_SESSION_COOKIE,
  WEB_WS_MAX_FRAME_BYTES,
} from '../dist/web/index.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function httpGet(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      method: 'GET',
      headers,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

function encodeMaskedClientText(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const mask = randomBytes(4);
  let header: Buffer;
  if (payload.byteLength < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x81;
    header[1] = 0x80 | payload.byteLength;
  } else if (payload.byteLength < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.byteLength, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.byteLength), 2);
  }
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
  } else if (len === 127) {
    len = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  return buf.subarray(offset, offset + len).toString('utf8');
}

describe('Ligule Web gateway', () => {
  it('refuses non-loopback binding by default', async () => {
    await assert.rejects(
      () => startWebServer({ host: '0.0.0.0', port: 0 }),
      (error: { code?: string }) => error.code === 'web_bind_non_loopback_forbidden',
    );
  });

  it('disables browser auto-open when SSH_CONNECTION or --no-open is set', () => {
    assert.equal(shouldAutoOpenBrowser({ SSH_CONNECTION: '1.2.3.4 1234 5.6.7.8 22' }, false), false);
    assert.equal(shouldAutoOpenBrowser({ SSH_TTY: '/dev/pts/0' }, false), false);
    assert.equal(shouldAutoOpenBrowser({}, true), false);
    assert.equal(shouldAutoOpenBrowser({}, false), true);
  });

  it('enforces auth token cookie exchange, Host/Origin validation, and path traversal defense', async () => {
    const staticDir = await mkdtemp(join(tmpdir(), 'ligule-web-static-'));
    tempDirs.push(staticDir);
    await writeFile(join(staticDir, 'index.html'), '<html><body>ligule-spa</body></html>', 'utf8');
    await mkdir(join(staticDir, 'assets'), { recursive: true });
    await writeFile(join(staticDir, 'assets', 'app.js'), 'console.log("ok");', 'utf8');

    const server = await startWebServer({ port: 0, staticDir });
    try {
      const unauth = await httpGet(server.port, '/api/health');
      assert.equal(unauth.status, 401);

      const unauthStatic = await httpGet(server.port, '/');
      assert.equal(unauthStatic.status, 401);

      const badHost = await httpGet(server.port, '/api/health', { Host: 'evil.example:9999' });
      assert.equal(badHost.status, 403);

      const traversal1 = await httpGet(server.port, '/../../etc/passwd');
      assert.equal(traversal1.status, 403);

      const traversal2 = await httpGet(server.port, '/%2e%2e/secret.txt');
      assert.equal(traversal2.status, 403);

      const badToken = await httpGet(server.port, '/auth?token=wrong-token');
      assert.equal(badToken.status, 401);

      const headerToken = await httpGet(server.port, '/api/health', { 'x-ligule-token': server.launchToken });
      assert.equal(headerToken.status, 401);

      const authRes = await httpGet(server.port, `/auth?token=${encodeURIComponent(server.launchToken)}`);
      assert.equal(authRes.status, 303);
      assert.equal(authRes.headers.location, '/');
      const setCookie = String(authRes.headers['set-cookie']?.[0] ?? '');
      assert.ok(setCookie.includes(`${WEB_SESSION_COOKIE}=`));
      assert.ok(setCookie.includes('HttpOnly'));
      assert.ok(setCookie.includes('SameSite=Strict'));

      const reusedToken = await httpGet(server.port, `/auth?token=${encodeURIComponent(server.launchToken)}`);
      assert.equal(reusedToken.status, 401);
      assert.match(reusedToken.body, /web_token_used/);

      const cookiePair = setCookie.split(';')[0]!;
      const badHealthOrigin = await httpGet(server.port, '/api/health', { Cookie: cookiePair, Origin: 'http://evil.example' });
      assert.equal(badHealthOrigin.status, 403);

      const authed = await httpGet(server.port, '/api/health', { Cookie: cookiePair });
      assert.equal(authed.status, 200);
      assert.deepEqual(JSON.parse(authed.body), { ok: true, clientKind: 'web' });
      assert.equal(authed.headers['x-content-type-options'], 'nosniff');
      assert.equal(authed.headers['referrer-policy'], 'no-referrer');

      const spa = await httpGet(server.port, '/sessions/abc', { Cookie: cookiePair });
      assert.equal(spa.status, 200);
      assert.match(spa.body, /ligule-spa/);

      const asset = await httpGet(server.port, '/assets/app.js', { Cookie: cookiePair });
      assert.equal(asset.status, 200);
      assert.ok(String(asset.headers['content-type'] ?? '').includes('text/javascript'));
      assert.match(asset.body, /console\.log\("ok"\)/);

      const missingAsset = await httpGet(server.port, '/assets/missing.js', { Cookie: cookiePair });
      assert.equal(missingAsset.status, 404);

      // Malformed upgrade URL must return 400 without crashing the server.
      const malformedStatus = await new Promise<number>((resolve, reject) => {
        const socket = netConnect({ host: '127.0.0.1', port: server.port }, () => {
          socket.write(
            `GET http://[invalid HTTP/1.1\r\n`
            + `Host: 127.0.0.1:${server.port}\r\n`
            + `Upgrade: websocket\r\n`
            + `Connection: Upgrade\r\n`
            + `Origin: http://127.0.0.1:${server.port}\r\n`
            + `Sec-WebSocket-Version: 13\r\n`
            + `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n`
            + `Cookie: ${cookiePair}\r\n\r\n`,
          );
        });
        let raw = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk) => {
          raw += chunk;
          const match = raw.match(/^HTTP\/1\.1 (\d{3})/);
          if (match) {
            socket.destroy();
            resolve(Number(match[1]));
          }
        });
        socket.on('error', reject);
      });
      assert.equal(malformedStatus, 400);
      const stillAlive = await httpGet(server.port, '/api/health', { Cookie: cookiePair });
      assert.equal(stillAlive.status, 200);
    } finally {
      await server.close();
    }
  });

  it('supports IPv6 loopback binding and closes server on invalid allowedHosts config', async () => {
    const server = await startWebServer({ host: '::1', port: 0 });
    try {
      assert.ok(server.url.startsWith('http://[::1]:'));
    } finally {
      await server.close();
    }

    await assert.rejects(
      () => startWebServer({ host: '127.0.0.1', port: 0, allowedHosts: ['bad host'] }),
      /Invalid URL/i,
    );
  });

  it('rejects bad Origin/unauth WS upgrades and bridges valid WS session messages', async () => {
    const received: Array<{ clientKind: string; message: unknown }> = [];
    const server = await startWebServer({
      port: 0,
      onMessage(conn, message) {
        received.push({ clientKind: conn.clientKind, message });
        const msg = message as { type?: string; seq?: number };
        if (msg.type === 'session.replay') {
          conn.sendJson({ type: 'session.replayed', fromSeq: msg.seq ?? 0, events: ['evt-1'] });
        } else {
          conn.sendJson({ type: 'ack', received: msg.type, clientKind: conn.clientKind });
        }
      },
    });
    try {
      const authRes = await httpGet(server.port, `/auth?token=${encodeURIComponent(server.launchToken)}`);
      const cookiePair = String(authRes.headers['set-cookie']?.[0] ?? '').split(';')[0]!;
      const wsKey = randomBytes(16).toString('base64');

      // Bad Origin rejected
      const badOriginStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest({
          host: '127.0.0.1',
          port: server.port,
          path: '/ws',
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Key': wsKey,
            Origin: 'https://evil.example',
            Cookie: cookiePair,
          },
        });
        req.on('response', (res) => { resolve(res.statusCode ?? 0); req.destroy(); });
        req.on('error', reject);
        req.end();
      });
      assert.equal(badOriginStatus, 403);

      // Valid upgrade and round-trip
      const replies = await new Promise<string[]>((resolve, reject) => {
        const out: string[] = [];
        const req = httpRequest({
          host: '127.0.0.1',
          port: server.port,
          path: '/ws',
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Key': wsKey,
            Origin: `http://127.0.0.1:${server.port}`,
            Cookie: cookiePair,
          },
        });
        req.on('upgrade', (_res, socket) => {
          socket.on('data', (chunk: Buffer) => {
            out.push(decodeServerText(chunk));
            if (out.length === 2) {
              socket.destroy();
              resolve(out);
            }
          });
          socket.write(encodeMaskedClientText(JSON.stringify({ type: 'session.attach', sessionId: 's1' })));
          setTimeout(() => {
            socket.write(encodeMaskedClientText(JSON.stringify({ type: 'session.replay', seq: 3 })));
          }, 20);
        });
        req.on('error', reject);
        req.end();
      });

      assert.equal(received.length, 2);
      assert.equal(received[0]!.clientKind, 'web');
      assert.deepEqual(JSON.parse(replies[0]!), { type: 'ack', received: 'session.attach', clientKind: 'web' });
      assert.deepEqual(JSON.parse(replies[1]!), { type: 'session.replayed', fromSeq: 3, events: ['evt-1'] });

      // Oversized inbound frame (> 128 KiB) fails closed
      const closedOnOversize = await new Promise<boolean>((resolve, reject) => {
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
            Cookie: cookiePair,
          },
        });
        req.on('upgrade', (_res, socket) => {
          socket.on('error', () => resolve(true));
          socket.on('close', () => resolve(true));
          socket.resume();
          const tooBig = JSON.stringify({ type: 'huge', pad: 'a'.repeat(WEB_WS_MAX_FRAME_BYTES + 64) });
          socket.write(encodeMaskedClientText(tooBig));
        });
        req.on('error', reject);
        req.end();
      });
      assert.equal(closedOnOversize, true);
    } finally {
      await server.close();
    }
  });
});
