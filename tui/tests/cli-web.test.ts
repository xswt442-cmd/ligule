import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

const CLI_PATH = resolve(import.meta.dirname, '..', 'dist', 'cli.js');

describe('CLI ligule web command', () => {
  it('prints URL JSON with autoOpened=false under SSH_CONNECTION and shuts down cleanly', async () => {
    const child = spawn(process.execPath, [CLI_PATH, 'web', '--port', '0', '--json'], {
      env: { ...process.env, SSH_CONNECTION: '10.0.0.1 12345 10.0.0.2 22' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const line = await new Promise<string>((resolveLine, rejectLine) => {
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill();
        rejectLine(new Error(`timed out waiting for ligule web output; stderr=${stderr}`));
      }, 10_000);
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
        const idx = stdout.indexOf('\n');
        if (idx !== -1) {
          clearTimeout(timer);
          resolveLine(stdout.slice(0, idx).trim());
        }
      });
      child.stderr.on('data', (chunk: string) => { stderr += chunk; });
      child.on('exit', (code) => {
        clearTimeout(timer);
        if (!stdout.includes('\n')) rejectLine(new Error(`ligule web exited early (${code}): ${stderr}`));
      });
    });

    try {
      const info = JSON.parse(line) as { url: string; authUrl: string; host: string; port: number; autoOpened: boolean };
      assert.equal(info.host, '127.0.0.1');
      assert.ok(info.port > 0);
      assert.equal(info.autoOpened, false);
      assert.ok(info.authUrl.includes('/auth?token='));

      const response = await fetch(info.authUrl, { redirect: 'manual' });
      assert.equal(response.status, 303);
      assert.equal(response.headers.get('location'), '/');
    } finally {
      child.kill();
      await new Promise<void>((done) => child.once('exit', () => done()));
    }
  });
});
