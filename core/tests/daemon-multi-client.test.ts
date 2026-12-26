import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { connectDaemonClient, createDaemonServer } from '../dist/daemon/index.js';

test('daemon blocks same-chunk frames after failed handshake and isolates controlToken role', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-daemon-multi-'));
  const server = createDaemonServer({
    instanceId: `multi-${process.pid}-${Date.now()}`,
    descriptorPath: join(dir, 'runtime.json'),
    sqlitePath: join(dir, 'state.sqlite'),
    endpoint: process.platform === 'win32' ? undefined : join(dir, 'daemon.sock'),
  });
  const desc = await server.start();
  try {
    // Send failed handshake + piggybacked request in a single TCP/pipe write.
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

    // controlToken cannot impersonate human even when claiming client='tui'.
    const ctrl = await connectDaemonClient(desc, 'tui', { token: desc.controlToken });
    const reply = await ctrl.request<{ settled: boolean; mayRemember: boolean }>('approval.respond', {
      sessionId: 's-m',
      requestId: 'r-1',
      response: { decision: 'allow' },
    });
    assert.equal(reply.settled, true);
    assert.equal(reply.mayRemember, false);
    ctrl.close();
  } finally {
    await server.stop();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows NTFS */ }
  }
});
