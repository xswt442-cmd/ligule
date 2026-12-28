import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { promisify } from 'node:util';
import { createDaemonServer } from '../../core/dist/daemon/server.js';

const execFileAsync = promisify(execFile);
const cliEntry = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');

test('ligule im status queries running daemon when available and falls back to sqlite otherwise', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ligule-cli-im-status-'));
  const prevHome = process.env.LIGULE_HOME;
  process.env.LIGULE_HOME = home;
  const env = { ...process.env, LIGULE_HOME: home };

  try {
    // 1. Without daemon -> reads sqlite directly
    const offline = await execFileAsync(process.execPath, [cliEntry, 'im', 'status', '--json'], { env });
    const offlineJson = JSON.parse(offline.stdout) as { ok: boolean; source: string; status: { allowlistChats: number } };
    assert.equal(offlineJson.ok, true);
    assert.equal(offlineJson.source, 'sqlite');
    assert.equal(offlineJson.status.allowlistChats, 0);

    // 2. With running daemon configured with allowlist -> queries live daemon RPC
    const daemon = createDaemonServer({
      im: {
        allowlist: {
          allowedChatIds: ['oc_live_1', 'oc_live_2'],
          allowedSenderIds: ['ou_live_1'],
        },
      },
    });
    await daemon.start();
    try {
      const online = await execFileAsync(process.execPath, [cliEntry, 'im', 'status', '--json'], { env });
      const onlineJson = JSON.parse(online.stdout) as {
        ok: boolean;
        source: string;
        status: { allowlistChats: number; allowlistSenders: number };
      };
      assert.equal(onlineJson.ok, true);
      assert.equal(onlineJson.source, 'daemon');
      assert.equal(onlineJson.status.allowlistChats, 2);
      assert.equal(onlineJson.status.allowlistSenders, 1);
    } finally {
      await daemon.stop();
    }

    // 3. Corrupt control-runtime.json must surface an error instead of silently falling back to sqlite
    const daemonDir = join(home, 'daemon');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(daemonDir, { recursive: true });
    writeFileSync(join(daemonDir, 'control-runtime.json'), '{not-valid-json', 'utf8');
    await assert.rejects(
      () => execFileAsync(process.execPath, [cliEntry, 'im', 'status', '--json'], { env }),
    );
  } finally {
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
