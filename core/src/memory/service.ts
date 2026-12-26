/**
 * Production implementation of `MEMORY_SERVICE` backed by SQLite and `DurableEngine`.
 *
 * @experimental Introduced in v0.1.6; contract may evolve before v0.2.0.
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DurableEngine } from '../durable/engine.js';
import { KernelError } from '../errors.js';
import type { ModelProvider } from '../kernel/loop.js';
import type { MemoryEntry, MemoryService } from '../runtime/seams.js';
import { withLockedAtomicFile } from '../storage/locked-file.js';
import type { SqliteDatabase } from '../storage/sqlite.js';
import { DEFAULT_MEMORY_CONFIG, type MemoryConfig } from './config.js';
import { defaultMemoriesRoot, forgetMemoryItem, syncMemoryMarkdownAndGit } from './consolidate.js';
import {
  isEligibleForMemoryExtraction,
  latestExtractedSeqFor,
  MEMORY_EXTRACT_TASK_KIND,
  queryMemoryExtractions,
  runMemoryExtractionTask,
  scheduleMemoryExtraction,
} from './extract.js';
import { redactMemoryText } from './redact.js';

export interface MemoryServiceOptions {
  readonly config?: MemoryConfig;
  readonly sqlite?: SqliteDatabase;
  readonly durable?: DurableEngine;
  readonly resolveProvider?: () => ModelProvider;
}

export function createMemoryService(
  options: MemoryServiceOptions = {},
): MemoryService & Required<Pick<MemoryService, 'config' | 'scheduleExtraction' | 'runDueExtractions' | 'queryExtractions'>> {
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

  const service: MemoryService & Required<Pick<MemoryService, 'config' | 'scheduleExtraction' | 'runDueExtractions' | 'queryExtractions'>> = {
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
      const memoriesDir = defaultMemoriesRoot();
      const lockPath = join(memoriesDir, '.consolidate.lock');
      await withLockedAtomicFile(lockPath, {
        run: async () => {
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
              updated_at = CASE
                WHEN memory_items.title = excluded.title
                  AND memory_items.summary = excluded.summary
                  AND memory_items.body = excluded.body
                THEN memory_items.updated_at
                ELSE excluded.updated_at
              END;
          `).run(randomUUID(), entry.scope, safeKey, safeKey, summary, safeValue, now, now);
          await syncMemoryMarkdownAndGit(sqlite, memoriesDir, `memory: write ${entry.scope}/${safeKey}`);
          return { write: false as const, result: undefined };
        },
      });
    },
    async remove(scope: string, key: string): Promise<void> {
      await forgetMemoryItem({ db: sqlite, scope, slug: key });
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
        config,
        sessionId: input.sessionId,
        workspaceIdentity: input.workspaceIdentity,
        sourceLastSeq: eligibility.sourceLastSeq,
      });
    },
    async runDueExtractions({ readEvents, isSessionActive, skipResume, onUsage }) {
      if (durable === undefined || options.resolveProvider === undefined) return 0;
      const pendingIds = new Set<string>();
      if (skipResume !== true) {
        const resumed = durable.resume();
        for (const id of resumed.wokenTaskIds) pendingIds.add(id);
        for (const id of resumed.requeuedTaskIds) pendingIds.add(id);
      }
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
