/**
 * @experimental Content-addressed candidate registry and append-only SQLite audit
 * for Ligule's harness eval-gate.
 */
import { createHash, randomUUID } from 'node:crypto';
import { KernelError } from '../errors.js';
import type { SqliteDatabase } from '../storage/sqlite.js';

export const DEFAULT_EVAL_SLOT = 'default';

export interface EvalCandidateRecord {
  readonly id: string;
  readonly contentHash: string;
  readonly label: string;
  readonly configJson: string;
  readonly createdAt: number;
}

export interface EvalAuditRecord {
  readonly id: string;
  readonly runId: string | null;
  readonly action: string;
  readonly fromCandidateId: string | null;
  readonly toCandidateId: string | null;
  readonly reason: string;
  readonly createdAt: number;
}

export interface EvalActiveRecord {
  readonly slot: string;
  readonly candidateId: string;
  readonly updatedAt: number;
}

function normalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => normalizeValue(item));
  const record = value as Record<string, unknown>;
  const sorted = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry !== undefined) {
      sorted[key] = normalizeValue(entry);
    }
  }
  return sorted;
}

/**
 * Deterministic canonical JSON representation with lexicographically sorted object keys.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalizeValue(value));
}

/**
 * Compute the immutable SHA-256 content hash for a candidate configuration object.
 */
export function candidateHashOf(config: unknown): string {
  return createHash('sha256').update(canonicalJson(config)).digest('hex');
}

interface RawCandidateRow {
  id: string;
  content_hash: string;
  label: string;
  config_json: string;
  created_at: number;
}

interface RawAuditRow {
  id: string;
  run_id: string | null;
  action: string;
  from_candidate_id: string | null;
  to_candidate_id: string | null;
  reason: string;
  created_at: number;
}

function candidateFromRow(row: RawCandidateRow): EvalCandidateRecord {
  return {
    id: row.id,
    contentHash: row.content_hash,
    label: row.label,
    configJson: row.config_json,
    createdAt: row.created_at,
  };
}

function auditFromRow(row: RawAuditRow): EvalAuditRecord {
  return {
    id: row.id,
    runId: row.run_id,
    action: row.action,
    fromCandidateId: row.from_candidate_id,
    toCandidateId: row.to_candidate_id,
    reason: row.reason,
    createdAt: row.created_at,
  };
}

/**
 * Register a candidate configuration by canonical SHA-256 content hash.
 * Existing identical hashes return the persisted record without mutating it.
 */
export function recordCandidate(
  db: SqliteDatabase,
  input: {
    readonly config: unknown;
    readonly label?: string;
    readonly traceRef?: string;
    readonly evidenceRef?: string;
    readonly now?: number;
  },
): EvalCandidateRecord {
  const configJson = canonicalJson(input.config);
  const contentHash = createHash('sha256').update(configJson).digest('hex');
  const label = (input.label ?? contentHash.slice(0, 12)).trim();
  const now = input.now ?? Date.now();

  return db.transaction((tx) => {
    const existing = tx.prepare('SELECT * FROM harness_eval_candidates WHERE content_hash = ?;')
      .get(contentHash) as unknown as RawCandidateRow | undefined;
    if (existing !== undefined) return candidateFromRow(existing);

    const id = `cand-${randomUUID()}`;
    tx.prepare(`
      INSERT INTO harness_eval_candidates (id, content_hash, label, config_json, created_at)
      VALUES (?, ?, ?, ?, ?);
    `).run(id, contentHash, label, configJson, now);

    const reasonParts = ['recorded'];
    if (input.traceRef) reasonParts.push(`trace=${input.traceRef}`);
    if (input.evidenceRef) reasonParts.push(`evidence=${input.evidenceRef}`);
    tx.prepare(`
      INSERT INTO harness_eval_audit (id, run_id, action, from_candidate_id, to_candidate_id, reason, created_at)
      VALUES (?, NULL, 'recorded', NULL, ?, ?, ?);
    `).run(`aud-${randomUUID()}`, id, reasonParts.join(' '), now);

    return { id, contentHash, label, configJson, createdAt: now };
  });
}

export function getCandidateByHash(db: SqliteDatabase, contentHash: string): EvalCandidateRecord | undefined {
  const row = db.prepare('SELECT * FROM harness_eval_candidates WHERE content_hash = ?;')
    .get(contentHash) as unknown as RawCandidateRow | undefined;
  return row ? candidateFromRow(row) : undefined;
}

export function getCandidateById(db: SqliteDatabase, id: string): EvalCandidateRecord | undefined {
  const row = db.prepare('SELECT * FROM harness_eval_candidates WHERE id = ?;')
    .get(id) as unknown as RawCandidateRow | undefined;
  return row ? candidateFromRow(row) : undefined;
}

export function getActiveCandidate(db: SqliteDatabase, slot = DEFAULT_EVAL_SLOT): EvalActiveRecord | undefined {
  const row = db.prepare('SELECT slot, candidate_id, updated_at FROM harness_eval_active WHERE slot = ?;')
    .get(slot) as unknown as { slot: string; candidate_id: string; updated_at: number } | undefined;
  if (!row) return undefined;
  return { slot: row.slot, candidateId: row.candidate_id, updatedAt: row.updated_at };
}

/**
 * Activate the initial baseline candidate pointer once when no active baseline exists.
 */
export function activateInitialBaseline(
  db: SqliteDatabase,
  input: {
    readonly candidateHash: string;
    readonly slot?: string;
    readonly evidenceRef?: string;
    readonly now?: number;
  },
): EvalActiveRecord {
  const slot = input.slot ?? DEFAULT_EVAL_SLOT;
  const now = input.now ?? Date.now();
  return db.transaction((tx) => {
    const existingActive = tx.prepare('SELECT candidate_id FROM harness_eval_active WHERE slot = ?;')
      .get(slot) as unknown as { candidate_id: string } | undefined;
    if (existingActive !== undefined) {
      throw new KernelError('eval_gate_baseline_already_active', { detail: slot });
    }
    const candidate = tx.prepare('SELECT * FROM harness_eval_candidates WHERE content_hash = ?;')
      .get(input.candidateHash) as unknown as RawCandidateRow | undefined;
    if (!candidate) {
      throw new KernelError('eval_gate_candidate_not_found', { detail: input.candidateHash });
    }
    tx.prepare(`
      INSERT INTO harness_eval_active (slot, candidate_id, updated_at)
      VALUES (?, ?, ?);
    `).run(slot, candidate.id, now);
    const reason = input.evidenceRef ? `activate_initial evidence=${input.evidenceRef}` : 'activate_initial';
    tx.prepare(`
      INSERT INTO harness_eval_audit (id, run_id, action, from_candidate_id, to_candidate_id, reason, created_at)
      VALUES (?, NULL, 'activated_initial', NULL, ?, ?, ?);
    `).run(`aud-${randomUUID()}`, candidate.id, reason, now);
    return { slot, candidateId: candidate.id, updatedAt: now };
  });
}

export function listAudit(db: SqliteDatabase, limit = 100): EvalAuditRecord[] {
  const rows = db.prepare('SELECT * FROM harness_eval_audit ORDER BY created_at DESC LIMIT ?;')
    .all(limit) as unknown as RawAuditRow[];
  return rows.map(auditFromRow);
}
