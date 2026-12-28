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

test('ligule eval-gate CLI records, activates initial baseline, runs paired evaluation, and lists audit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-cli-eval-gate-'));
  const env = { ...process.env, LIGULE_HOME: dir };

  try {
    const baseCfg = join(dir, 'base.json');
    const candCfg = join(dir, 'cand.json');
    writeFileSync(baseCfg, JSON.stringify({ prompt: 'base', deferThreshold: 10 }), 'utf8');
    writeFileSync(candCfg, JSON.stringify({ deferThreshold: 15, prompt: 'cand' }), 'utf8');

    const rBase = await execFileAsync(process.execPath, [
      cliEntry, 'eval-gate', 'record', '--config', baseCfg, '--label', 'base', '--evidence-ref', 'ev-0', '--json',
    ], { env });
    const baseHash = (JSON.parse(rBase.stdout) as { candidate: { contentHash: string } }).candidate.contentHash;

    // Global --config key=value must coexist with eval-gate record --config <path>.
    const rGlobalCfg = await execFileAsync(process.execPath, [
      cliEntry, '--config', 'model.temperature=0', 'eval-gate', 'record', '--config', candCfg, '--label', 'cand-g', '--evidence-ref', 'ev-g', '--json',
    ], { env });
    assert.equal((JSON.parse(rGlobalCfg.stdout) as { ok: boolean }).ok, true);

    const rCand = await execFileAsync(process.execPath, [
      cliEntry, 'eval-gate', 'record', '--config', candCfg, '--label', 'cand', '--evidence-ref', 'ev-1', '--json',
    ], { env });
    const candHash = (JSON.parse(rCand.stdout) as { candidate: { contentHash: string } }).candidate.contentHash;

    await execFileAsync(process.execPath, [
      cliEntry, 'eval-gate', 'activate-initial', baseHash, '--evidence-ref', 'init', '--json',
    ], { env });

    const measurementsPath = join(dir, 'measurements.json');
    writeFileSync(measurementsPath, JSON.stringify({
      format: 'recorded-v1',
      scores: {
        [baseHash]: { '1': 0.5, '2': 0.5 },
        [candHash]: { '1': 0.8, '2': 0.7 },
      },
      health: { [candHash]: true },
    }), 'utf8');

    const rRun = await execFileAsync(process.execPath, [
      cliEntry, 'eval-gate', 'run',
      '--candidate', candHash,
      '--baseline', baseHash,
      '--seed', '1',
      '--seed', '2',
      '--measurements', measurementsPath,
      '--evidence-ref', 'ev-run',
      '--min-samples', '2',
      '--min-mean-delta', '0.1',
      '--min-win-rate', '0.5',
      '--json',
    ], { env });
    const runJson = JSON.parse(rRun.stdout) as { result: { verdict: string } };
    assert.equal(runJson.result.verdict, 'promoted');

    const rAudit = await execFileAsync(process.execPath, [cliEntry, 'eval-gate', 'audit', '--json'], { env });
    const auditJson = JSON.parse(rAudit.stdout) as { audit: { action: string }[] };
    assert.ok(auditJson.audit.some((a) => a.action === 'promoted'));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
