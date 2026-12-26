/**
 * Production implementation of `MEMORY_SERVICE` backed by SQLite and `DurableEngine`.
 *
 * @experimental Introduced in v0.1.6; contract may evolve before v0.2.0.
 */
import { randomUUID } from 'node:crypto';
import type { DurableEngine } from '../durable/engine.js';
import type { DurableTaskRecord } from '../durable/types.js';
import { KernelError } from '../errors.js';
import type { ModelProvider } from '../kernel/loop.js';
import type { MemoryEntry, MemoryService } from '../runtime/seams.js';
import type { SessionEvent } from '../session/event-types.js';
import type { usageEvent } from '../session/usage.js';
import type { SqliteDatabase } from '../storage/sqlite.js';
import { DEFAULT_MEMORY_CONFIG, type MemoryConfig } from './config.js';
import {
  isEligibleForMemoryExtraction,
  latestExtractedSeqFor,
  MEMORY_EXTRACT_TASK_KIND,
  queryMemoryExtractions,
  runMemoryExtractionTask,
  scheduleMemoryExtraction,
  type MemoryExtractionRecord,
} from './extract.js';
import { redactMemoryText } from './redact.js';

export interface MemoryServiceOptions {
  readonly config?: MemoryConfig;
  readonly sqlite?: SqliteDatabase;
  readonly durable?: DurableEngine;
  readonly resolveProvider?: () => ModelProvider;
}

export interface ExtendedMemoryService extends MemoryService {
  readonly config: MemoryConfig;
  scheduleExtraction(input: {
    readonly sessionId: string;
    readonly workspaceIdentity: string;
    readonly events: readonly SessionEvent[];
    readonly ephemeral?: boolean;
    readonly isOperationSession?: boolean;
    readonly isSubagent?: boolean;
  }): DurableTaskRecord | null;
  runDueExtractions(input: {
    readonly readEvents: (sessionId: string) => Promise<readonly SessionEvent[]>;
    readonly isSessionActive: (sessionId: string) => boolean;
    readonly onUsage?: (sessionId: string, event: NonNullable<ReturnType<typeof usageEvent>>) => void | Promise<void>;
  }): Promise<number>;
  queryExtractions(options?: { readonly workspaceIdentity?: string; readonly limit?: number }): MemoryExtractionRecord[];
}

export function createMemoryService(options: MemoryServiceOptions = {}): ExtendedMemoryService {
  const config = options.config ?? DEFAULT_MEMORY_CONFIG;
  const sqlite = options.sqlite;
  const durable = options.durable;

  if (!config.enabled || sqlite === undefined) {
    return Object.freeze({
      enabled: false,
      config,
      async read() {
        return Object.freeze([]);
      },
      async write() {
        throw new KernelError('runtime_memory_disabled');
      },
      async remove() {
        throw new KernelError('runtime_memory_disabled');
      },
      scheduleExtraction() {
        return null;
      },
      async runDueExtractions() {
        return 0;
      },
      queryExtractions() {
        return [];
      },
    });
  }

  const service: ExtendedMemoryService = {
    enabled: true,
    config,
    async read(scope: string, query?: string): Promise<readonly MemoryEntry[]> {
      const normalized = typeof query === 'string' ? query.trim().toLowerCase() : '';
      const rows = sqlite.prepare(`
        SELECT slug, body, scope, updated_at
        FROM memory_items
        WHERE scope = ? OR scope = 'global'
        ORDER BY pinned DESC, usage_count DESC, last_used_at DESC, updated_at DESC;
      `).all(scope) as unknown as { slug: string; body: string; scope: string; updated_at: number }[];
      const filtered = normalized === ''
        ? rows
        : rows.filter((row) => row.slug.toLowerCase().includes(normalized) || row.body.toLowerCase().includes(normalized));
      return Object.freeze(filtered.map((row) => ({
        key: row.slug,
        value: row.body,
        scope: row.scope,
        updatedAt: new Date(row.updated_at).toISOString(),
      })));
    },
    async write(entry: MemoryEntry): Promise<void> {
      const now = Date.now();
      const safeKey = redactMemoryText(entry.key).text.trim();
      const safeValue = redactMemoryText(entry.value).text;
      const summary = safeValue.split(/\r?\n/u)[0]?.slice(0, 200) ?? safeKey;
      sqlite.prepare(`
        INSERT INTO memory_items (
          id, scope, slug, title, summary, body, source_extraction_ids_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?)
        ON CONFLICT(scope, slug) DO UPDATE SET
          title = excluded.title,
          summary = excluded.summary,
          body = excluded.body,
          updated_at = excluded.updated_at;
      `).run(randomUUID(), entry.scope, safeKey, safeKey, summary, safeValue, now, now);
    },
    async remove(scope: string, key: string): Promise<void> {
      sqlite.prepare('DELETE FROM memory_items WHERE scope = ? AND slug = ?;').run(scope, key);
    },
    scheduleExtraction(input) {
      if (durable === undefined) return null;
      const lastExtractedSeq = latestExtractedSeqFor(sqlite, input.sessionId);
      const eligibility = isEligibleForMemoryExtraction({
        config,
        events: input.events,
        lastExtractedSeq,
        ephemeral: input.ephemeral,
        isOperationSession: input.isOperationSession,
        isSubagent: input.isSubagent,
      });
      if (!eligibility.eligible) return null;
      return scheduleMemoryExtraction({
        durable,
        sqlite,
        config,
        sessionId: input.sessionId,
        workspaceIdentity: input.workspaceIdentity,
        sourceLastSeq: eligibility.sourceLastSeq,
      });
    },
    async runDueExtractions({ readEvents, isSessionActive, onUsage }) {
      if (durable === undefined || options.resolveProvider === undefined) return 0;
      const resumed = durable.resume();
      const pendingIds = new Set([...resumed.wokenTaskIds, ...resumed.requeuedTaskIds]);
      const pending = durable.store.listByStatus(['pending'])
        .filter((task) => task.kind === MEMORY_EXTRACT_TASK_KIND && (pendingIds.has(task.id) || task.wakeAt === null || task.wakeAt <= durable.clock.now()));
      const seen = new Set<string>();
      let processed = 0;
      for (const task of pending) {
        if (processed >= config.extractBatchLimit) break;
        if (seen.has(task.id)) continue;
        seen.add(task.id);
        const events = await readEvents(task.ownerSessionId);
        const provider = options.resolveProvider();
        await runMemoryExtractionTask({
          task,
          durable,
          sqlite,
          config,
          provider,
          events,
          isSessionActive,
          onUsage: onUsage === undefined ? undefined : (event) => onUsage(task.ownerSessionId, event),
        });
        processed += 1;
      }
      return processed;
    },
    queryExtractions(queryOptions) {
      return queryMemoryExtractions(sqlite, queryOptions);
    },
  };
  return Object.freeze(service);
}
