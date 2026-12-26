import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { createHost } from '../dist/host/host.js';
import { createConnection } from '../dist/host/connection.js';
import { createConfig } from '../dist/config.js';
import { createKernel } from '../dist/kernel/kernel.js';
import { createLoop } from '../dist/kernel/loop.js';
import { createResponsesProvider } from '../dist/model/responses.js';
import { createMemoryService } from '../dist/memory/service.js';
import { scheduleMemoryExtraction, MEMORY_EXTRACT_TASK_KIND } from '../dist/memory/extract.js';
import { openHostRuntimeStorage } from '../dist/host/runtime-storage.js';
import { createCompaction } from '../dist/session/compaction.js';
import { createSessionLog } from '../dist/session/session.js';
import { createDaemonServer } from '../dist/daemon/server.js';
import { workspaceIdentity } from '../dist/workspace-identity.js';
import { roleProviderFromConfig } from '../dist/host/provider.js';

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function sendResponsesSse(res: ServerResponse, events: readonly unknown[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of events) {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  res.end();
}

async function listen(server: ReturnType<typeof createServer>): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return `http://127.0.0.1:${addr.port}`;
}

test('P10.1: searchContext rejects (a?)+b, a+a+a+a+a+b, and .*.*.*.*.*x ReDoS patterns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-p10-redos-'));
  try {
    const log = createSessionLog({ directory: dir, id: 'redos-s1' });
    await log.acquire();
    await log.append({ kind: 'user', text: 'aaaaaaaab' });
    const comp = createCompaction({
      provider: { stream: async function* () {} },
      session: log,
      directory: dir,
      id: 'redos-s1',
      limits: { contextTokens: 16_000, compactThresholdRatio: 0.8, compactRetainRatio: 0.4, resultBytes: 8192 },
    });
    for (const pattern of ['(a?)+b', 'a+a+a+a+a+b', '.*.*.*.*.*x']) {
      await assert.rejects(() => comp.searchContext({ query: pattern, regex: true }), { code: 'compact_range_invalid' });
    }
    await log.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P10.1: real createResponsesProvider + createLoop sends delta-only input with previous_response_id', async () => {
  const prevKey = process.env.P10_RESP_KEY;
  process.env.P10_RESP_KEY = 'test-key';
  const bodies: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
    bodies.push(body);
    if (bodies.length === 1) {
      sendResponsesSse(res, [
        { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'call_1', name: 'echo', arguments: '' } },
        { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"msg":"hi"}' },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', call_id: 'call_1', name: 'echo', arguments: '{"msg":"hi"}' } },
        {
          type: 'response.completed',
          response: { id: 'resp_step_1', status: 'completed', usage: { input_tokens: 10, output_tokens: 5 } },
        },
      ]);
      return;
    }
    sendResponsesSse(res, [
      { type: 'response.output_text.delta', delta: 'done' },
      {
        type: 'response.completed',
        response: { id: 'resp_step_2', status: 'completed', usage: { input_tokens: 12, output_tokens: 3 } },
      },
    ]);
  });
  const dir = mkdtempSync(join(tmpdir(), 'ligule-p10-resp-'));
  try {
    const baseUrl = await listen(server);
    const provider = createResponsesProvider({
      baseUrl,
      model: 'gpt-test',
      apiKeyEnv: 'P10_RESP_KEY',
      capabilities: { streaming: true, parallelToolCalls: false, maxOutputTokens: 1024 },
    });
    const session = createSessionLog({ directory: dir, id: 'resp-delta' });
    await session.acquire();
    const kernel = createKernel({ config: createConfig({ user: { boundary: dir } }), session });
    kernel.register({
      name: 'echo',
      access: 'read',
      description: 'echo',
      parameters: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'] },
      async run(args: { msg?: string }) {
        return { text: `echo:${args.msg}` };
      },
    });
    const loop = createLoop({ kernel, provider, session });
    const result = await loop.run('trigger tool');
    await session.close();
    assert.equal(result.text, 'done');
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].previous_response_id, undefined);
    assert.equal(bodies[1].previous_response_id, 'resp_step_1');
    const step2Input = bodies[1].input as Record<string, unknown>[];
    assert.ok(Array.isArray(step2Input));
    assert.equal(step2Input.length, 1);
    assert.equal(step2Input[0].type, 'function_call_output');
    assert.equal(step2Input[0].call_id, 'call_1');
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
    if (prevKey === undefined) delete process.env.P10_RESP_KEY;
    else process.env.P10_RESP_KEY = prevKey;
  }
});

test('P10.2: MemoryService.write rejects empty scope and empty slug', async () => {
  const storage = openHostRuntimeStorage({ path: ':memory:' });
  try {
    const svc = createMemoryService({
      sqlite: storage.sqlite,
      durable: storage.durable,
      config: { enabled: true, idleDelayMs: 1000, maxUnusedDays: 30, maxIndexBytes: 4096, extractBatchLimit: 4 },
    });
    await assert.rejects(() => svc.write({ key: 'k', value: 'v', scope: '   ', updatedAt: new Date().toISOString() }), /memory_entry_invalid/);
    await assert.rejects(() => svc.write({ key: '   ', value: 'v', scope: 'global', updatedAt: new Date().toISOString() }), /memory_entry_invalid/);
  } finally {
    storage.close();
  }
});

