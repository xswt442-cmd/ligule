import { currentKernelExecutionContext } from '../kernel/execution-context.js';
import type { LoopCompaction, LoopProgressEvent } from '../kernel/loop.js';
import { hasRoleRoute, modelSelection, resolveModel, resolveRoleSelection, type ModelRole } from '../kernel/model-services.js';
import { prefixDigestOf, staticSystemPrefixOf } from '../kernel/prompt.js';
import {
  classifyCacheAttribution,
  computeHitRate,
  historyHeadHashOf,
  historyMessageHashesOf,
  latestCacheLedgerEntry,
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

  function stableHistoryHash(purpose: string, messages: readonly unknown[]): { readonly headHash: string; readonly prefixHashes: string[] } {
    const currentHashes = historyMessageHashesOf(messages);
    let previous = lastHistoryByPurpose.get(purpose);
    if (previous === undefined && sqlite !== undefined) {
      try {
        const persisted = latestCacheLedgerEntry(sqlite, options.id, purpose);
        if (persisted?.historyPrefixHashes !== undefined) {
          previous = { hashes: [...persisted.historyPrefixHashes], headHash: persisted.historyHeadHash };
        }
      } catch (error) {
        options.logger?.log?.('cache ledger baseline read failed', {
          sessionId: options.id,
          purpose,
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const isPrefix = previous !== undefined
      && previous.hashes.length <= currentHashes.length
      && previous.hashes.every((hash, index) => currentHashes[index] === hash);
    const headHash = isPrefix && previous !== undefined
      ? previous.headHash
      : historyHeadHashOf(messages);
    lastHistoryByPurpose.set(purpose, { hashes: currentHashes, headHash });
    return { headHash, prefixHashes: currentHashes };
  }

  function recordCache(
    request: Parameters<LoopCompaction['observe']>[0],
    events: Parameters<LoopCompaction['observe']>[1],
    meta?: {
      readonly runId?: string;
      readonly seq?: number;
      readonly purpose?: 'agent' | 'compaction' | 'subagent';
      readonly providerName?: string;
      readonly modelName?: string;
    },
  ): void {
    const purpose = meta?.purpose ?? 'agent';
    const usage = usageEvent(request, events, purpose, { unknownWhenUnreported: true, ...(purpose === 'compaction' ? { source: 'summary' as const } : {}) });
    if (usage === null) return;
    const identity = meta?.providerName !== undefined
      ? { provider: meta.providerName, ...(meta.modelName === undefined ? {} : { model: meta.modelName }) }
      : (telemetryModel?.() ?? { provider: provider.name, ...(provider.model === null ? {} : { model: provider.model }) });
    const { prefixHash, toolsHash } = prefixDigestOf(staticSystemPrefixOf(request.system), Array.isArray(request.tools) ? request.tools : []);
    const { headHash: historyHeadHash, prefixHashes: historyPrefixHashes } = stableHistoryHash(purpose, request.messages);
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
      historyPrefixHashes,
      inputTokens: usage.input,
      hitInputTokens: usage.cache?.hitInputTokens ?? null,
      missInputTokens: usage.cache?.missInputTokens ?? null,
      creationInputTokens: usage.cache?.creationInputTokens ?? null,
      outputTokens: usage.output,
    };
    if (sqlite !== undefined) {
      try {
        recordCacheLedgerEntry(sqlite, entry);
      } catch (error) {
        options.logger?.log?.('cache ledger write failed', {
          sessionId: options.id,
          purpose: entry.purpose,
          detail: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }
    const previous = memoryLedger.filter((row) => row.purpose === entry.purpose).at(-1);
    const hitRate = computeHitRate(entry.inputTokens, entry.hitInputTokens);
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

  let activeCompactionProvider: HostProvider | undefined;
  let ownsCompactionProvider = false;
  let activeCompactionRunId: string | undefined;
  function rebuild(model: Record<string, unknown>, generationOptions = state.generation.options, explicit = state.generation.explicit === true) {
    const selectedSelection = explicit && model.selection !== undefined
      ? modelSelection(model.selection)
      : (resolveRoleSelection(model, 'primary') ?? (model.selection !== undefined ? modelSelection(model.selection) : undefined));
    const selectedModel = resolveModel(model, selectedSelection);
    const outputTokens = generationOptions.outputTokens ?? selectedModel.outputTokens;
    const limits = compactionLimitsOf(config, selectedModel.serviceContextTokens, outputTokens);
    const previousCompactionProvider = activeCompactionProvider;
    const previousOwned = ownsCompactionProvider;
    const nextOwned = resolveRoleProvider !== undefined && hasRoleRoute(model, 'compaction');
    const compactionProvider = nextOwned
      ? resolveRoleProvider!('compaction', generationOptions, model)
      : provider;
    const wrappedCompactionProvider = limits === undefined ? undefined : progressProvider(compactionProvider, reportProgress);
    activeCompactionProvider = compactionProvider;
    ownsCompactionProvider = nextOwned;
    if (previousOwned && previousCompactionProvider !== undefined && previousCompactionProvider !== compactionProvider && previousCompactionProvider !== provider) {
      previousCompactionProvider.close?.();
    }
    return limits === undefined ? null : createCompactionImpl({
      ...options, provider: wrappedCompactionProvider!, session, limits,
      usagePurpose: 'compaction',
      onSummaryUsage: (summaryReq, summaryEvents, seq) => {
        const ctx = currentKernelExecutionContext();
        const runId = ctx?.runId ?? activeCompactionRunId;
        recordCache(
          { system: summaryReq.system, tools: summaryReq.tools, messages: [...summaryReq.messages] },
          [...summaryEvents],
          {
            ...(runId === undefined ? {} : { runId }),
            ...(seq === null ? {} : { seq }),
            purpose: 'compaction',
            providerName: compactionProvider.name,
            ...(compactionProvider.model === null ? {} : { modelName: compactionProvider.model }),
          },
        );
      },
    });
  }
  const loop: LoopCompaction = {
    prepare: async (request, signal, collectDiagnostics, runId) => {
      const prevRunId = activeCompactionRunId;
      activeCompactionRunId = runId ?? currentKernelExecutionContext()?.runId ?? prevRunId;
      try {
        return await (state.compaction?.prepare(request, signal, collectDiagnostics) ?? Promise.resolve(request.messages));
      } finally {
        activeCompactionRunId = prevRunId;
      }
    },
    recover: async (error, request, signal, collectDiagnostics, runId) => {
      const prevRunId = activeCompactionRunId;
      activeCompactionRunId = runId ?? currentKernelExecutionContext()?.runId ?? prevRunId;
      try {
        return await (state.compaction?.recover(error, request, signal, collectDiagnostics) ?? Promise.resolve(null));
      } finally {
        activeCompactionRunId = prevRunId;
      }
    },
    observe: async (request, events, meta) => {
      const prevRunId = activeCompactionRunId;
      if (meta?.runId !== undefined) activeCompactionRunId = meta.runId;
      try {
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
      } finally {
        activeCompactionRunId = prevRunId;
      }
    },
    diagnostics: () => state.compaction?.diagnostics(),
    seedDiagnostics: (diagnostics) => state.compaction?.seedDiagnostics(diagnostics),
    resetDiagnostics: () => state.compaction?.resetDiagnostics(),
  };
  return { rebuild, loop, cacheHealth };
}
