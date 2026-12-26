import { currentKernelExecutionContext } from '../kernel/execution-context.js';
import type { LoopCompaction, LoopProgressEvent } from '../kernel/loop.js';
import { hasRoleRoute, resolveModel, type ModelRole } from '../kernel/model-services.js';
import { prefixDigestOf, staticSystemPrefixOf } from '../kernel/prompt.js';
import {
  classifyCacheAttribution,
  historyHeadHashOf,
  historyMessageHashesOf,
  recordCacheLedgerEntry,
  summarizeCacheHealth,
  summarizeCacheRows,
  type CacheHealthSummary,
  type CacheLedgerRow,
} from '../session/cache-ledger.js';
import { createCompaction } from '../session/compaction.js';
import type { SessionLog } from '../session/session.js';
import { usageEvent } from '../session/usage.js';
import type { SqliteDatabase } from '../storage/sqlite.js';
import type { HostGenerationOptions, HostProvider } from './provider.js';
import { compactionLimitsOf } from './runtime-limits.js';
import type { HostSessionBase } from './types.js';

type CompactionContext = Pick<Parameters<typeof createCompaction>[0], 'directory' | 'id' | 'logger' | 'requestPrefix'> & {
  readonly config: Parameters<typeof compactionLimitsOf>[0] & { readonly model?: unknown };
  readonly provider: HostProvider;
  readonly session: SessionLog;
  readonly state: Pick<HostSessionBase, 'compaction' | 'generation'>;
  readonly createCompactionImpl?: typeof createCompaction;
  readonly resolveRoleProvider?: (role: ModelRole, generation?: HostGenerationOptions, model?: Record<string, unknown>) => HostProvider;
  readonly sqlite?: SqliteDatabase;
  readonly telemetryModel?: () => { readonly provider?: string; readonly model?: string };
  readonly autoMergeOldBlocks?: boolean;
  reportProgress(event: LoopProgressEvent): void;
};

function progressProvider(provider: HostProvider, onProgress: (event: LoopProgressEvent) => void): HostProvider {
  return {
    get name() { return provider.name; },
    get model() { return provider.model; },
    get baseUrl() { return provider.baseUrl; },
    get pending() { return provider.pending; },
    get capabilities() { return provider.capabilities; },
    get requiresCompletion() { return provider.requiresCompletion; },
    get outputTokens() { return provider.outputTokens; },
    get contextTokens() { return provider.contextTokens; },
    get thinkingCapability() { return provider.thinkingCapability; },
    get thinkingEffort() { return provider.thinkingEffort; },
    close() { provider.close?.(); },
    withModel(model) { return progressProvider(provider.withModel(model), onProgress); },
    withGeneration(options) { return progressProvider(provider.withGeneration(options), onProgress); },
    async *stream(request, options) {
      onProgress({ kind: 'phase', phase: 'compaction', modelCalls: 0, toolCalls: 0 });
      for await (const event of provider.stream(request, options)) {
        if (event.type === 'text' || event.type === 'reasoning' || event.type === 'tool-call') {
          onProgress({ kind: 'activity', phase: 'compaction', activity: 'model_output', modelCalls: 0, toolCalls: 0 });
        }
        yield event;
      }
    },
  };
}

