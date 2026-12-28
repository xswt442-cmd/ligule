import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const cliEntry = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');

test('ligule security scan --json exits non-zero on critical findings and zero on clean directories', async () => {
  const dirtyDir = mkdtempSync(join(tmpdir(), 'ligule-cli-sec-dirty-'));
  const cleanDir = mkdtempSync(join(tmpdir(), 'ligule-cli-sec-clean-'));
  const rawSecret = 'sk-test-99999999999999999999';

  try {
    writeFileSync(join(dirtyDir, 'bad.json'), JSON.stringify({ key: rawSecret }), 'utf8');
    writeFileSync(join(cleanDir, 'ok.md'), '# Clean\nNo secrets here.\n', 'utf8');

    const cleanRes = await execFileAsync(process.execPath, [
      cliEntry, 'security', 'scan', '--path', cleanDir, '--json',
    ]);
    const cleanJson = JSON.parse(cleanRes.stdout) as { ok: boolean; report: { blocked: boolean } };
    assert.equal(cleanJson.ok, true);
    assert.equal(cleanJson.report.blocked, false);

    let failed = false;
    try {
      await execFileAsync(process.execPath, [
        cliEntry, 'security', 'scan', '--path', dirtyDir, '--json',
      ]);
    } catch (err: unknown) {
      failed = true;
      const e = err as { code?: number; stdout?: string };
      assert.equal(e.code, 1);
      const parsed = JSON.parse(e.stdout ?? '{}') as { ok: boolean; report: { blocked: boolean; findings: { evidenceRedacted: string }[] } };
      assert.equal(parsed.ok, false);
      assert.equal(parsed.report.blocked, true);
      assert.equal(parsed.report.findings.some((f) => f.evidenceRedacted.includes(rawSecret)), false);
    }
    assert.equal(failed, true);
  } finally {
    rmSync(dirtyDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(cleanDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
