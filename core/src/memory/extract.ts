/**
 * Phase 1 background memory extraction scheduled through `DurableEngine`.
 *
 * @experimental Introduced in v0.1.6; contract may evolve before v0.2.0.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { DurableEngine } from '../durable/engine.js';
import type { DurableTaskRecord } from '../durable/types.js';
import { KernelError } from '../errors.js';
import type { ModelProvider, ProviderEvent } from '../kernel/loop.js';
import type { SessionEvent } from '../session/event-types.js';
import { usageEvent } from '../session/usage.js';
import type { SqliteDatabase } from '../storage/sqlite.js';
import type { MemoryConfig } from './config.js';
import { redactMemoryText } from './redact.js';

export const MEMORY_EXTRACT_TASK_KIND = 'memory_extract';
const MAX_SUMMARY_BYTES = 16_000;
const MAX_RAW_MEMORY_BYTES = 16_000;
const MAX_SLUG_LENGTH = 96;
const MAX_EXCERPT_BYTES = 12_000;

export interface MemoryExtractionRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly workspaceIdentity: string;
  readonly status: 'succeeded' | 'succeeded_no_output' | 'failed';
  readonly rawMemory: string | null;
  readonly rolloutSummary: string | null;
  readonly slug: string | null;
  readonly scope: string;
  readonly attempt: number;
  readonly lastError: string | null;
  readonly sourceLastSeq: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastUsedAt: number | null;
  readonly usageCount: number;
}

export interface MemoryExtractionEligibilityInput {
  readonly config: MemoryConfig;
  readonly ephemeral?: boolean;
  readonly isOperationSession?: boolean;
  readonly isSubagent?: boolean;
  readonly events: readonly SessionEvent[];
  readonly lastExtractedSeq: number;
}

export function isEligibleForMemoryExtraction(input: MemoryExtractionEligibilityInput): {
  readonly eligible: boolean;
  readonly sourceLastSeq: number;
} {
  if (!input.config.enabled) return { eligible: false, sourceLastSeq: -1 };
  if (input.ephemeral === true || input.isOperationSession === true || input.isSubagent === true) {
    return { eligible: false, sourceLastSeq: -1 };
  }
  if (input.events.some((event) => event.kind === 'operationStarted' || event.kind === 'sideSessionOrigin')) {
    return { eligible: false, sourceLastSeq: -1 };
  }
  if (input.events.some((event) => {
    if (event.kind !== 'user' || typeof event.run !== 'object' || event.run === null) return false;
    const run = event.run as { parentage?: unknown };
    return run.parentage !== undefined && run.parentage !== null;
  })) {
    return { eligible: false, sourceLastSeq: -1 };
  }
  let latestCompletedTurnSeq = -1;
  for (const event of input.events) {
    if (event.kind === 'turn' && event.status === 'completed' && typeof event.seq === 'number') {
      latestCompletedTurnSeq = Math.max(latestCompletedTurnSeq, event.seq);
    }
  }
  if (latestCompletedTurnSeq <= input.lastExtractedSeq) {
    return { eligible: false, sourceLastSeq: latestCompletedTurnSeq };
  }
  return { eligible: true, sourceLastSeq: latestCompletedTurnSeq };
}

export function latestExtractedSeqFor(db: SqliteDatabase, sessionId: string): number {
  const row = db.prepare(`
    SELECT MAX(source_last_seq) AS maxSeq
    FROM memory_extractions
    WHERE session_id = ? AND status IN ('succeeded', 'succeeded_no_output');
  `).get(sessionId) as { maxSeq?: number | null } | undefined;
  return typeof row?.maxSeq === 'number' ? row.maxSeq : -1;
}

function requestIdOf(sessionId: string, sourceLastSeq: number): string {
  const digest = createHash('sha256').update(`${sessionId}:${sourceLastSeq}`).digest('hex').slice(0, 16);
  return `memory:extract:${digest}`;
}

export interface ScheduleMemoryExtractionInput {
  readonly durable: DurableEngine;
  readonly config: MemoryConfig;
  readonly sessionId: string;
  readonly workspaceIdentity: string;
  readonly sourceLastSeq: number;
}

/**
 * Schedule an idempotent Durable `memory_extract` task parked for `config.idleDelayMs`.
 */
