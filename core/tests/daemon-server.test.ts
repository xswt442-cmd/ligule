import assert from 'node:assert/strict';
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
  type DaemonStatus,
} from '../dist/daemon/index.js';
import { KernelError } from '../dist/errors.js';

function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-daemon-server-'));
  return fn(dir).finally(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows NTFS may briefly hold a released WAL handle.
    }
  });
}

test('daemon server authenticates clients, separates control descriptor, replays missed events, and settles parked approvals once', async () => {
  await withTempDir(async (dir) => {
    const descPath = join(dir, 'runtime.json');
    const server = createDaemonServer({
      instanceId: `srv-${process.pid}-${Date.now()}`,
      descriptorPath: descPath,
      sqlitePath: join(dir, 'state.sqlite'),
      endpoint: process.platform === 'win32'
        ? undefined
        : join(dir, 'daemon.sock'),
    });
    const descriptor = await server.start();

    try {
      // Companion low-privilege control descriptor must omit the privileged UI token.
      const controlDesc = await readDaemonControlDescriptor(daemonControlDescriptorPath(descPath));
      assert.ok(controlDesc);
      assert.equal(controlDesc.controlToken, descriptor.controlToken);
      assert.equal('token' in controlDesc, false);

      // Wrong token rejected immediately.
      await assert.rejects(
        () => connectDaemonClient(descriptor, 'cli', { token: 'invalid-token' }),
        (error: unknown) => error instanceof KernelError && error.code === 'daemon_auth_failed',
      );

      // Client A and B connect concurrently.
      const clientA = await connectDaemonClient(descriptor, 'tui');
      const clientB = await connectDaemonClient(descriptor, 'desktop');

      const wsRes = await clientA.request<{ workspaceCount: number }>('workspace.register', { workspace: 'ws-alpha' });
      assert.equal(wsRes.workspaceCount, 1);

      const status = await clientB.request<DaemonStatus>('daemon.status');
      assert.equal(status.connectedClients, 2);
      assert.equal(status.workspaceCount, 1);

      const notificationsB: DaemonNotification[] = [];
      clientB.onNotification((n) => notificationsB.push(n));

      const attachA = await clientA.request<{ latestCursor: number }>('session.attach', { sessionId: 's-1', afterCursor: 0 });
      await clientB.request('session.attach', { sessionId: 's-1', afterCursor: attachA.latestCursor });

      // Publish streaming delta while Client A disconnects and later reconnects with afterCursor.
      const c1 = server.publishSessionFrame('s-1', 'delta', { text: 'part-1' });
      clientA.close();
      const c2 = server.publishSessionFrame('s-1', 'delta', { text: 'part-2' });
      const c3 = server.publishSessionFrame('s-1', 'event', { kind: 'assistant', text: 'part-1part-2' });
      assert.ok(c1 < c2 && c2 < c3);

      // Reconnect Client A and replay only frames after c1.
      const clientA2 = await connectDaemonClient(descriptor, 'tui');
      const replayed = await clientA2.request<{ latestCursor: number; frames: { cursor: number; payload: { text?: string } }[]; truncated: boolean }>(
        'session.replay',
        { sessionId: 's-1', afterCursor: c1 },
      );
      assert.equal(replayed.truncated, false);
      assert.equal(replayed.latestCursor, c3);
      assert.deepEqual(replayed.frames.map((f) => f.cursor), [c2, c3]);

      // Unknown / unparked requestId must be rejected (never fabricated).
      const unknownReply = await clientA2.request<{ settled: boolean; duplicate: boolean; notFound?: boolean; mayRemember: boolean }>(
        'approval.respond',
        { sessionId: 's-1', requestId: 'nonexistent-req', response: { decision: 'allow' } },
      );
      assert.equal(unknownReply.settled, false);
      assert.equal(unknownReply.notFound, true);
      assert.equal(unknownReply.mayRemember, false);

      // Park real pending approval and settle across two clients.
      server.parkPendingInteraction({ sessionId: 's-1', requestId: 'req-1', kind: 'approval', tool: 'exec' });
      const firstReply = await clientA2.request<{ settled: boolean; duplicate: boolean; mayRemember: boolean }>(
        'approval.respond',
        { sessionId: 's-1', requestId: 'req-1', source: 'controller', response: { decision: 'allow' } },
      );
      assert.deepEqual(firstReply, { settled: true, duplicate: false, mayRemember: true });

      // Client B duplicate response is safely rejected without mutating outcome.
      const duplicateReply = await clientB.request<{ settled: boolean; duplicate: boolean; mayRemember: boolean }>(
        'approval.respond',
        { sessionId: 's-1', requestId: 'req-1', source: 'human', response: { decision: 'deny' } },
      );
      assert.deepEqual(duplicateReply, { settled: false, duplicate: true, mayRemember: false });

      // Control client using control-runtime.json cannot escalate to `human` even when claiming `client: 'tui'`.
      server.parkPendingInteraction({ sessionId: 's-1', requestId: 'req-control-only', kind: 'approval', tool: 'exec' });
      const controlClient = await connectDaemonClient(controlDesc, 'tui', { token: controlDesc.controlToken });
      const controlReply = await controlClient.request<{ settled: boolean; duplicate: boolean; mayRemember: boolean }>(
        'approval.respond',
        { sessionId: 's-1', requestId: 'req-control-only', source: 'human', response: { decision: 'allow' } },
      );
      assert.deepEqual(controlReply, { settled: true, duplicate: false, mayRemember: false });
      controlClient.close();

      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.ok(notificationsB.some((n) => n.notify === 'approval.settled' && n.payload.requestId === 'req-1'));

      clientA2.close();
      clientB.close();
    } finally {
      await server.stop();
    }
  });
});
