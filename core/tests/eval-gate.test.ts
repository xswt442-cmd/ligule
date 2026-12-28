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

    // 5. Append-only triggers block single-row UPDATE, DELETE, and INSERT OR REPLACE on all 3 populated tables
    for (const table of ['harness_eval_candidates', 'harness_eval_runs', 'harness_eval_audit']) {
      assert.throws(
        () => db.prepare(`UPDATE ${table} SET id = 'tampered' WHERE id = (SELECT id FROM ${table} LIMIT 1);`).run(),
        /append-only/i,
      );
      assert.throws(
        () => db.prepare(`DELETE FROM ${table} WHERE id = (SELECT id FROM ${table} LIMIT 1);`).run(),
        /append-only/i,
      );
    }
    const existingCand = db.prepare('SELECT id, content_hash, label, config_json, created_at FROM harness_eval_candidates LIMIT 1;').get() as {
      id: string; content_hash: string; label: string; config_json: string; created_at: number;
    };
    assert.throws(
      () => db.prepare('INSERT OR REPLACE INTO harness_eval_candidates (id, content_hash, label, config_json, created_at) VALUES (?, ?, ?, ?, ?);')
        .run(existingCand.id, existingCand.content_hash, 'overwritten', existingCand.config_json, existingCand.created_at),
      /append-only/i,
    );
    const existingRun = db.prepare('SELECT id, candidate_id, baseline_id, seed_set_json, sample_count, mean_delta, win_rate, health_ok, verdict, details_json, created_at FROM harness_eval_runs LIMIT 1;').get() as {
      id: string; candidate_id: string; baseline_id: string | null; seed_set_json: string; sample_count: number;
      mean_delta: number; win_rate: number; health_ok: number; verdict: string; details_json: string; created_at: number;
    };
    assert.throws(
      () => db.prepare('INSERT OR REPLACE INTO harness_eval_runs (id, candidate_id, baseline_id, seed_set_json, sample_count, mean_delta, win_rate, health_ok, verdict, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);')
        .run(existingRun.id, existingRun.candidate_id, existingRun.baseline_id, existingRun.seed_set_json, existingRun.sample_count, existingRun.mean_delta, existingRun.win_rate, existingRun.health_ok, existingRun.verdict, existingRun.details_json, existingRun.created_at),
      /append-only/i,
    );
    const existingAudit = db.prepare('SELECT id, run_id, action, from_candidate_id, to_candidate_id, reason, created_at FROM harness_eval_audit LIMIT 1;').get() as {
      id: string; run_id: string | null; action: string; from_candidate_id: string | null; to_candidate_id: string | null; reason: string; created_at: number;
    };
    assert.throws(
      () => db.prepare('INSERT OR REPLACE INTO harness_eval_audit (id, run_id, action, from_candidate_id, to_candidate_id, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?);')
        .run(existingAudit.id, existingAudit.run_id, 'overwritten', existingAudit.from_candidate_id, existingAudit.to_candidate_id, existingAudit.reason, existingAudit.created_at),
      /append-only/i,
    );

    // 6. __proto__ own property preserved in candidate canonicalization/hash
    const withProto = recordCandidate(db, {
      label: 'proto',
      config: JSON.parse('{"__proto__":{"x":1},"normal":1}'),
      now: 3003,
    });
    const withoutProto = recordCandidate(db, {
      label: 'plain',
      config: { normal: 1 },
      now: 3004,
    });
    assert.notEqual(withProto.contentHash, withoutProto.contentHash);
    assert.equal(withProto.configJson, '{"__proto__":{"x":1},"normal":1}');

    // 7. Large finite scores do not overflow cumulative sum into false promotion
    const bigCand = recordCandidate(db, { label: 'big', config: { big: true }, now: 3005 });
    const bigBase = recordCandidate(db, { label: 'big-base', config: { big: false }, now: 3006 });
    activateInitialBaseline(db, { slot: 'overflow-test', candidateHash: bigBase.contentHash, now: 3007 });
    const bigRes = runPairedEvaluation(db, {
      slot: 'overflow-test',
      candidateHash: bigCand.contentHash,
      baselineHash: bigBase.contentHash,
      seeds: [1, 2],
      measurements: {
        format: 'recorded-v1',
        scores: {
          [bigBase.contentHash]: { '1': 0, '2': 0 },
          [bigCand.contentHash]: { '1': 1e308, '2': 1e308 },
        },
        health: { [bigCand.contentHash]: true },
      },
      minSamples: 2,
      minMeanDelta: 1.5e308,
      minWinRate: 1,
      now: 3008,
    });
    assert.equal(bigRes.verdict, 'rejected');
    assert.equal(bigRes.meanDelta, 1e308);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