export function scheduleMemoryExtraction(input: ScheduleMemoryExtractionInput): DurableTaskRecord | null {
  if (!input.config.enabled || input.sourceLastSeq < 0) return null;
  const requestId = requestIdOf(input.sessionId, input.sourceLastSeq);
  const checkpoint = {
    sessionId: input.sessionId,
    workspaceIdentity: input.workspaceIdentity,
    sourceLastSeq: input.sourceLastSeq,
  };
  const submitted = input.durable.submit({
    requestId,
    sessionId: input.sessionId,
    kind: MEMORY_EXTRACT_TASK_KIND,
    phase: 'waiting_idle',
    sideEffectClass: 'idempotent',
    maxAttempts: 3,
    checkpoint,
  });
  if (submitted.deduplicated) return submitted.task;
  const wakeAt = input.durable.clock.now() + input.config.idleDelayMs;
  return input.durable.sleepUntil(submitted.task.id, wakeAt, 'ready_to_extract', checkpoint);
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, MAX_SLUG_LENGTH);
  return cleaned === '' ? 'note' : cleaned;
}

function buildRolloutExcerpt(events: readonly SessionEvent[]): string {
  const lines: string[] = [];
  for (const event of events) {
    if (event.kind === 'user' && typeof event.text === 'string') {
      lines.push(`user: ${event.text.slice(0, 1000)}`);
    } else if (event.kind === 'assistant') {
      const text = typeof event.text === 'string' ? event.text.slice(0, 1000) : '';
      const calls = Array.isArray(event.toolCalls)
        ? event.toolCalls
          .map((call) => (typeof call === 'object' && call !== null ? String((call as { name?: unknown }).name ?? '') : ''))
          .filter(Boolean)
        : [];
      if (text !== '' || calls.length > 0) {
        lines.push(`assistant: ${text}${calls.length > 0 ? ` [tools: ${calls.join(', ')}]` : ''}`);
      }
    } else if (event.kind === 'tool' && typeof event.tool === 'string') {
      const result = event.result as { failed?: boolean; code?: unknown } | undefined;
      lines.push(`tool ${event.tool}: ${result?.failed === true ? `failed(${String(result.code ?? 'error')})` : 'ok'}`);
    }
  }
  const joined = lines.join('\n');
  const bytes = Buffer.from(joined, 'utf8');
  if (bytes.length <= MAX_EXCERPT_BYTES) return joined;
  let start = bytes.length - MAX_EXCERPT_BYTES;
  // Advance past any UTF-8 continuation bytes so slicing never yields a leading replacement character.
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start).toString('utf8');
}

interface ParsedExtraction {
  readonly status: 'memory' | 'no_output';
  readonly rawMemory?: string;
  readonly rolloutSummary?: string;
  readonly slug?: string;
  readonly scope: 'workspace' | 'global';
}

function parseExtractionJson(raw: string): ParsedExtraction {
  let text = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(text);
  if (fenced !== null) text = (fenced[1] ?? '').trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new KernelError('memory_extraction_invalid', { detail: 'extraction output is not valid JSON' });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new KernelError('memory_extraction_invalid', { detail: 'extraction output must be a JSON object' });
  }
  const record = parsed as Record<string, unknown>;
  if (record.status !== 'memory' && record.status !== 'no_output') {
    throw new KernelError('memory_extraction_invalid', { detail: 'status must be "memory" or "no_output"' });
  }
  const scope = record.scope === undefined ? 'workspace' : record.scope;
  if (scope !== 'workspace' && scope !== 'global') {
    throw new KernelError('memory_extraction_invalid', { detail: 'scope must be "workspace" or "global"' });
  }
  if (record.status === 'no_output') {
    return { status: 'no_output', scope };
  }
  if (typeof record.rawMemory !== 'string' || record.rawMemory.trim() === '' || Buffer.byteLength(record.rawMemory, 'utf8') > MAX_RAW_MEMORY_BYTES) {
    throw new KernelError('memory_extraction_invalid', { detail: 'rawMemory must be non-empty bounded text' });
  }
  if (typeof record.rolloutSummary !== 'string' || record.rolloutSummary.trim() === '' || Buffer.byteLength(record.rolloutSummary, 'utf8') > MAX_SUMMARY_BYTES) {
    throw new KernelError('memory_extraction_invalid', { detail: 'rolloutSummary must be non-empty bounded text' });
  }
  const slug = typeof record.slug === 'string' && record.slug.trim() !== '' ? sanitizeSlug(record.slug) : 'session-note';
  return {
    status: 'memory',
    rawMemory: record.rawMemory.trim(),
    rolloutSummary: record.rolloutSummary.trim(),
    slug,
    scope,
  };
}

