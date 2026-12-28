/**
 * @experimental Deterministic paired evaluation runner (`recorded-v1`) with
 * atomic SQLite promotion and fail-closed rollback auditing.
 */
import { randomUUID } from 'node:crypto';
import { KernelError } from '../errors.js';
import type { SqliteDatabase } from '../storage/sqlite.js';
import { DEFAULT_EVAL_SLOT } from './registry.js';

export type EvalVerdict = 'promoted' | 'rejected' | 'rolled_back';

export interface RecordedMeasurements {
  readonly format: 'recorded-v1';
  readonly scores: Readonly<Record<string, Readonly<Record<string, number>>>>;
  readonly health: Readonly<Record<string, boolean>>;
}

export interface PairedEvaluationInput {
  readonly candidateHash: string;
  readonly baselineHash: string;
  readonly seeds: readonly number[];
  readonly measurements: RecordedMeasurements;
  readonly minSamples: number;
  readonly minMeanDelta: number;
  readonly minWinRate: number;
  readonly evidenceRef?: string;
  readonly slot?: string;
  readonly now?: number;
}

export interface PairedEvaluationResult {
  readonly runId: string;
  readonly candidateId: string;
  readonly baselineId: string;
  readonly candidateHash: string;
  readonly baselineHash: string;
  readonly sampleCount: number;
  readonly meanDelta: number;
  readonly winRate: number;
  readonly healthOk: boolean;
  readonly verdict: EvalVerdict;
  readonly activeCandidateId: string | null;
  readonly reason: string;
}

/**
 * Run a deterministic paired evaluation against `recorded-v1` measurements and
 * atomically promote the candidate, reject it, or record a rollback audit entry.
 */
