/**
 * Prefix-cache ledger and deterministic cache-miss attribution backed by SQLite `cache_ledger`.
 *
 * @experimental Introduced in v0.1.6; contract may evolve before v0.2.0.
 */
import { createHash, randomUUID } from 'node:crypto';
import { KernelError } from '../errors.js';
import { canonicalJson } from '../shared/guards.js';
import type { SqliteDatabase } from '../storage/sqlite.js';

export const CACHE_ATTRIBUTIONS = [
  'initial',
  'healthy',
  'model_changed',
  'prefix_changed',
  'tools_changed',
  'history_rewritten',
  'upstream_miss',
  'unreported',
] as const;

export type CacheAttribution = typeof CACHE_ATTRIBUTIONS[number];

export const CACHE_HEALTHY_THRESHOLD = 0.85;

export interface CacheLedgerEntryInput {
  readonly sessionId: string;
  readonly runId?: string | null;
  readonly seq?: number | null;
  readonly purpose: string;
  readonly provider: string;
  readonly model: string;
  readonly prefixHash: string;
  readonly toolsHash: string;
  readonly historyHeadHash: string;
  readonly historyPrefixHashes?: readonly string[];
  readonly inputTokens: number | null;
  readonly hitInputTokens: number | null;
  readonly missInputTokens: number | null;
  readonly creationInputTokens: number | null;
  readonly outputTokens: number | null;
  readonly createdAt?: number;
}

export interface CacheLedgerRow {
  readonly id: string;
  readonly sessionId: string;
  readonly runId: string | null;
  readonly seq: number | null;
  readonly purpose: string;
  readonly provider: string;
  readonly model: string;
  readonly prefixHash: string;
  readonly toolsHash: string;
  readonly historyHeadHash: string;
  readonly historyPrefixHashes?: readonly string[];
  readonly inputTokens: number | null;
  readonly hitInputTokens: number | null;
  readonly missInputTokens: number | null;
  readonly creationInputTokens: number | null;
  readonly outputTokens: number | null;
  readonly hitRate: number | null;
  readonly attribution: CacheAttribution;
  readonly createdAt: number;
}

export interface CacheHealthSummary {
  readonly totalRequests: number;
  readonly totalInputTokens: number;
  readonly totalHitInputTokens: number;
  readonly averageHitRate: number | null;
  readonly latestAttribution: CacheAttribution | null;
  readonly attributions: Readonly<Record<CacheAttribution, number>>;
}

function emptyAttributions(): Record<CacheAttribution, number> {
  return {
    initial: 0,
    healthy: 0,
    model_changed: 0,
    prefix_changed: 0,
    tools_changed: 0,
    history_rewritten: 0,
    upstream_miss: 0,
    unreported: 0,
  };
}

