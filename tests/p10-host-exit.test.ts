import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openHostRuntimeStorage } from '../core/dist/host/runtime-storage.js';
import { workspaceIdentity } from '../core/dist/kernel/workspace.js';
import { scheduleMemoryExtraction } from '../core/dist/memory/extract.js';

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
    const cliPath = join(import.meta.dirname, '..', 'tui', 'dist', 'cli.js');
    const child = spawn(process.execPath, [cliPath, 'host'], {
      cwd: wsDir,
      env: { ...process.env, LIGULE_HOME: home },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const exited = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('ligule host did not exit promptly after stdin EOF'));
      }, 15_000);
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