export function runPairedEvaluation(
  db: SqliteDatabase,
  input: PairedEvaluationInput,
): PairedEvaluationResult {
  if (input.measurements.format !== 'recorded-v1') {
    throw new KernelError('eval_gate_format_unsupported', { detail: String(input.measurements.format) });
  }
  if (!Array.isArray(input.seeds) || input.seeds.length === 0) {
    throw new KernelError('eval_gate_seeds_required');
  }
  if (!Number.isSafeInteger(input.minSamples) || input.minSamples < 1) {
    throw new KernelError('eval_gate_threshold_invalid', { detail: 'minSamples must be a positive integer' });
  }
  if (typeof input.minMeanDelta !== 'number' || !Number.isFinite(input.minMeanDelta)) {
    throw new KernelError('eval_gate_threshold_invalid', { detail: 'minMeanDelta must be a finite number' });
  }
  if (typeof input.minWinRate !== 'number' || !Number.isFinite(input.minWinRate) || input.minWinRate < 0 || input.minWinRate > 1) {
    throw new KernelError('eval_gate_threshold_invalid', { detail: 'minWinRate must be a finite number in [0, 1]' });
  }
  const uniqueSeeds = [...new Set(input.seeds)];
  if (uniqueSeeds.length !== input.seeds.length) {
    throw new KernelError('eval_gate_seeds_duplicate');
  }

  const candScores = input.measurements.scores[input.candidateHash];
  const baseScores = input.measurements.scores[input.baselineHash];
  if (!candScores || !baseScores) {
    throw new KernelError('eval_gate_scores_missing');
  }
  const healthFlag = input.measurements.health[input.candidateHash];
  if (typeof healthFlag !== 'boolean') {
    throw new KernelError('eval_gate_health_missing', { detail: input.candidateHash });
  }

  let meanDelta = 0;
  let wins = 0;
  const perSeed: { seed: number; candidate: number; baseline: number; delta: number }[] = [];
  for (const seed of uniqueSeeds) {
    const key = String(seed);
    const c = candScores[key];
    const b = baseScores[key];
    if (typeof c !== 'number' || !Number.isFinite(c) || typeof b !== 'number' || !Number.isFinite(b)) {
      throw new KernelError('eval_gate_seed_score_missing', { detail: key });
    }
    const delta = c - b;
    if (!Number.isFinite(delta)) {
      throw new KernelError('eval_gate_score_overflow', { detail: key });
    }
    if (delta > 0) wins += 1;
    perSeed.push({ seed, candidate: c, baseline: b, delta });
    meanDelta += (delta - meanDelta) / perSeed.length;
  }

  const sampleCount = uniqueSeeds.length;
  const winRate = wins / sampleCount;
  if (!Number.isFinite(meanDelta) || !Number.isFinite(winRate)) {
    throw new KernelError('eval_gate_score_overflow');
  }
  const healthOk = healthFlag;

  let verdict: EvalVerdict;
  let reason: string;
  if (!healthOk) {
    verdict = 'rolled_back';
    reason = 'health_assertion_failed';
  } else if (sampleCount < input.minSamples) {
    verdict = 'rejected';
    reason = `insufficient_samples (${sampleCount} < ${input.minSamples})`;
  } else if (meanDelta < input.minMeanDelta) {
    verdict = 'rejected';
    reason = `mean_delta_below_threshold (${meanDelta.toFixed(6)} < ${input.minMeanDelta})`;
  } else if (winRate < input.minWinRate) {
    verdict = 'rejected';
    reason = `win_rate_below_threshold (${winRate.toFixed(6)} < ${input.minWinRate})`;
  } else {
    verdict = 'promoted';
    reason = 'all_thresholds_passed';
  }
  if (input.evidenceRef) reason = `${reason} evidence=${input.evidenceRef}`;

  const slot = input.slot ?? DEFAULT_EVAL_SLOT;
  const now = input.now ?? Date.now();
  const runId = `eval-${randomUUID()}`;

  return db.transaction((tx) => {
    const candidate = tx.prepare('SELECT id FROM harness_eval_candidates WHERE content_hash = ?;')
      .get(input.candidateHash) as unknown as { id: string } | undefined;
    const baseline = tx.prepare('SELECT id FROM harness_eval_candidates WHERE content_hash = ?;')
      .get(input.baselineHash) as unknown as { id: string } | undefined;
    if (!candidate) throw new KernelError('eval_gate_candidate_not_found', { detail: input.candidateHash });
    if (!baseline) throw new KernelError('eval_gate_baseline_not_found', { detail: input.baselineHash });

    const currentActive = tx.prepare('SELECT candidate_id FROM harness_eval_active WHERE slot = ?;')
      .get(slot) as unknown as { candidate_id: string } | undefined;
    const previousActiveId = currentActive?.candidate_id ?? null;
    if (previousActiveId !== null && previousActiveId !== baseline.id) {
      throw new KernelError('eval_gate_baseline_not_active', {
        detail: `baseline ${input.baselineHash} does not match active candidate`,
      });
    }

    tx.prepare(`
      INSERT INTO harness_eval_runs (
        id, candidate_id, baseline_id, seed_set_json, sample_count,
        mean_delta, win_rate, health_ok, verdict, details_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    `).run(
      runId,
      candidate.id,
      baseline.id,
      JSON.stringify(uniqueSeeds),
      sampleCount,
      meanDelta,
      winRate,
      healthOk ? 1 : 0,
      verdict,
      JSON.stringify({ perSeed, minSamples: input.minSamples, minMeanDelta: input.minMeanDelta, minWinRate: input.minWinRate }),
      now,
    );

    let nextActiveId = previousActiveId;
    if (verdict === 'promoted') {
      tx.prepare(`
        INSERT INTO harness_eval_active (slot, candidate_id, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(slot) DO UPDATE SET candidate_id = excluded.candidate_id, updated_at = excluded.updated_at;
      `).run(slot, candidate.id, now);
      nextActiveId = candidate.id;
    }

    tx.prepare(`
      INSERT INTO harness_eval_audit (id, run_id, action, from_candidate_id, to_candidate_id, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?);
    `).run(
      `aud-${randomUUID()}`,
      runId,
      verdict,
      previousActiveId,
      verdict === 'promoted' ? candidate.id : nextActiveId,
      reason,
      now,
    );

    return {
      runId,
      candidateId: candidate.id,
      baselineId: baseline.id,
      candidateHash: input.candidateHash,
      baselineHash: input.baselineHash,
      sampleCount,
      meanDelta,
      winRate,
      healthOk,
      verdict,
      activeCandidateId: nextActiveId,
      reason,
    };
  });
}
