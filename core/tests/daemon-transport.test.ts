import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  claimDaemonDescriptor,
  DAEMON_PROTOCOL_VERSION,
  generateDaemonToken,
  readDaemonDescriptor,
  releaseDaemonDescriptor,
  resolveDaemonEndpoint,
  validateDaemonHandshake,
  verifyDaemonToken,
} from '../dist/daemon/index.js';
import { KernelError } from '../dist/errors.js';

function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-daemon-transport-'));
  return fn(dir).finally(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
}

test('daemon token verification and handshake reject bad token or protocol version', () => {
  const token = generateDaemonToken();
  assert.equal(verifyDaemonToken(token, token), true);
  assert.equal(verifyDaemonToken(token, `${token.slice(0, -1)}x`), false);
  assert.equal(verifyDaemonToken(token, 'short'), false);

  const ok = validateDaemonHandshake(
    { kind: 'handshake', protocolVersion: DAEMON_PROTOCOL_VERSION, instanceId: 'i-1', token, client: 'cli' },
    { protocolVersion: DAEMON_PROTOCOL_VERSION, instanceId: 'i-1', token },
  );
  assert.equal(ok.ok, true);

  const badToken = validateDaemonHandshake(
    { kind: 'handshake', protocolVersion: DAEMON_PROTOCOL_VERSION, instanceId: 'i-1', token: 'wrong', client: 'cli' },
    { protocolVersion: DAEMON_PROTOCOL_VERSION, instanceId: 'i-1', token },
  );
  assert.equal(badToken.ok, false);
  assert.equal(badToken.error?.code, 'daemon_auth_failed');

  const badProto = validateDaemonHandshake(
    { kind: 'handshake', protocolVersion: 999, instanceId: 'i-1', token, client: 'cli' },
    { protocolVersion: DAEMON_PROTOCOL_VERSION, instanceId: 'i-1', token },
  );
  assert.equal(badProto.ok, false);
  assert.equal(badProto.error?.code, 'daemon_protocol_mismatch');
});

test('daemon descriptor enforces single active instance and cleans stale descriptors', async () => {
  await withTempDir(async (dir) => {
    const descPath = join(dir, 'runtime.json');
    const endpoint = resolveDaemonEndpoint('test-1', dir);
    if (process.platform === 'win32') {
      assert.ok(endpoint.startsWith('\\\\.\\pipe\\ligule-'));
    }

    // Write a stale descriptor pointing to an unlikely PID.
    writeFileSync(descPath, JSON.stringify({
      pid: 999999,
      endpoint,
      instanceId: 'stale',
      token: 'stale-token',
      controlToken: 'stale-control-token',
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      startedAt: '2026-01-01T00:00:00.000Z',
    }), 'utf8');

    const claimed = await claimDaemonDescriptor({
      pid: process.pid,
      endpoint,
      instanceId: 'live-1',
      token: generateDaemonToken(),
      controlToken: generateDaemonToken(),
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      startedAt: new Date().toISOString(),
    }, descPath);
    assert.equal(claimed.cleanedStale, true);

    // Another instance claiming while current PID is alive is rejected.
    const parentPid = process.ppid > 0 ? process.ppid : process.pid;
    if (parentPid !== process.pid) {
      await assert.rejects(
        () => claimDaemonDescriptor({
          pid: parentPid,
          endpoint,
          instanceId: 'conflict-2',
          token: generateDaemonToken(),
          controlToken: generateDaemonToken(),
          protocolVersion: DAEMON_PROTOCOL_VERSION,
          startedAt: new Date().toISOString(),
        }, descPath),
        (error: unknown) => error instanceof KernelError && error.code === 'daemon_already_running',
      );
    }

    await releaseDaemonDescriptor('live-1', descPath);
    assert.equal(await readDaemonDescriptor(descPath), undefined);
  });
});
