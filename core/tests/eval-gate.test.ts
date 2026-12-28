import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';
import {
  activateInitialBaseline,
  candidateHashOf,
  getActiveCandidate,
  listAudit,
  recordCandidate,
  runPairedEvaluation,
} from '../dist/eval-gate.js';

test('eval-gate canonical hashes, append-only SQLite triggers, atomic promotion, and health rollback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-eval-gate-'));
  const db = openSqliteDatabase({ path: join(dir, 'state.sqlite') });
  applyMigrations(db, CORE_SCHEMA_MIGRATIONS);

  try {
    // 1. Canonical hash ignores object key order
    const h1 = candidateHashOf({ b: 2, a: { z: 1, y: 2 } });
    const h2 = candidateHashOf({ a: { y: 2, z: 1 }, b: 2 });
    assert.equal(h1, h2);

    const base = recordCandidate(db, {
      label: 'baseline',
      config: { deferThreshold: 10, prompt: 'v1' },
      now: 1000,
    });
    const candGood = recordCandidate(db, {
      label: 'cand-good',
      config: { deferThreshold: 20, prompt: 'v2' },
      now: 1001,
    });
    const candBadHealth = recordCandidate(db, {
      label: 'cand-bad-health',
      config: { deferThreshold: 30, prompt: 'v3' },
      now: 1002,
    });

    activateInitialBaseline(db, { candidateHash: base.contentHash, evidenceRef: 'init', now: 1003 });
    assert.equal(getActiveCandidate(db)?.candidateId, base.id);

    // 2. Promotion when all thresholds pass
    const promoted = runPairedEvaluation(db, {
      candidateHash: candGood.contentHash,
      baselineHash: base.contentHash,
      seeds: [1, 2, 3],
      measurements: {
        format: 'recorded-v1',
        scores: {
          [base.contentHash]: { '1': 0.5, '2': 0.6, '3': 0.5 },
          [candGood.contentHash]: { '1': 0.7, '2': 0.8, '3': 0.7 },
        },
        health: { [candGood.contentHash]: true },
      },
      minSamples: 3,
      minMeanDelta: 0.1,
      minWinRate: 0.66,
      evidenceRef: 'ev-promote',
      now: 2000,
    });
    assert.equal(promoted.verdict, 'promoted');
    assert.equal(getActiveCandidate(db)?.candidateId, candGood.id);

    // 4. Health failure triggers rolled_back and preserves the current healthy active pointer (candGood)
    const rolledBack = runPairedEvaluation(db, {
      candidateHash: candBadHealth.contentHash,
      baselineHash: candGood.contentHash,
      seeds: [1, 2, 3],
      measurements: {
        format: 'recorded-v1',
        scores: {
          [candGood.contentHash]: { '1': 0.5, '2': 0.6, '3': 0.5 },
          [candBadHealth.contentHash]: { '1': 0.9, '2': 0.9, '3': 0.9 },
        },
        health: { [candBadHealth.contentHash]: false },
      },
      minSamples: 3,
      minMeanDelta: 0.1,
      minWinRate: 0.66,
      evidenceRef: 'ev-rollback',
      now: 3000,
    });
    assert.equal(rolledBack.verdict, 'rolled_back');
    assert.equal(getActiveCandidate(db)?.candidateId, candGood.id);

    // 4b. NaN thresholds fail closed with eval_gate_threshold_invalid
    assert.throws(
      () => runPairedEvaluation(db, {
        candidateHash: candBadHealth.contentHash,
        baselineHash: candGood.contentHash,
        seeds: [1, 2, 3],
        measurements: {
          format: 'recorded-v1',
          scores: {
            [candGood.contentHash]: { '1': 0.5, '2': 0.6, '3': 0.5 },
            [candBadHealth.contentHash]: { '1': 0.1, '2': 0.1, '3': 0.1 },
          },
          health: { [candBadHealth.contentHash]: true },
        },
        minSamples: 3,
        minMeanDelta: Number.NaN,
        minWinRate: 0.5,
        now: 3001,
      }),
      (err: unknown) => (err as { code?: string }).code === 'eval_gate_threshold_invalid',
    );

    // 4c. Stale baselineHash that does not match active candidate is rejected
    assert.throws(
      () => runPairedEvaluation(db, {
        candidateHash: candBadHealth.contentHash,
        baselineHash: base.contentHash,
        seeds: [1, 2, 3],
        measurements: {
          format: 'recorded-v1',
          scores: {
            [base.contentHash]: { '1': 0.5, '2': 0.6, '3': 0.5 },
            [candBadHealth.contentHash]: { '1': 0.9, '2': 0.9, '3': 0.9 },
          },
          health: { [candBadHealth.contentHash]: false },
        },
        minSamples: 3,
        minMeanDelta: 0.1,
        minWinRate: 0.66,
        now: 3002,
      }),
      (err: unknown) => (err as { code?: string }).code === 'eval_gate_baseline_not_active',
    );

    const audit = listAudit(db);
    assert.ok(audit.some((a) => a.action === 'promoted'));
    assert.ok(audit.some((a) => a.action === 'rolled_back'));
    assert.ok(audit.some((a) => a.action === 'activated_initial'));

    // 5. Append-only triggers block UPDATE / DELETE on all 3 populated tables
    for (const table of ['harness_eval_candidates', 'harness_eval_runs', 'harness_eval_audit']) {
      assert.throws(() => db.prepare(`UPDATE ${table} SET id = 'tampered';`).run());
      assert.throws(() => db.prepare(`DELETE FROM ${table};`).run());
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
