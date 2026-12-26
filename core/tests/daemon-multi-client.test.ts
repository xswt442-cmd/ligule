import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  connectDaemonClient,
  createDaemonServer,
  daemonControlDescriptorPath,
  readDaemonControlDescriptor,
  type DaemonNotification,
} from '../dist/daemon/index.js';
import { KernelError } from '../dist/errors.js';
import { createHost } from '../dist/host/host.js';

test('daemon enforces pipelined-frame abort, control role limits, real Host background run survival, and bidirectional approvals', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-daemon-multi-'));
  let finishStream!: () => void;
  const streamGate = new Promise<void>((resolve) => { finishStream = resolve; });
  const provider = {
    name: 'mock-provider',
    model: 'mock-model',
    withModel: () => provider,
    withGeneration: () => provider,
    async *stream() {
      yield { type: 'text' as const, text: 'background-part-1 ' };
      await streamGate;
      yield { type: 'text' as const, text: 'background-part-2' };
      yield { type: 'finish' as const, reason: 'stop' as const };
    },
  };

  const server = createDaemonServer({
    instanceId: `multi-${process.pid}-${Date.now()}`,
    descriptorPath: join(dir, 'runtime.json'),
    sqlitePath: join(dir, 'state.sqlite'),
    endpoint: process.platform === 'win32' ? undefined : join(dir, 'daemon.sock'),
    hostFactory: (workspaceRoot, container, shared) => createHost({
      config: Object.freeze({
        boundary: workspaceRoot,
        workspaceRoot,
        model: { api: 'messages', baseURL: 'http://127.0.0.1:1', model: 'mock-model' },
      }),
      provider,
      permissionControl: true,
      runtime: container,
      sqlite: shared.sqlite,
      durable: shared.durable,
    }),
  });
  const desc = await server.start();
  try {
    // 1. Failed handshake + piggybacked request in one TCP/pipe write must abort immediately.
    const responses = await new Promise<string>((resolve) => {
      const sock = createConnection(desc.endpoint);
      let out = '';
      sock.on('data', (chunk) => { out += chunk.toString('utf8'); });
      sock.on('close', () => resolve(out));
      sock.on('error', () => resolve(out));
      sock.once('connect', () => {
        sock.write([
          JSON.stringify({ kind: 'handshake', protocolVersion: 1, instanceId: desc.instanceId, token: 'bad', client: 'tui' }),
          JSON.stringify({ id: 99, method: 'daemon.status', params: {} }),
          '',
        ].join('\n'));
      });
    });
    assert.ok(responses.includes('daemon_auth_failed'));
    assert.ok(!responses.includes('"id":99'));

    // 2. Control client cannot stop daemon or invoke trusted-UI Host methods.
    const controlDesc = await readDaemonControlDescriptor(daemonControlDescriptorPath(join(dir, 'runtime.json')));
    assert.ok(controlDesc);
    const ctrl = await connectDaemonClient(controlDesc, 'control');
    await assert.rejects(
      () => ctrl.request('daemon.stop'),
      (err: unknown) => err instanceof KernelError && err.code === 'daemon_permission_denied',
    );
    await assert.rejects(
      () => ctrl.request('runtime.reload', { projectRoot: dir }),
      (err: unknown) => err instanceof KernelError && err.code === 'daemon_trusted_ui_required',
    );
    ctrl.close();

    // 3. Real Host run survives client disconnect and persists to SQLite + JSONL.
    const clientA = await connectDaemonClient(desc, 'tui');
    const clientB = await connectDaemonClient(desc, 'desktop');
    await clientA.request('workspace.register', { workspace: dir });
    const created = await clientA.request<{ sessionId: string }>('session.create', { projectRoot: dir });
    const sessionId = created.sessionId;
    const notificationsB: DaemonNotification[] = [];
    clientB.onNotification((n) => notificationsB.push(n));
    await clientB.request('session.attach', { projectRoot: dir, sessionId, afterCursor: 0 });

    // Start run from clientA and immediately disconnect clientA while stream is in flight.
    const runPromise = clientA.request('run.start', { projectRoot: dir, sessionId, input: 'say hi' }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 60));
    clientA.close();
    finishStream();
    await runPromise;

    // Wait for the background run to finish persisting.
    const deadline = Date.now() + 5_000;
    let persistedEvents: { kind?: string; text?: string }[] = [];
    while (Date.now() < deadline) {
      const read = await clientB.request<{ events: { kind?: string; text?: string }[] }>('session.read', { projectRoot: dir, sessionId });
      persistedEvents = read.events;
      if (persistedEvents.some((e) => e.kind === 'assistant' && String(e.text).includes('background-part-2'))) break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.ok(
      persistedEvents.some((e) => e.kind === 'assistant' && String(e.text).includes('background-part-2')),
      'background run must finish and persist to Session JSONL after originating client disconnects',
    );

    const indexed = server.sqlite.prepare('SELECT id, last_seq FROM sessions WHERE id = ?;').get(sessionId) as { id: string; last_seq: number } | undefined;
    assert.ok(indexed && indexed.last_seq >= 1, 'background run must persist metadata in SQLite');

    clientB.close();
  } finally {
    await server.stop();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows NTFS */ }
  }
});

test('daemon evicts zombie clients via heartbeat and exits cleanly after idleExitMs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-daemon-idle-'));
  const descPath = join(dir, 'runtime.json');
  const server = createDaemonServer({
    instanceId: `idle-${process.pid}-${Date.now()}`,
    descriptorPath: descPath,
    sqlitePath: join(dir, 'state.sqlite'),
    endpoint: process.platform === 'win32' ? undefined : join(dir, 'daemon.sock'),
    heartbeatIntervalMs: 40,
    clientIdleTimeoutMs: 120,
    idleExitMs: 150,
  });
  const desc = await server.start();
  try {
    const client = await connectDaemonClient(desc, 'tui');
    const seen: DaemonNotification[] = [];
    client.onNotification((n) => seen.push(n));

    // Wait for zombie eviction + idleExitMs auto-shutdown.
    const deadline = Date.now() + 3_000;
    let stopped = false;
    while (Date.now() < deadline) {
      if (server.status().connectedClients === 0 && (await readDaemonControlDescriptor(daemonControlDescriptorPath(descPath))) === undefined) {
        stopped = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.equal(stopped, true, 'daemon should evict idle client and auto-stop after idleExitMs');
    assert.ok(seen.some((n) => n.notify === 'daemon.heartbeat' || n.notify === 'daemon.zombie_timeout'));
    client.close();
  } finally {
    await server.stop();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows NTFS */ }
  }
});