export function createSessionCompaction({
  config, provider, state, session, reportProgress, createCompactionImpl = createCompaction, resolveRoleProvider, sqlite, telemetryModel, autoMergeOldBlocks = true, ...options
}: CompactionContext) {
  const memoryLedger: CacheLedgerRow[] = [];
  const lastHistoryByPurpose = new Map<string, { hashes: string[]; headHash: string }>();

  function stableHistoryHash(purpose: string, messages: readonly unknown[]): string {
    const currentHashes = historyMessageHashesOf(messages);
    const previous = lastHistoryByPurpose.get(purpose);
    const isPrefix = previous !== undefined
      && previous.hashes.length <= currentHashes.length
      && previous.hashes.every((hash, index) => currentHashes[index] === hash);
    const headHash = isPrefix && previous !== undefined
      ? previous.headHash
      : historyHeadHashOf(messages);
    lastHistoryByPurpose.set(purpose, { hashes: currentHashes, headHash });
    return headHash;
  }

  function recordCache(
    request: Parameters<LoopCompaction['observe']>[0],
    events: Parameters<LoopCompaction['observe']>[1],
    meta?: { readonly runId?: string; readonly seq?: number; readonly purpose?: 'agent' | 'compaction' | 'subagent' },
  ): void {
    const purpose = meta?.purpose ?? 'agent';
    const usage = usageEvent(request, events, purpose, { unknownWhenUnreported: true, ...(purpose === 'compaction' ? { source: 'summary' as const } : {}) });
    if (usage === null) return;
    const identity = telemetryModel?.() ?? { provider: provider.name, ...(provider.model === null ? {} : { model: provider.model }) };
    const { prefixHash, toolsHash } = prefixDigestOf(staticSystemPrefixOf(request.system), Array.isArray(request.tools) ? request.tools : []);
    const historyHeadHash = stableHistoryHash(purpose, request.messages);
    const entry = {
      sessionId: options.id,
      ...(meta?.runId === undefined ? {} : { runId: meta.runId }),
      ...(meta?.seq === undefined ? {} : { seq: meta.seq }),
      purpose: usage.purpose,
      provider: identity.provider ?? 'unknown',
      model: identity.model ?? 'unknown',
      prefixHash,
      toolsHash,
      historyHeadHash,
      inputTokens: usage.input,
      hitInputTokens: usage.cache?.hitInputTokens ?? null,
      missInputTokens: usage.cache?.missInputTokens ?? null,
      creationInputTokens: usage.cache?.creationInputTokens ?? null,
      outputTokens: usage.output,
    };
    if (sqlite !== undefined) {
      recordCacheLedgerEntry(sqlite, entry);
      return;
    }
    const previous = memoryLedger.filter((row) => row.purpose === entry.purpose).at(-1);
    const hitRate = entry.inputTokens !== null && entry.hitInputTokens !== null && entry.inputTokens > 0
      ? Math.round((Math.max(0, Math.min(entry.hitInputTokens, entry.inputTokens)) / entry.inputTokens) * 10000) / 10000
      : null;
    memoryLedger.push({
      id: `mem-${memoryLedger.length + 1}`,
      sessionId: entry.sessionId,
      runId: entry.runId ?? null,
      seq: entry.seq ?? null,
      purpose: entry.purpose,
      provider: entry.provider,
      model: entry.model,
      prefixHash: entry.prefixHash,
      toolsHash: entry.toolsHash,
      historyHeadHash: entry.historyHeadHash,
      inputTokens: entry.inputTokens,
      hitInputTokens: entry.hitInputTokens,
      missInputTokens: entry.missInputTokens,
      creationInputTokens: entry.creationInputTokens,
      outputTokens: entry.outputTokens,
      hitRate,
      attribution: classifyCacheAttribution(previous, entry),
      createdAt: Date.now(),
    });
  }

  function cacheHealth(): CacheHealthSummary {
    return sqlite !== undefined ? summarizeCacheHealth(sqlite, options.id) : summarizeCacheRows(memoryLedger);
  }

  function rebuild(model: Record<string, unknown>, generationOptions = state.generation.options) {
    const selectedModel = resolveModel(model);
    const outputTokens = generationOptions.outputTokens ?? selectedModel.outputTokens;
    const limits = compactionLimitsOf(config, selectedModel.serviceContextTokens, outputTokens);
    const compactionProvider = resolveRoleProvider !== undefined && hasRoleRoute(model, 'compaction')
      ? resolveRoleProvider('compaction', generationOptions, model)
      : provider;
    return limits === undefined ? null : createCompactionImpl({
      ...options, provider: progressProvider(compactionProvider, reportProgress), session, limits,
      usagePurpose: 'compaction',
      onSummaryUsage: (summaryReq, summaryEvents, seq) => {
        const ctx = currentKernelExecutionContext();
        recordCache(
          { system: summaryReq.system, tools: summaryReq.tools, messages: [...summaryReq.messages] },
          [...summaryEvents],
          {
            ...(ctx?.runId === undefined ? {} : { runId: ctx.runId }),
            ...(seq === null ? {} : { seq }),
            purpose: 'compaction',
          },
        );
      },
    });
  }
  const loop: LoopCompaction = {
    prepare: (request, signal, collectDiagnostics) => state.compaction?.prepare(request, signal, collectDiagnostics) ?? Promise.resolve(request.messages),
    recover: (error, request, signal, collectDiagnostics) => state.compaction?.recover(error, request, signal, collectDiagnostics) ?? Promise.resolve(null),
    observe: async (request, events, meta) => {
      const current = state.compaction;
      if (current !== undefined && current !== null) {
        await current.observe(request, events);
        if (typeof current.advanceSurvival === 'function') {
          await current.advanceSurvival();
        }
        if (autoMergeOldBlocks && typeof current.mergeOldBlocks === 'function') {
          try {
            await current.mergeOldBlocks(meta?.signal === undefined ? undefined : { signal: meta.signal });
          } catch (error) {
            const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code) : 'merge_failed';
            const detail = error instanceof Error ? error.message : String(error);
            options.logger?.log?.('compaction old-block merge failed', { sessionId: options.id, code, detail });
          }
        }
      } else {
        const usage = usageEvent(request, events, 'agent', { unknownWhenUnreported: true });
        if (usage !== null) await session.append(usage);
      }
      recordCache(request, events, {
        ...(meta?.runId === undefined ? {} : { runId: meta.runId }),
        ...(meta?.seq === undefined ? {} : { seq: meta.seq }),
        purpose: 'agent',
      });
    },
    diagnostics: () => state.compaction?.diagnostics(),
    seedDiagnostics: (diagnostics) => state.compaction?.seedDiagnostics(diagnostics),
    resetDiagnostics: () => state.compaction?.resetDiagnostics(),
  };
  return { rebuild, loop, cacheHealth };
}
