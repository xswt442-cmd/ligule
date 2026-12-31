import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';

const CLI_PATH = resolve(import.meta.dirname, '..', 'dist', 'cli.js');

describe('CLI ligule web command', () => {
  it('prints URL JSON with autoOpened=false under SSH_CONNECTION and shuts down cleanly', async () => {
    const staticDir = mkdtempSync(join(tmpdir(), 'ligule-cli-web-'));
    let child: ReturnType<typeof spawn> | undefined;
    try {
      writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>ligule-web-test</title>', 'utf8');
      child = spawn(process.execPath, [CLI_PATH, 'web', '--port', '0', '--json', '--static-dir', staticDir], {
        env: { ...process.env, SSH_CONNECTION: '10.0.0.1 12345 10.0.0.2 22' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      const line = await new Promise<string>((resolveLine, rejectLine) => {
        const proc = child!;
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
          proc.kill();
          rejectLine(new Error(`timed out waiting for ligule web output; stderr=${stderr}`));
        }, 20_000);
        proc.stdout!.setEncoding('utf8');
        proc.stderr!.setEncoding('utf8');
        proc.stdout!.on('data', (chunk: string) => {
          stdout += chunk;
          const idx = stdout.indexOf('\n');
          if (idx !== -1) {
            clearTimeout(timer);
            resolveLine(stdout.slice(0, idx).trim());
          }
        });
        proc.stderr!.on('data', (chunk: string) => { stderr += chunk; });
        proc.on('exit', (code) => {
          clearTimeout(timer);
          if (!stdout.includes('\n')) rejectLine(new Error(`ligule web exited early (${code}): ${stderr}`));
        });
      });

      const info = JSON.parse(line) as { url: string; authUrl: string; host: string; port: number; autoOpened: boolean };
      assert.equal(info.host, '127.0.0.1');
      assert.ok(info.port > 0);
      assert.equal(info.autoOpened, false);
      assert.ok(info.authUrl.includes('/auth?token='));

      const response = await fetch(info.authUrl, { redirect: 'manual' });
      assert.equal(response.status, 303);
      assert.equal(response.headers.get('location'), '/');
    } finally {
      if (child !== undefined && child.exitCode === null && child.signalCode === null) {
        const proc = child;
        proc.kill();
        await new Promise<void>((done) => {
          if (proc.exitCode !== null || proc.signalCode !== null) {
            done();
            return;
          }
          proc.once('exit', () => done());
        });
      }
      rmSync(staticDir, { recursive: true, force: true });
    }
  });
});
