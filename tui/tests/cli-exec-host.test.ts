import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, it } from 'node:test';

const execFileAsync = promisify(execFile);
const CLI_PATH = resolve(import.meta.dirname, '..', 'dist', 'cli.js');
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('CLI exec-host commands', () => {
  it('lists local ExecHost as JSON', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ligule-cli-eh-home-'));
    tempDirs.push(home);
    const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, 'exec-host', 'list', '--json'], {
      env: { ...process.env, LIGULE_HOME: home },
    });
    const parsed = JSON.parse(stdout) as Array<{ handle: string; kind: string }>;
    assert.ok(Array.isArray(parsed));
    assert.equal(parsed.some((item) => item.handle === 'local' && item.kind === 'local'), true);
  });

  it('checks local ExecHost handshake and reports protocol 1.0', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ligule-cli-eh-check-'));
    tempDirs.push(home);
    const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, 'exec-host', 'check', 'local', '--json'], {
      env: { ...process.env, LIGULE_HOME: home },
    });
    const parsed = JSON.parse(stdout) as { handle: string; protocol: string; elapsedMs: number };
    assert.equal(parsed.handle, 'local');
    assert.equal(parsed.protocol, '1.0');
    assert.equal(typeof parsed.elapsedMs, 'number');
  });
});