test('P10.3: session.open honors model.routing.primary when sessionGeneration has selection=null', async () => {
  const prevKey = process.env.P10_ROUTE_KEY;
  process.env.P10_ROUTE_KEY = 'test-key';
  let s1Hits = 0;
  let s2Hits = 0;
  const makeServer = (label: string, onHit: () => void) => createServer(async (req, res) => {
    onHit();
    await readBody(req);
    sendResponsesSse(res, [
      { type: 'response.output_text.delta', delta: label },
      { type: 'response.completed', response: { id: `resp_${label}`, status: 'completed', usage: { input_tokens: 5, output_tokens: 2 } } },
    ]);
  });
  const srv1 = makeServer('s1', () => { s1Hits += 1; });
  const srv2 = makeServer('s2', () => { s2Hits += 1; });
  const dir = mkdtempSync(join(tmpdir(), 'ligule-p10-open-'));
  const home = mkdtempSync(join(tmpdir(), 'ligule-p10-open-home-'));
  const prevHome = process.env.LIGULE_HOME;
  process.env.LIGULE_HOME = home;
  const storage = openHostRuntimeStorage({ path: join(home, 'state.sqlite') });
  let host: ReturnType<typeof createHost> | undefined;
  try {
    const url1 = await listen(srv1);
    const url2 = await listen(srv2);
    const config = createConfig({
      user: {
        boundary: dir,
        workspaceRoot: dir,
        model: {
          services: [
            { id: 's1', name: 'S1', api: 'responses', baseURL: url1, apiKeyEnv: 'P10_ROUTE_KEY', models: ['m1'] },
            { id: 's2', name: 'S2', api: 'responses', baseURL: url2, apiKeyEnv: 'P10_ROUTE_KEY', models: ['m2'] },
          ],
          routing: { primary: { provider: 's2', model: 'm2' } },
        },
      },
    });
    const hostProvider = roleProviderFromConfig(config, 'primary');
    host = createHost({ config, provider: hostProvider, sqlite: storage.sqlite, durable: storage.durable });
    const dummyConn = createConnection({
      input: new (await import('node:stream')).PassThrough(),
      output: new (await import('node:stream')).PassThrough(),
    });
    const created = await host.handle({ method: 'session.create', params: {} }, dummyConn) as { sessionId: string };
    await host.handle({ method: 'session.close', params: { sessionId: created.sessionId } }, dummyConn);
    await host.handle({ method: 'session.open', params: { sessionId: created.sessionId } }, dummyConn);
    await host.handle({ method: 'run.start', params: { sessionId: created.sessionId, input: 'hello' } }, dummyConn);
    assert.equal(s1Hits, 0);
    assert.equal(s2Hits, 1);
  } finally {
    await host?.release();
    storage.close();
    srv1.close();
    srv2.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    if (prevKey === undefined) delete process.env.P10_ROUTE_KEY;
    else process.env.P10_ROUTE_KEY = prevKey;
  }
});

test('P10.3: Daemon lazily ensures workspace host for due memory_extract task on startup', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ligule-p10-daemon-home-'));
  const wsDir = mkdtempSync(join(tmpdir(), 'ligule-p10-daemon-ws-'));
  const prevHome = process.env.LIGULE_HOME;
  process.env.LIGULE_HOME = home;
  const storage = openHostRuntimeStorage({ path: join(home, 'state.sqlite') });
  let ensuredRoot: string | undefined;
  let daemon: ReturnType<typeof createDaemonServer> | undefined;
  try {
    const wsId = workspaceIdentity(wsDir);
    storage.sqlite.prepare(`
      INSERT INTO sessions (id, workspace_identity, project_root, title, format_version, created_at, updated_at, last_seq)
      VALUES ('s-due', ?, ?, 'Due', 4, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1);
    `).run(wsId, wsDir);
    scheduleMemoryExtraction({
      durable: storage.durable,
      config: { enabled: true, idleDelayMs: 0, maxUnusedDays: 30, maxIndexBytes: 4096, extractBatchLimit: 4 },
      sessionId: 's-due',
      workspaceIdentity: wsId,
      sourceLastSeq: 1,
    });
    const descriptorPath = join(home, 'daemon-test.json');
    const endpoint = process.platform === 'win32'
      ? `\\\\.\\pipe\\ligule-p10-${createHash('sha256').update(home).digest('hex').slice(0, 12)}`
      : join(home, 'daemon.sock');
    daemon = createDaemonServer({
      endpoint,
      descriptorPath,
      sqlite: storage.sqlite,
      durable: storage.durable,
      hostFactory: async (root) => {
        ensuredRoot = root;
        return {
          handle: async () => ({}),
          release: async () => {},
        };
      },
    });
    await daemon.start();
    assert.equal(ensuredRoot, wsDir);
    const pending = storage.durable.store.listByStatus(['pending']).filter((t) => t.kind === MEMORY_EXTRACT_TASK_KIND);
    assert.equal(pending.length, 1);
  } finally {
    await daemon?.stop();
    storage.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
  }
});

test('P10.3: ligule host exits promptly on stdin EOF even with sleeping memory_extract task', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ligule-p10-host-home-'));
  const wsDir = mkdtempSync(join(tmpdir(), 'ligule-p10-host-ws-'));
  const storage = openHostRuntimeStorage({ path: join(home, 'state.sqlite') });
  try {
    mkdirSync(wsDir, { recursive: true });
    scheduleMemoryExtraction({
      durable: storage.durable,
      config: { enabled: true, idleDelayMs: 600_000, maxUnusedDays: 30, maxIndexBytes: 4096, extractBatchLimit: 4 },
      sessionId: 'sleep-s1',
      workspaceIdentity: workspaceIdentity(wsDir),
      sourceLastSeq: 2,
    });
    storage.close();
    const cliPath = join(import.meta.dirname, '..', '..', 'tui', 'dist', 'cli.js');
    const child = spawn(process.execPath, [cliPath, 'host'], {
      cwd: wsDir,
      env: { ...process.env, LIGULE_HOME: home },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const exited = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('ligule host did not exit promptly after stdin EOF'));
      }, 5000);
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
      child.stdin.end();
    });
    assert.equal(exited.code, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  }
});