/** Hash the projected history prefix (optionally with compaction block signature) so non-leading folds or decompressions change the hash. */
export function historyHeadHashOf(messages: readonly unknown[], blockSignature?: string): string {
  const payload = blockSignature === undefined ? messages : { blockSignature, messages };
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

/** Hash each individual projected message for prefix-preservation checks across tail appends. */
export function historyMessageHashesOf(messages: readonly unknown[]): string[] {
  return messages.map((message) => createHash('sha256').update(canonicalJson(message)).digest('hex'));
}

export function computeHitRate(inputTokens: number | null, hitInputTokens: number | null): number | null {
  if (inputTokens === null || hitInputTokens === null || inputTokens <= 0) return null;
  const clamped = Math.max(0, Math.min(hitInputTokens, inputTokens));
  return Math.round((clamped / inputTokens) * 10000) / 10000;
}

export function classifyCacheAttribution(
  previous: Pick<CacheLedgerRow, 'provider' | 'model' | 'prefixHash' | 'toolsHash' | 'historyHeadHash' | 'hitRate'> | undefined,
  current: Pick<CacheLedgerEntryInput, 'provider' | 'model' | 'prefixHash' | 'toolsHash' | 'historyHeadHash' | 'inputTokens' | 'hitInputTokens'>,
): CacheAttribution {
  if (previous === undefined) return 'initial';
  if (previous.provider !== current.provider || previous.model !== current.model) return 'model_changed';
  if (previous.prefixHash !== current.prefixHash) return 'prefix_changed';
  if (previous.toolsHash !== current.toolsHash) return 'tools_changed';
  if (previous.historyHeadHash !== current.historyHeadHash) return 'history_rewritten';
  const hitRate = computeHitRate(current.inputTokens, current.hitInputTokens);
  if (hitRate === null) return 'unreported';
  if (hitRate >= CACHE_HEALTHY_THRESHOLD) return 'healthy';
  return 'upstream_miss';
}

interface RawLedgerRow {
  id: string;
  session_id: string;
  run_id: string | null;
  seq: number | null;
  purpose: string;
  provider: string;
  model: string;
  prefix_hash: string;
  tools_hash: string;
  history_head_hash: string;
  history_prefix_hashes_json?: string | null;
  input_tokens: number | null;
  hit_input_tokens: number | null;
  miss_input_tokens: number | null;
  creation_input_tokens: number | null;
  output_tokens: number | null;
  hit_rate: number | null;
  attribution: string;
  created_at: number;
}

function assertValidAttribution(value: string): CacheAttribution {
  if (!(CACHE_ATTRIBUTIONS as readonly string[]).includes(value)) {
    throw new KernelError('cache_ledger_invalid', { detail: `unknown cache attribution: ${value}` });
  }
  return value as CacheAttribution;
}

function parsePrefixHashes(raw: string | null | undefined): string[] | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.every((item) => typeof item === 'string') ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function toLedgerRow(raw: RawLedgerRow): CacheLedgerRow {
  const attribution = assertValidAttribution(raw.attribution);
  const historyPrefixHashes = parsePrefixHashes(raw.history_prefix_hashes_json);
  return {
    id: raw.id,
    sessionId: raw.session_id,
    runId: raw.run_id,
    seq: raw.seq,
    purpose: raw.purpose,
    provider: raw.provider,
    model: raw.model,
    prefixHash: raw.prefix_hash,
    toolsHash: raw.tools_hash,
    historyHeadHash: raw.history_head_hash,
    ...(historyPrefixHashes === undefined ? {} : { historyPrefixHashes }),
    inputTokens: raw.input_tokens,
    hitInputTokens: raw.hit_input_tokens,
    missInputTokens: raw.miss_input_tokens,
    creationInputTokens: raw.creation_input_tokens,
    outputTokens: raw.output_tokens,
    hitRate: raw.hit_rate,
    attribution,
    createdAt: raw.created_at,
  };
}

export function latestCacheLedgerEntry(db: SqliteDatabase, sessionId: string, purpose: string): CacheLedgerRow | undefined {
  const raw = db.prepare(`
    SELECT id, session_id, run_id, seq, purpose, provider, model,
           prefix_hash, tools_hash, history_head_hash, history_prefix_hashes_json,
           input_tokens, hit_input_tokens, miss_input_tokens, creation_input_tokens,
           output_tokens, hit_rate, attribution, created_at
    FROM cache_ledger
    WHERE session_id = ? AND purpose = ?
    ORDER BY created_at DESC, rowid DESC
    LIMIT 1;
  `).get(sessionId, purpose) as RawLedgerRow | undefined;
  return raw === undefined ? undefined : toLedgerRow(raw);
}

/**
 * Record one model request's cache fingerprint and usage metrics into SQLite `cache_ledger`.
 * Errors from SQLite propagate directly to the caller.
 */
export function recordCacheLedgerEntry(db: SqliteDatabase, entry: CacheLedgerEntryInput): CacheLedgerRow {
  const previous = latestCacheLedgerEntry(db, entry.sessionId, entry.purpose);
  const hitRate = computeHitRate(entry.inputTokens, entry.hitInputTokens);
  const attribution = classifyCacheAttribution(previous, entry);
  const row: CacheLedgerRow = {
    id: randomUUID(),
    sessionId: entry.sessionId,
    runId: entry.runId ?? null,
    seq: entry.seq ?? null,
    purpose: entry.purpose,
    provider: entry.provider,
    model: entry.model,
    prefixHash: entry.prefixHash,
    toolsHash: entry.toolsHash,
    historyHeadHash: entry.historyHeadHash,
    ...(entry.historyPrefixHashes === undefined ? {} : { historyPrefixHashes: entry.historyPrefixHashes }),
    inputTokens: entry.inputTokens,
    hitInputTokens: entry.hitInputTokens,
    missInputTokens: entry.missInputTokens,
    creationInputTokens: entry.creationInputTokens,
    outputTokens: entry.outputTokens,
    hitRate,
    attribution,
    createdAt: entry.createdAt ?? Date.now(),
  };

  db.prepare(`
    INSERT INTO cache_ledger (
      id, session_id, run_id, seq, purpose, provider, model,
      prefix_hash, tools_hash, history_head_hash, history_prefix_hashes_json,
      input_tokens, hit_input_tokens, miss_input_tokens, creation_input_tokens,
      output_tokens, hit_rate, attribution, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
  `).run(
    row.id,
    row.sessionId,
    row.runId,
    row.seq,
    row.purpose,
    row.provider,
    row.model,
    row.prefixHash,
    row.toolsHash,
    row.historyHeadHash,
    row.historyPrefixHashes === undefined ? null : JSON.stringify(row.historyPrefixHashes),
    row.inputTokens,
    row.hitInputTokens,
    row.missInputTokens,
    row.creationInputTokens,
    row.outputTokens,
    row.hitRate,
    row.attribution,
    row.createdAt,
  );
  return row;
}

export function queryCacheLedger(db: SqliteDatabase, sessionId: string, limit = 50): CacheLedgerRow[] {
  const safeLimit = Math.max(1, Math.min(Math.floor(limit), 500));
  const rows = db.prepare(`
    SELECT id, session_id, run_id, seq, purpose, provider, model,
           prefix_hash, tools_hash, history_head_hash, history_prefix_hashes_json,
           input_tokens, hit_input_tokens, miss_input_tokens, creation_input_tokens,
           output_tokens, hit_rate, attribution, created_at
    FROM cache_ledger
    WHERE session_id = ?
    ORDER BY created_at DESC, rowid DESC
    LIMIT ?;
  `).all(sessionId, safeLimit) as unknown as RawLedgerRow[];
  return rows.map(toLedgerRow);
}

export function summarizeCacheHealth(db: SqliteDatabase, sessionId: string): CacheHealthSummary {
  const rows = db.prepare(`
    SELECT input_tokens, hit_input_tokens, hit_rate, attribution
    FROM cache_ledger
    WHERE session_id = ?
    ORDER BY created_at ASC, rowid ASC;
  `).all(sessionId) as unknown as {
    input_tokens: number | null;
    hit_input_tokens: number | null;
    hit_rate: number | null;
    attribution: string;
  }[];
  return summarizeCacheRows(rows.map((row) => ({
    inputTokens: row.input_tokens,
    hitInputTokens: row.hit_input_tokens,
    hitRate: row.hit_rate,
    attribution: assertValidAttribution(row.attribution),
  })));
}

export function summarizeCacheRows(
  rows: readonly Pick<CacheLedgerRow, 'inputTokens' | 'hitInputTokens' | 'hitRate' | 'attribution'>[],
): CacheHealthSummary {
  let totalInputTokens = 0;
  let totalHitInputTokens = 0;
  let hitRateSum = 0;
  let hitRateCount = 0;
  const attributions = emptyAttributions();
  for (const row of rows) {
    attributions[row.attribution] += 1;
    if (row.inputTokens !== null) totalInputTokens += row.inputTokens;
    if (row.hitInputTokens !== null) totalHitInputTokens += row.hitInputTokens;
    if (row.hitRate !== null) {
      hitRateSum += row.hitRate;
      hitRateCount += 1;
    }
  }
  return {
    totalRequests: rows.length,
    totalInputTokens,
    totalHitInputTokens,
    averageHitRate: hitRateCount === 0 ? null : Math.round((hitRateSum / hitRateCount) * 10000) / 10000,
    latestAttribution: rows.length === 0 ? null : rows[rows.length - 1].attribution,
    attributions,
  };
}