const EXTRACT_SYSTEM_PROMPT = [
  'Extract reusable, factual long-term engineering memory from the completed session summary.',
  'Never include secrets, API keys, passwords, tokens, or transient chatter.',
  'Reply with exactly one JSON object matching:',
  '{"status":"memory","rawMemory":"...","rolloutSummary":"...","slug":"short-kebab-slug","scope":"workspace"|"global"}',
  'or {"status":"no_output","scope":"workspace"} if nothing durable is worth saving.',
].join('\n');

export interface RunMemoryExtractionInput {
  readonly task: DurableTaskRecord;
  readonly durable: DurableEngine;
  readonly sqlite: SqliteDatabase;
  readonly config: MemoryConfig;
  readonly provider: ModelProvider;
  readonly events: readonly SessionEvent[];
  readonly isSessionActive: (sessionId: string) => boolean;
  readonly onUsage?: (event: NonNullable<ReturnType<typeof usageEvent>>) => void | Promise<void>;
  readonly onUsageError?: (error: unknown) => void;
  readonly signal?: AbortSignal;
}

export async function runMemoryExtractionTask(input: RunMemoryExtractionInput): Promise<
  | { readonly status: 'deferred' }
  | { readonly status: 'succeeded' | 'succeeded_no_output'; readonly extractionId: string }
  | { readonly status: 'retrying' | 'failed'; readonly error: string }
