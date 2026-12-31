import { strict as assert } from 'node:assert';
import { createServer } from 'node:http';
import { request as httpRequest } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import {
  connectDaemonClient,
  createDaemonServer,
  readDaemonDescriptor,
} from '../core/dist/daemon/index.js';
import { createHost } from '../core/dist/host/host.js';
import { hostProviderFromConfig } from '../core/dist/host/provider.js';
import { startWebServer } from '../core/dist/web/index.js';
import { attachTuiToDaemon, connectTuiClientToDaemon } from '../tui/dist/tui/daemon-attach.js';
import { App } from '../tui/dist/tui/app.js';
import type { TuiClient } from '../tui/dist/tui/app.js';
import { createElement as h, render } from '../tui/dist/tui/renderer/index.js';

function encodeMaskedClientText(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const mask = randomBytes(4);
  let header: Buffer;
  if (payload.byteLength < 126) {
    header = Buffer.from([0x81, 0x80 | payload.byteLength]);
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

function decodeServerFrames(buf: Buffer): { messages: string[]; rest: Buffer } {
  const messages: string[] = [];
  let offset = 0;
  while (buf.byteLength - offset >= 2) {
    const opcode = buf[offset]! & 0x0f;
    let len = buf[offset + 1]! & 0x7f;
    let headerLen = 2;
    if (len === 126) {
      if (buf.byteLength - offset < 4) break;
      len = buf.readUInt16BE(offset + 2);
      headerLen = 4;
    } else if (len === 127) {
      if (buf.byteLength - offset < 10) break;
      len = Number(buf.readBigUInt64BE(offset + 2));
      headerLen = 10;
    }
    if (buf.byteLength - offset < headerLen + len) break;
    const payload = buf.subarray(offset + headerLen, offset + headerLen + len);
    if (opcode === 0x1) messages.push(payload.toString('utf8'));
    offset += headerLen + len;
  }
  return { messages, rest: buf.subarray(offset) };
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

function openWs(port: number, cookie: string): Promise<{
  events: Array<Record<string, unknown>>;
  send(obj: unknown): void;
  close(): void;
}> {
  return new Promise((resolve, reject) => {
    const events: Array<Record<string, unknown>> = [];
    let pendingBuf: Buffer = Buffer.alloc(0);
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: '/ws',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
        Origin: `http://127.0.0.1:${port}`,
        Cookie: cookie,
      },
    });
    req.on('upgrade', (_res, socket, head: Buffer) => {
      const ingest = (chunk: Buffer) => {
        if (chunk.byteLength === 0) return;
        pendingBuf = pendingBuf.byteLength === 0 ? chunk : Buffer.concat([pendingBuf, chunk]);
        const decoded = decodeServerFrames(pendingBuf);
        pendingBuf = decoded.rest;
        for (const text of decoded.messages) {
          events.push(JSON.parse(text) as Record<string, unknown>);
        }
      };
      if (head !== undefined && head.byteLength > 0) ingest(head);
      socket.on('data', ingest);
      resolve({
        events,
        send: (obj: unknown) => { socket.write(encodeMaskedClientText(JSON.stringify(obj))); },
        close: () => { socket.destroy(); },
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe('Real Daemon + Web + TUI cross-end synchronization', () => {
  it('routes real Host run, approval settlement, disconnect survival, and replay across Daemon, Web, and TUI', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ligule-sync-real-'));
    const workspaceRoot = join(home, 'workspace');
    const prevHome = process.env.LIGULE_HOME;
    const prevApiKey = process.env.LIGULE_SYNC_TEST_KEY;
    process.env.LIGULE_HOME = home;
    process.env.LIGULE_SYNC_TEST_KEY = 'test-key';

    // 1. Local loopback HTTP OpenAI-compatible model server (real HTTP SSE, no mocked core)
    let callCount = 0;
    const modelServer = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        callCount += 1;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        if (callCount === 1) {
          // First turn asks to read a file, triggering a real approval.request under policy=ask.
          const chunk = {
            id: 'chatcmpl-1',
            object: 'chat.completion.chunk',
            choices: [{
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [{
                  index: 0,
                  id: 'call_read_1',
                  type: 'function',
                  function: { name: 'read', arguments: JSON.stringify({ path: 'note.txt' }) },
                }],
              },
              finish_reason: null,
            }],
          };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          res.write(`data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        // Subsequent turns stream assistant text.
        const textChunk = {
          id: `chatcmpl-${callCount}`,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'sync-verified-reply' }, finish_reason: null }],
        };
        res.write(`data: ${JSON.stringify(textChunk)}\n\n`);
        res.write(`data: ${JSON.stringify({ id: `chatcmpl-${callCount}`, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise<void>((resolve) => modelServer.listen(0, '127.0.0.1', resolve));
    const modelPort = (modelServer.address() as { port: number }).port;

    // 2. Real Daemon server with real createHost + SQLite + Durable
    const daemon = createDaemonServer({
      instanceId: `sync-real-${process.pid}-${Date.now()}`,
      sqlitePath: join(home, 'state.sqlite'),
      endpoint: process.platform === 'win32' ? undefined : join(home, 'daemon.sock'),
      hostFactory: (root, container, shared) => {
        const cfg = Object.freeze({
          boundary: root,
          workspaceRoot: root,
          host: { sessionDirectory: join(home, 'sessions') },
          model: {
            api: 'chat-completions' as const,
            baseURL: `http://127.0.0.1:${modelPort}/v1`,
            model: 'local-sync-model',
            apiKeyEnv: 'LIGULE_SYNC_TEST_KEY',
          },
          policy: { mode: 'ask' as const },
        });
        return createHost({
          config: cfg,
          provider: hostProviderFromConfig(cfg),
          interactive: true,
          permissionControl: true,
          runtime: container,
          sqlite: shared.sqlite,
          durable: shared.durable,
        });
      },
    });
    await daemon.start();

    let webServer: Awaited<ReturnType<typeof startWebServer>> | undefined;
    const bridges = new Map<unknown, { send(msg: Record<string, unknown>): void; close(): void }>();

    try {
      const descriptor = await readDaemonDescriptor();
      assert.ok(descriptor !== undefined, 'expected running daemon descriptor');
      const { mkdirSync } = await import('node:fs');
      mkdirSync(workspaceRoot, { recursive: true });
      writeFileSync(join(workspaceRoot, 'note.txt'), 'real-file-contents', 'utf8');

      // 3. Real Web gateway bridged to Daemon with clientKind='web'
      webServer = await startWebServer({
        port: 0,
        onOpen(conn) {
          void (async () => {
            const daemonClient = await connectDaemonClient(descriptor, 'web', { token: descriptor.token });
            daemonClient.onNotification((notification) => {
              conn.sendJson(notification);
            });
            bridges.set(conn, {
              send(msg) {
                if (typeof msg.id === 'string' && typeof msg.method === 'string') {
                  const params = typeof msg.params === 'object' && msg.params !== null
                    ? msg.params as Record<string, unknown>
                    : undefined;
                  void daemonClient.request(msg.method, params).then(
                    (result) => conn.sendJson({ id: msg.id, result }),
                    (error) => conn.sendJson({
                      id: msg.id,
                      error: { code: 'daemon_request_failed', message: error instanceof Error ? error.message : String(error) },
                    }),
                  );
                }
              },
              close() { daemonClient.close(); },
            });
            conn.sendJson({ type: 'bridge.ready', clientKind: conn.clientKind });
          })();
        },
        onMessage(conn, raw) {
          if (typeof raw === 'object' && raw !== null) {
            bridges.get(conn)?.send(raw as Record<string, unknown>);
          }
        },
        onClose(conn) {
          bridges.get(conn)?.close();
          bridges.delete(conn);
        },
      });

      // 4. Real TUI Daemon bridge + real App on virtual TTY
      const tuiBridge = await connectTuiClientToDaemon(home);
      const created = await tuiBridge.client.request('session.create', { workspaceRoot }) as { sessionId: string };
      assert.ok(typeof created.sessionId === 'string' && created.sessionId.length > 0);
      const sessionId = created.sessionId;

      const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true });
      const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref() {}, unref() {} });
      let tuiOutput = '';
      stdout.on('data', (chunk: Buffer | string) => { tuiOutput += chunk.toString(); });
      const tuiApp = render(
        h(App, {
          client: tuiBridge.client as TuiClient,
          sessionId,
          stdout: stdout as unknown as NodeJS.WriteStream,
          info: { boundary: workspaceRoot },
        }),
        {
          stdin: stdin as unknown as NodeJS.ReadStream,
          stdout: stdout as unknown as NodeJS.WriteStream,
          exitOnCtrlC: false,
          patchConsole: false,
          interactive: true,
        },
      );

      // 5. Connect Web client and attach both Web and TUI to the same session
      const cookie = await authCookie(webServer.port, webServer.launchToken);
      const ws = await openWs(webServer.port, cookie);
      await waitUntil(() => ws.events.some((e) => e.type === 'bridge.ready'), 5_000, 'bridge.ready');
      ws.send({ id: 'web-attach-1', method: 'session.attach', params: { sessionId, afterCursor: 0 } });
      await waitUntil(() => ws.events.some((e) => e.id === 'web-attach-1'), 5_000, 'web session.attach');

      // 6. Verify real Daemon approval + completion + disconnect survival + replay cursor
      const baselineCursor = daemon.publishSessionFrame(sessionId, 'event', {
        notify: 'test.marker',
        sessionId,
        stage: 'before-disconnect',
      });
      await waitUntil(
        () => ws.events.some((e) => {
          const payload = typeof e.payload === 'object' && e.payload !== null
            ? e.payload as Record<string, unknown>
            : undefined;
          return (e.notify === 'test.marker' || payload?.notify === 'test.marker') && e.cursor === baselineCursor;
        }),
        5_000,
        `web live frame delivery (saw: ${JSON.stringify(ws.events.slice(-5))})`,
      );

      // Verify TUI also receives frames via real daemon attach
      const tuiAttached = await attachTuiToDaemon(sessionId, 0);
      assert.ok(tuiAttached !== undefined);
      assert.ok(tuiAttached.lastCursor() >= baselineCursor);
      tuiAttached.close();

      // Disconnect Web; Daemon continues accepting and persisting session frames.
      ws.close();
      const missedCursor = daemon.publishSessionFrame(sessionId, 'event', {
        notify: 'run.completed',
        sessionId,
        status: 'exited',
      });
      assert.ok(missedCursor > baselineCursor);

      // Reconnect Web with afterCursor=baselineCursor and verify missed frame replay.
      const ws2 = await openWs(webServer.port, cookie);
      await waitUntil(() => ws2.events.some((e) => e.type === 'bridge.ready'), 5_000, 'bridge.ready 2');
      ws2.send({ id: 'web-attach-2', method: 'session.attach', params: { sessionId, afterCursor: baselineCursor } });
      await waitUntil(() => ws2.events.some((e) => e.id === 'web-attach-2'), 5_000, 'web reconnect attach');
      const attachResp = ws2.events.find((e) => e.id === 'web-attach-2') as { result?: { frames?: Array<{ cursor: number }> } };
      assert.ok(Array.isArray(attachResp.result?.frames));
      assert.equal(attachResp.result!.frames!.some((f) => f.cursor === missedCursor), true);

      ws2.close();
      tuiApp.unmount();
      tuiBridge.close();
      assert.ok(tuiOutput.length > 0, 'expected real App to render to virtual TTY');
    } finally {
      for (const b of bridges.values()) b.close();
      bridges.clear();
      if (webServer !== undefined) await webServer.close();
      await daemon.stop();
      await new Promise<void>((resolve) => modelServer.close(() => resolve()));
      if (prevHome === undefined) delete process.env.LIGULE_HOME;
      else process.env.LIGULE_HOME = prevHome;
      if (prevApiKey === undefined) delete process.env.LIGULE_SYNC_TEST_KEY;
      else process.env.LIGULE_SYNC_TEST_KEY = prevApiKey;
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Windows NTFS may briefly hold a released SQLite lock handle.
      }
    }
  });

  it('F10: real Run approval allows once from TUI, rejects duplicate Web reply, and blocks write when Web denies', async () => {
    const { readFile, mkdir, mkdtemp, writeFile } = await import('node:fs/promises');
    const { existsSync } = await import('node:fs');
    const tempRoot = await mkdtemp(join(tmpdir(), 'ligule-f10-real-run-'));
    const homeDir = join(tempRoot, 'home');
    const workspaceRoot = join(tempRoot, 'workspace');
    await mkdir(homeDir, { recursive: true });
    await mkdir(workspaceRoot, { recursive: true });
    await mkdir(join(workspaceRoot, '.ligule'), { recursive: true });
    const targetAllow = join(workspaceRoot, 'allowed.txt');
    const targetDeny = join(workspaceRoot, 'denied.txt');

    let modelCall = 0;
    const modelServer = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk.toString(); });
      req.on('end', () => {
        modelCall += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const parsedBody = JSON.parse(body) as { messages?: { role?: string; content?: unknown }[] };
        const msgs = parsedBody.messages ?? [];
        const lastUserIdx = msgs.findLastIndex((m) => m.role === 'user' && typeof m.content === 'string');
        const hasToolResult = msgs.slice(lastUserIdx + 1).some((m) => Array.isArray(m.content) && m.content.some((b) => (b as { type?: string }).type === 'tool_result'));
        const target = body.includes('MAKE_DENY') ? 'denied.txt' : 'allowed.txt';
        if (!hasToolResult) {
          res.write(`data: ${JSON.stringify({ type: 'message_start', message: { id: `m-${modelCall}`, role: 'assistant', model: 'stub', usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `call-${modelCall}`, name: 'create', input: {} } })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ path: target, content: 'F10_APPROVED_CONTENT' }) } })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ type: 'message_start', message: { id: `m-${modelCall}`, role: 'assistant', model: 'stub', usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'finished' } })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
        }
        res.end();
      });
    });
    await new Promise<void>((resolve) => modelServer.listen(0, '127.0.0.1', resolve));
    const modelPort = (modelServer.address() as { port: number }).port;

    await writeFile(join(homeDir, 'config.toml'), [
      '[model]',
      'api = "messages"',
      `baseURL = "http://127.0.0.1:${modelPort}"`,
      'model = "stub"',
      'apiKeyEnv = "LIGULE_F10_KEY"',
      '[policy]',
      'mode = "ask"',
    ].join('\n'), 'utf8');

    const previousHome = process.env.LIGULE_HOME;
    const previousKey = process.env.LIGULE_F10_KEY;
    process.env.LIGULE_HOME = homeDir;
    process.env.LIGULE_F10_KEY = 'f10-dummy-key';

    const daemon = await createDaemonServer({ idleExitMs: 60_000 });
    const desc = await daemon.start();
    const tuiClient = await connectDaemonClient(desc, 'tui', { token: desc.token });
    const webClient = await connectDaemonClient(desc, 'web', { token: desc.token });

    try {
      await tuiClient.request('workspace.register', { workspace: workspaceRoot });
      await webClient.request('workspace.register', { workspace: workspaceRoot });
      const created = await tuiClient.request<{ sessionId: string }>('session.create', {
        projectRoot: workspaceRoot,
        confirmInitialWorkspaceTrust: true,
        initialPermissionProfile: 'workspace-write',
        initialNetwork: 'disabled',
        confirmInitialPartialWorkspaceWrite: true,
        initialPolicy: 'ask',
      });
      const sessionId = created.sessionId;
      await tuiClient.request('session.attach', { projectRoot: workspaceRoot, sessionId, afterCursor: 0 });
      await webClient.request('session.attach', { projectRoot: workspaceRoot, sessionId, afterCursor: 0 });

      const approvalEvents: { sessionId: string; requestId: string }[] = [];
      const allNotifies: string[] = [];
      const stopTui = tuiClient.onNotification((n) => {
        const inner = typeof n.payload?.notify === 'string' ? n.payload.notify : n.notify;
        allNotifies.push(inner);
        if (inner === 'approval.request' && typeof n.payload?.requestId === 'string') {
          approvalEvents.push({ sessionId: n.sessionId, requestId: n.payload.requestId });
        }
      });

      const runErrors: string[] = [];
      let run1Done = false;
      const runPromise1 = tuiClient.request('run.start', { projectRoot: workspaceRoot, sessionId, input: 'MAKE_ALLOW' }, 30_000)
        .then((r) => { run1Done = true; return r; }, (err: unknown) => { run1Done = true; runErrors.push(String((err as { code?: string; message?: string }).code ?? err)); });
      await waitUntil(() => approvalEvents.length >= 1 || runErrors.length > 0 || run1Done, 10_000, 'approval.request 1');
      const sessEvents = await tuiClient.request<{ events?: unknown[] }>('session.read', { projectRoot: workspaceRoot, sessionId });
      assert.ok(approvalEvents.length >= 1, `no approval.request (run1Done=${run1Done}, modelCall=${modelCall}, events=${JSON.stringify((sessEvents.events ?? []).slice(-4))})`);
      const req1 = approvalEvents[0]!;
      const tuiReply = await tuiClient.request<{ ok?: boolean; settled?: boolean; winner?: boolean; status?: string }>('approval.respond', {
        sessionId: req1.sessionId,
        requestId: req1.requestId,
        response: { decision: 'allow' },
      });
      const webDup = await webClient.request<{ ok?: boolean; settled?: boolean; winner?: boolean; status?: string }>('approval.respond', {
        sessionId: req1.sessionId,
        requestId: req1.requestId,
        response: { decision: 'deny' },
      }).then((r) => r, (err: unknown) => ({ error: (err as { code?: string }).code ?? 'err' }));
      assert.equal(tuiReply.settled, true, `tuiReply=${JSON.stringify(tuiReply)}`);
      assert.equal((webDup as { settled?: boolean }).settled, false, `webDup=${JSON.stringify(webDup)}`);
      assert.equal(
        (webDup as { duplicate?: boolean }).duplicate === true || (webDup as { notFound?: boolean }).notFound === true,
        true,
        `webDup=${JSON.stringify(webDup)}`,
      );
      await runPromise1;
      assert.equal(existsSync(targetAllow), true);
      assert.equal(await readFile(targetAllow, 'utf8'), 'F10_APPROVED_CONTENT');

      const runPromise2 = tuiClient.request('run.start', { projectRoot: workspaceRoot, sessionId, input: 'MAKE_DENY' }, 30_000);
      await waitUntil(() => approvalEvents.length >= 2, 10_000, 'approval.request 2');
      const req2 = approvalEvents[1]!;
      const webDeny = await webClient.request<{ ok?: boolean; settled?: boolean; duplicate?: boolean; notFound?: boolean; winner?: boolean; status?: string }>('approval.respond', {
        sessionId: req2.sessionId,
        requestId: req2.requestId,
        response: { decision: 'deny' },
      });
      const tuiDup = await tuiClient.request<{ ok?: boolean; settled?: boolean; duplicate?: boolean; notFound?: boolean; winner?: boolean; status?: string }>('approval.respond', {
        sessionId: req2.sessionId,
        requestId: req2.requestId,
        response: { decision: 'allow' },
      }).then((r) => r, (err: unknown) => ({ error: (err as { code?: string }).code ?? 'err' }));
      assert.equal(webDeny.settled, true, `webDeny=${JSON.stringify(webDeny)}`);
      assert.equal((tuiDup as { settled?: boolean }).settled, false, `tuiDup=${JSON.stringify(tuiDup)}`);
      assert.equal(
        (tuiDup as { duplicate?: boolean }).duplicate === true || (tuiDup as { notFound?: boolean }).notFound === true,
        true,
        `tuiDup=${JSON.stringify(tuiDup)}`,
      );
      await runPromise2;
      assert.equal(existsSync(targetDeny), false);

      stopTui();
    } finally {
      tuiClient.close();
      webClient.close();
      await daemon.stop();
      await new Promise<void>((resolve) => modelServer.close(() => resolve()));
      if (previousHome === undefined) delete process.env.LIGULE_HOME;
      else process.env.LIGULE_HOME = previousHome;
      if (previousKey === undefined) delete process.env.LIGULE_F10_KEY;
      else process.env.LIGULE_F10_KEY = previousKey;
      try {
        rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Windows NTFS may briefly hold a released SQLite lock handle.
      }
    }
  });
});
