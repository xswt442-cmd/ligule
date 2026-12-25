import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';

const cliPath = resolve(import.meta.dirname, '..', 'dist', 'cli.js');

test('ligule daemon start, status, and stop manage a real daemon process', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ligule-cli-daemon-'));
  const env = { ...process.env, LIGULE_HOME: home };

  const child = spawn(process.execPath, [cliPath, 'daemon', 'start', '--json'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  try {
    const startLine = await new Promise<string>((resolveLine, rejectLine) => {
      const rl = createInterface({ input: child.stdout });
      const timer = setTimeout(() => {
        rl.close();
        rejectLine(new Error(`daemon start timed out; stderr=${stderr}`));
      }, 10_000);
      rl.once('line', (line) => {
        clearTimeout(timer);
        rl.close();
        resolveLine(line);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        rl.close();
        rejectLine(new Error(`daemon exited early with code ${code}; stderr=${stderr}`));
      });
    });

    const started = JSON.parse(startLine) as {
      running: boolean;
      pid: number;
      endpoint: string;
      protocolVersion: number;
    };
    assert.equal(started.running, true);
    assert.equal(started.pid, child.pid);
    assert.equal(started.protocolVersion, 1);

    const statusRun = spawnSync(process.execPath, [cliPath, 'daemon', 'status', '--json'], {
      env,
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(statusRun.status, 0, statusRun.stderr);
    const status = JSON.parse(statusRun.stdout.trim()) as {
      running: boolean;
      pid: number;
      endpoint: string;
      protocolVersion: number;
    };
    assert.equal(status.running, true);
    assert.equal(status.pid, child.pid);
    assert.equal(status.endpoint, started.endpoint);
    assert.equal(status.protocolVersion, 1);

    const stopRun = spawnSync(process.execPath, [cliPath, 'daemon', 'stop', '--json'], {
      env,
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(stopRun.status, 0, stopRun.stderr);
    const stopped = JSON.parse(stopRun.stdout.trim()) as { stopped: boolean; pid: number };
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.pid, child.pid);

    await new Promise<void>((resolveExit) => {
      if (child.exitCode !== null) {
        resolveExit();
        return;
      }
      child.once('exit', () => resolveExit());
    });

    const afterStop = spawnSync(process.execPath, [cliPath, 'daemon', 'status', '--json'], {
      env,
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(afterStop.status, 1);
    const down = JSON.parse(afterStop.stdout.trim()) as { running: boolean };
    assert.equal(down.running, false);
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows may briefly retain a released pipe/lock handle during cleanup.
    }
  }
});