> {
  const checkpoint = (typeof input.task.checkpoint === 'object' && input.task.checkpoint !== null
    ? input.task.checkpoint
    : {}) as { sessionId?: string; workspaceIdentity?: string; sourceLastSeq?: number };
  const sessionId = checkpoint.sessionId ?? input.task.ownerSessionId;
  const workspaceIdentity = checkpoint.workspaceIdentity ?? 'global';
  const sourceLastSeq = typeof checkpoint.sourceLastSeq === 'number' ? checkpoint.sourceLastSeq : -1;

  if (input.isSessionActive(sessionId)) {
    const wakeAt = input.durable.clock.now() + input.config.idleDelayMs;
    input.durable.sleepUntil(input.task.id, wakeAt, 'ready_to_extract', checkpoint, { expectedStatus: 'pending' });
    return { status: 'deferred' };
  }

  const started = input.durable.start(input.task.id);
  const fence = { ownerId: started.ownerId, attempt: started.attempt };
  const now = input.durable.clock.now();
  const slicedEvents = sourceLastSeq >= 0
    ? input.events.filter((event) => typeof event.seq !== 'number' || event.seq <= sourceLastSeq)
    : input.events;
  const completedTurnAtWatermark = sourceLastSeq < 0
    || slicedEvents.some((event) => event.kind === 'turn' && event.seq === sourceLastSeq);
  if (!completedTurnAtWatermark) {
    const extractionId = input.sqlite.transaction((tx) => {
      const existing = tx.prepare('SELECT id FROM memory_extractions WHERE task_id = ?;').get(started.id) as { id?: string } | undefined;
      if (typeof existing?.id === 'string') {
        input.durable.complete(started.id, { value: { extractionId: existing.id, status: 'succeeded_no_output' } }, fence);
        return existing.id;
      }
      const id = randomUUID();
      tx.prepare(`
        INSERT INTO memory_extractions (
          id, session_id, workspace_identity, status, raw_memory, rollout_summary, slug, scope,
          attempt, last_error, source_last_seq, task_id, created_at, updated_at
        ) VALUES (?, ?, ?, 'succeeded_no_output', NULL, NULL, NULL, ?, ?, NULL, ?, ?, ?, ?);
      `).run(id, sessionId, workspaceIdentity, workspaceIdentity, started.attempt, sourceLastSeq, started.id, now, now);
      input.durable.complete(started.id, { value: { extractionId: id, status: 'succeeded_no_output' } }, fence);
      return id;
    });
    return { status: 'succeeded_no_output', extractionId };
  }
  const excerpt = buildRolloutExcerpt(slicedEvents);
  const request = {
    system: EXTRACT_SYSTEM_PROMPT,
    tools: [],
    messages: [{ role: 'user' as const, text: excerpt }],
  };
  const collected: ProviderEvent[] = [];
  let finish: Extract<ProviderEvent, { type: 'finish' }> | undefined;
  let usageToReport: ReturnType<typeof usageEvent> = null;
  const emitUsageSafely = async (usage: ReturnType<typeof usageEvent>): Promise<void> => {
    if (usage === null || input.onUsage === undefined) return;
    try {
      await input.onUsage(usage);
    } catch (usageError) {
      // Usage reporting runs only after Durable state has settled so a sink error cannot stall the task in `running`.
      input.onUsageError?.(usageError);
    }
  };
  try {
    let text = '';
    for await (const event of input.provider.stream(request, input.signal === undefined ? undefined : { signal: input.signal })) {
      collected.push(event);
      if (event.type === 'text') text += event.text;
      if (event.type === 'tool-call') {
        throw new KernelError('provider_tool_call_invalid', { detail: 'memory extraction cannot call tools' });
      }
      if (event.type === 'finish') finish = event;
    }
    usageToReport = usageEvent(request, collected, 'memory', { unknownWhenUnreported: true, source: 'summary' });
    if (finish === undefined) {
      throw new KernelError('provider_stream_incomplete', { detail: 'memory extraction stream ended without finish' });
    }
    if (finish.reason === 'length' || finish.reason === 'max_tokens') {
      throw new KernelError('provider_output_exhausted', { detail: 'memory extraction output was truncated' });
    }
    if (finish.reason !== 'stop') {
      throw new KernelError('provider_finish_reason_invalid', { detail: `unexpected finish reason: ${finish.reason}` });
    }

    const parsed = parseExtractionJson(text);
    const scope = parsed.scope === 'global' ? 'global' : workspaceIdentity;
    if (parsed.status === 'no_output') {
      const extractionId = input.sqlite.transaction((tx) => {
        const existing = tx.prepare('SELECT id FROM memory_extractions WHERE task_id = ?;').get(started.id) as { id?: string } | undefined;
        if (typeof existing?.id === 'string') {
          input.durable.complete(started.id, { value: { extractionId: existing.id, status: 'succeeded_no_output' } }, fence);
          return existing.id;
        }
        const id = randomUUID();
        tx.prepare(`
          INSERT INTO memory_extractions (
            id, session_id, workspace_identity, status, raw_memory, rollout_summary, slug, scope,
            attempt, last_error, source_last_seq, task_id, created_at, updated_at
          ) VALUES (?, ?, ?, 'succeeded_no_output', NULL, NULL, NULL, ?, ?, NULL, ?, ?, ?, ?);
        `).run(id, sessionId, workspaceIdentity, scope, started.attempt, sourceLastSeq, started.id, now, now);
        input.durable.complete(started.id, { value: { extractionId: id, status: 'succeeded_no_output' } }, fence);
        return id;
      });
      await emitUsageSafely(usageToReport);
      return { status: 'succeeded_no_output', extractionId };
    }

    const safeRawMemory = redactMemoryText(parsed.rawMemory ?? '').text;
    const safeRolloutSummary = redactMemoryText(parsed.rolloutSummary ?? '').text;
    const safeSlug = sanitizeSlug(redactMemoryText(parsed.slug ?? 'session-note').text);
    const extractionId = input.sqlite.transaction((tx) => {
      const existing = tx.prepare('SELECT id FROM memory_extractions WHERE task_id = ?;').get(started.id) as { id?: string } | undefined;
      if (typeof existing?.id === 'string') {
        input.durable.complete(started.id, { value: { extractionId: existing.id, status: 'succeeded' } }, fence);
        return existing.id;
      }
      const id = randomUUID();
      tx.prepare(`
        INSERT INTO memory_extractions (
          id, session_id, workspace_identity, status, raw_memory, rollout_summary, slug, scope,
          attempt, last_error, source_last_seq, task_id, created_at, updated_at
        ) VALUES (?, ?, ?, 'succeeded', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?);
      `).run(id, sessionId, workspaceIdentity, safeRawMemory, safeRolloutSummary, safeSlug, scope, started.attempt, sourceLastSeq, started.id, now, now);
      input.durable.complete(started.id, { value: { extractionId: id, status: 'succeeded' } }, fence);
      return id;
    });
    await emitUsageSafely(usageToReport);
    return { status: 'succeeded', extractionId };
  } catch (error) {
    if ((error as { code?: string })?.code === 'durable_task_lease_lost') {
      throw error;
    }
    usageToReport = usageEvent(request, collected, 'memory', { unknownWhenUnreported: true, source: 'summary' });
    const rawMessage = error instanceof Error ? error.message : String(error);
    const message = redactMemoryText(rawMessage).text.slice(0, 500);
    const failedId = randomUUID();
    if (started.attempt < started.maxAttempts) {
      const backoffMs = Math.min(300_000, 1_000 * 2 ** started.attempt);
      input.sqlite.transaction((tx) => {
        tx.prepare(`
          INSERT INTO memory_extractions (
            id, session_id, workspace_identity, status, raw_memory, rollout_summary, slug, scope,
            attempt, last_error, source_last_seq, created_at, updated_at
          ) VALUES (?, ?, ?, 'failed', NULL, NULL, NULL, ?, ?, ?, ?, ?, ?);
        `).run(failedId, sessionId, workspaceIdentity, workspaceIdentity, started.attempt, message, sourceLastSeq, now, now);
        input.durable.sleepUntil(started.id, now + backoffMs, 'ready_to_extract', checkpoint, fence);
      });
      await emitUsageSafely(usageToReport);
      return { status: 'retrying', error: message };
    }
    input.sqlite.transaction((tx) => {
      tx.prepare(`
        INSERT INTO memory_extractions (
          id, session_id, workspace_identity, status, raw_memory, rollout_summary, slug, scope,
          attempt, last_error, source_last_seq, created_at, updated_at
        ) VALUES (?, ?, ?, 'failed', NULL, NULL, NULL, ?, ?, ?, ?, ?, ?);
      `).run(failedId, sessionId, workspaceIdentity, workspaceIdentity, started.attempt, message, sourceLastSeq, now, now);
      input.durable.fail(started.id, { code: 'memory_extract_failed', detail: message }, fence);
    });
    await emitUsageSafely(usageToReport);
    return { status: 'failed', error: message };
  }
}

