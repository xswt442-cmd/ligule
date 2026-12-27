import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createConnection } from '../core/dist/host/connection.js';
import { serveHost } from '../core/dist/host/host.js';
import { createMemoryConnectionPair } from '../core/dist/host/memory.js';
import { hostProviderFromConfig } from '../core/dist/host/provider.js';
import { startWebServer } from '../core/dist/web/index.js';

const STATIC_DIR = resolve(import.meta.dirname, '..', 'desktop', 'frontend', 'dist');

function findCachedChromium() {
  const candidates = process.platform === 'win32'
    ? [
        process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'ms-playwright') : '',
        join(homedir(), 'AppData', 'Local', 'ms-playwright'),
      ]
    : process.platform === 'darwin'
      ? [join(homedir(), 'Library', 'Caches', 'ms-playwright')]
      : [join(homedir(), '.cache', 'ms-playwright')];

  const relExecutables = process.platform === 'win32'
    ? ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe']
    : process.platform === 'darwin'
      ? ['chrome-mac/Chromium.app/Contents/MacOS/Chromium', 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing']
      : ['chrome-linux/chrome', 'chrome-linux64/chrome'];

  for (const root of candidates) {
    if (!root || !existsSync(root)) continue;
    const dirs = readdirSync(root)
      .filter((name) => name.startsWith('chromium-'))
      .sort()
      .reverse();
    for (const dir of dirs) {
      for (const rel of relExecutables) {
        const full = join(root, dir, rel);
        if (existsSync(full)) return full;
      }
    }
  }
  return undefined;
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    this.ready = new Promise((resolveReady, rejectReady) => {
      this.ws.addEventListener('open', resolveReady, { once: true });
      this.ws.addEventListener('error', rejectReady, { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
        return;
      }
      if (typeof msg.method === 'string') {
        this.events.push(msg);
      }
    });
    const failAll = (reason) => {
      for (const [id, entry] of this.pending.entries()) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(reason);
      }
    };
    this.ws.addEventListener('close', () => failAll(new Error('cdp_disconnected')));
    this.ws.addEventListener('error', () => failAll(new Error('cdp_socket_error')));
  }

  async send(method, params = {}, timeoutMs = 15_000) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolveSend, rejectSend) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.reject(new Error(`CDP request ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve: resolveSend, reject: rejectSend, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Browser eval exception: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  }

  close() {
    this.ws.close();
  }
}

async function waitFor(predicate, timeoutMs = 10_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function main() {
  assert.equal(existsSync(join(STATIC_DIR, 'index.html')), true, `missing built frontend at ${STATIC_DIR}`);
  const chromiumPath = findCachedChromium();
  assert.ok(chromiumPath, 'no cached Chromium found under ms-playwright');

  const tempDir = await mkdtemp(join(tmpdir(), 'ligule-web-e2e-'));
  const workspaceRoot = join(tempDir, 'workspace');
  const userDataDir = join(tempDir, 'chrome-profile');
  const prevApiKey = process.env.LIGULE_WEB_E2E_KEY;
  process.env.LIGULE_WEB_E2E_KEY = 'e2e-key';

  // Local loopback HTTP model server (real SSE streaming)
  const modelServer = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`data: ${JSON.stringify({
        id: 'chatcmpl-e2e',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'web-e2e-stream-ok' }, finish_reason: null }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        id: 'chatcmpl-e2e',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((resolveListen) => modelServer.listen(0, '127.0.0.1', resolveListen));
  const modelPort = modelServer.address().port;

  await writeFile(join(tempDir, 'config.json'), '{}', 'utf8');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(workspaceRoot, { recursive: true });
  const config = Object.freeze({
    boundary: workspaceRoot,
    workspaceRoot,
    host: { sessionDirectory: join(tempDir, 'sessions') },
    model: {
      api: 'chat-completions',
      baseURL: `http://127.0.0.1:${modelPort}/v1`,
      model: 'e2e-local-model',
      apiKeyEnv: 'LIGULE_WEB_E2E_KEY',
    },
    policy: { mode: 'ask' },
  });

  const pair = createMemoryConnectionPair();
  const host = serveHost({
    input: pair.host.input,
    output: pair.host.output,
    config,
    provider: hostProviderFromConfig(config),
    policy: config.policy,
    interactive: true,
    permissionControl: true,
  });
  const hostClient = createConnection(pair.client);
  const webSockets = new Set();
  const pendingRequests = new Map();

  hostClient.onNotification((notification) => {
    for (const ws of webSockets) ws.sendJson(notification);
  });
  hostClient.onRequest((request) => {
    if (webSockets.size === 0) {
      return { decision: 'unavailable', code: 'web_client_disconnected' };
    }
    return new Promise((resolveReq, rejectReq) => {
      pendingRequests.set(request.id, { resolve: resolveReq, reject: rejectReq });
      for (const ws of webSockets) {
        ws.sendJson({ id: request.id, method: request.method, params: request.params });
      }
    });
  });

  const webServer = await startWebServer({
    port: 0,
    staticDir: STATIC_DIR,
    onOpen(conn) { webSockets.add(conn); },
    onMessage(conn, message) {
      if (typeof message !== 'object' || message === null) return;
      if (typeof message.id === 'string' && message.method === undefined && ('result' in message || 'error' in message)) {
        const entry = pendingRequests.get(message.id);
        if (entry) {
          pendingRequests.delete(message.id);
          if (message.error) entry.reject(new Error(message.error.message || 'web_client_error'));
          else entry.resolve(message.result);
        }
        return;
      }
      if (typeof message.id === 'string' && typeof message.method === 'string') {
        void hostClient.request(message.method, message.params).then(
          (result) => conn.sendJson({ id: message.id, result }),
          (error) => conn.sendJson({
            id: message.id,
            error: { code: error?.code ?? 'host_error', message: error?.detail ?? error?.message ?? String(error) },
          }),
        );
      }
    },
    onClose(conn) { webSockets.delete(conn); },
  });

  let chrome;
  let cdp;
  try {
    // 1. Unauthenticated GET / must be 401
    const unauth = await fetch(`${webServer.url}/`);
    assert.equal(unauth.status, 401, 'expected unauthenticated / to return 401');

    // 2. Launch real headless Chromium with CDP
    chrome = spawn(chromiumPath, [
      '--headless=new',
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });

    const cdpPort = await new Promise((resolvePort, rejectPort) => {
      let stderr = '';
      const timer = setTimeout(() => rejectPort(new Error(`Timed out waiting for Chromium CDP port. stderr=${stderr}`)), 15_000);
      chrome.stderr.setEncoding('utf8');
      chrome.stderr.on('data', (chunk) => {
        stderr += chunk;
        const match = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (match) {
          clearTimeout(timer);
          resolvePort(Number(match[1]));
        }
      });
      chrome.once('error', (err) => {
        clearTimeout(timer);
        rejectPort(err);
      });
      chrome.once('exit', (code) => {
        clearTimeout(timer);
        rejectPort(new Error(`Chromium exited early with code ${code}. stderr=${stderr}`));
      });
    });

    const targetsRes = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    const targets = await targetsRes.json();
    const pageTarget = targets.find((t) => t.type === 'page') ?? targets[0];
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'expected Chromium page target');

    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    // 3. Navigate real browser to single-use authUrl -> redirects to / and mounts React UI
    await cdp.send('Page.navigate', { url: webServer.authUrl });
    await waitFor(
      async () => Boolean(await cdp.eval(`(() => { const r = document.getElementById('root'); return r && r.children.length > 0; })()`)),
      10_000,
      'React #root mounted',
    );

    const finalUrl = await cdp.eval('location.href');
    assert.equal(finalUrl, `${webServer.url}/`, 'expected redirect to / after single-use token exchange');

    // 4. Second visit to authUrl must fail with 401 web_token_used
    const reused = await fetch(webServer.authUrl, { redirect: 'manual' });
    assert.equal(reused.status, 401, 'expected reused launchToken to return 401');
    const reusedBody = await reused.text();
    assert.match(reusedBody, /web_token_used/);

    // 5. Verify HttpOnly cookie is not readable from document.cookie and zero uncaught JS exceptions
    const docCookie = await cdp.eval('document.cookie');
    assert.equal(docCookie.includes('ligule_web_session'), false, 'session cookie must be HttpOnly');

    const exceptions = cdp.events.filter((e) => e.method === 'Runtime.exceptionThrown');
    assert.equal(exceptions.length, 0, `unexpected browser exceptions: ${JSON.stringify(exceptions)}`);

    // 6. Reload preserves authenticated session and UI remains mounted
    await cdp.send('Page.reload', { ignoreCache: false });
    await waitFor(
      async () => Boolean(await cdp.eval(`(() => { const r = document.getElementById('root'); return r && r.children.length > 0 && location.pathname === '/'; })()`)),
      10_000,
      'React #root mounted after reload',
    );

    // 7. Verify authenticated WebSocket session RPC round-trip from inside the browser context
    const wsCheck = await cdp.eval(`new Promise((resolve, reject) => {
      const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
      const timer = setTimeout(() => { ws.close(); reject(new Error('ws_timeout')); }, 5000);
      ws.onopen = () => ws.send(JSON.stringify({ id: 'e2e-1', method: 'sessions.list', params: {} }));
      ws.onmessage = (evt) => {
        const msg = JSON.parse(evt.data);
        if (msg.id === 'e2e-1') {
          clearTimeout(timer);
          ws.close();
          resolve(msg);
        }
      };
      ws.onerror = () => { clearTimeout(timer); reject(new Error('ws_error')); };
    })`);
    assert.equal(wsCheck.id, 'e2e-1');
    assert.ok('result' in wsCheck, `expected sessions.list result, got ${JSON.stringify(wsCheck)}`);

    console.log('web-e2e.browser.mjs PASSED (real Chromium CDP + auth cookie + single-use token + reload + WS RPC)');
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) {
      chrome.kill();
      await new Promise((r) => chrome.once('exit', r));
    }
    for (const [id, entry] of pendingRequests) {
      pendingRequests.delete(id);
      entry.reject(new Error('shutdown'));
    }
    await webServer.close();
    pair.client.output.end();
    await host.release();
    await new Promise((r) => modelServer.close(r));
    if (prevApiKey === undefined) delete process.env.LIGULE_WEB_E2E_KEY;
    else process.env.LIGULE_WEB_E2E_KEY = prevApiKey;
    try {
      await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows Chrome may briefly hold a profile lock handle.
    }
  }
}

await main();