interface RawExtractionRow {
  id: string;
  session_id: string;
  workspace_identity: string;
  status: 'succeeded' | 'succeeded_no_output' | 'failed';
  raw_memory: string | null;
  rollout_summary: string | null;
  slug: string | null;
  scope: string;
  attempt: number;
  last_error: string | null;
  source_last_seq: number;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
  usage_count: number;
}

export function queryMemoryExtractions(
  db: SqliteDatabase,
  options: { readonly workspaceIdentity?: string; readonly limit?: number } = {},
): MemoryExtractionRecord[] {
  const safeLimit = Math.max(1, Math.min(Math.floor(options.limit ?? 50), 200));
  const rows = options.workspaceIdentity !== undefined
    ? db.prepare(`
        SELECT * FROM memory_extractions
        WHERE workspace_identity = ?
        ORDER BY updated_at DESC, rowid DESC
        LIMIT ?;
      `).all(options.workspaceIdentity, safeLimit)
    : db.prepare(`
        SELECT * FROM memory_extractions
        ORDER BY updated_at DESC, rowid DESC
        LIMIT ?;
      `).all(safeLimit);
  return (rows as unknown as RawExtractionRow[]).map((row) => ({
    id: row.id,
    sessionId: row.session_id,
    workspaceIdentity: row.workspace_identity,
    status: row.status,
    rawMemory: row.raw_memory,
    rolloutSummary: row.rollout_summary,
    slug: row.slug,
    scope: row.scope,
    attempt: row.attempt,
    lastError: row.last_error,
    sourceLastSeq: row.source_last_seq,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at,
    usageCount: row.usage_count,
  }));
}
