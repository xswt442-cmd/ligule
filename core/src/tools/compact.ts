// 上下文压缩工具：查看压力与压缩块、按块读回被压缩的原文，并由模型自选范围撰写摘要。
// 压缩只改写后续请求看到的历史投影；原始事件、压缩块和溢出文件全部保持可查。
// 工具操作的是会话自身的派生状态，不访问用户文件系统，因此与 skill 工具同为固定披露入口。
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { KernelError } from '../kernel/error.js';
import { resultLimit } from '../kernel/result.js';
import { SPILL_NAME } from '../session/spill.js';
import { formatMessageRef, loadCheckpointFile, parseMessageRef, type CompactionBlock } from '../session/checkpoint.js';
import { summarizeCacheHealth, type CacheHealthSummary } from '../session/cache-ledger.js';
import { collectParentRunCallIds, compressibleRange, flatten, SUMMARY_SPILL_NAME, type ContextSearchHit, type ContextSearchResult } from '../session/compaction.js';
import { estimateTokens, type ProviderCacheUsage } from '../session/usage.js';
import type { SqliteDatabase } from '../storage/sqlite.js';
import { marker } from './common.js';
import type { SessionEvent } from '../session/format.js';

const ACTIONS = ['status', 'blocks', 'read', 'spill', 'compress', 'decompress', 'search'];

interface CompactionHandle {
  context(): Promise<{
    window: number;
    threshold: number;
    soft: number;
    retained: number;
    reserved: number;
    estimated: number;
    factor: number;
    measurement: string;
    reported: { seq: number; input: number | null; output: number | null; cache?: ProviderCacheUsage } | null;
  }>;
  compactRange(args: { fromSeq?: number; toSeq?: number; summary: string; topic?: string }): Promise<{ blockId: number; fromSeq: number; toSeq: number; tokensBefore: number; tokensAfter: number } | null>;
  decompressBlock?(args: { readonly blockId: number; readonly expandMerged?: boolean }): Promise<{ readonly blockId: number; readonly fromSeq: number; readonly toSeq: number; readonly restoredParentBlockIds: number[] }>;
  searchContext?(args: { readonly query: string; readonly regex?: boolean; readonly limit?: number; readonly cursor?: number }): Promise<ContextSearchHit[]>;
  searchContextDetailed?(args: { readonly query: string; readonly regex?: boolean; readonly limit?: number; readonly cursor?: number }): Promise<ContextSearchResult>;
}

/** @experimental Introduced in v0.1.6; contract may evolve before v0.2.0. */
export interface CompactToolDeps {
  // 压缩实例随所选模型重建，工具通过取值函数读取当前那一个。
  readonly compaction: () => CompactionHandle | null;
  readonly session: { read(): Promise<SessionEvent[]> };
  readonly directory: string;
  readonly id: string;
  readonly sqlite?: SqliteDatabase;
  readonly cacheHealth?: () => CacheHealthSummary;
}

function windowSlice(text: string, offsetBytes: number, maxBytes: number, what: string): string {
  const bytes = Buffer.from(text, 'utf8');
  if (offsetBytes >= bytes.length) return '';
  if (offsetBytes < bytes.length && (bytes[offsetBytes] & 0xc0) === 0x80) {
    throw new KernelError('compact_offset_invalid', { detail: 'offsetBytes must point to a UTF-8 character boundary' });
  }
  const remaining = bytes.length - Math.min(offsetBytes, bytes.length);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const page = (length: number) => {
    let end = Math.min(offsetBytes + length, bytes.length);
    while (end > offsetBytes && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end -= 1;
    const kept = decoder.decode(bytes.subarray(offsetBytes, end));
    const consumed = end - offsetBytes;
    return { consumed, text: kept + (consumed < remaining
      ? marker(`truncated: ${consumed} of ${remaining} bytes of ${what} shown, continue with offsetBytes=${end}`)
      : '') };
  };
  let low = 0;
  let high = Math.min(remaining, maxBytes);
  let best = page(0);
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = page(middle);
    if (Buffer.byteLength(JSON.stringify({ text: candidate.text }), 'utf8') <= maxBytes) {
      best = candidate;
      low = middle + 1;
    } else high = middle - 1;
  }
  if (remaining > 0 && best.consumed === 0) {
    throw new KernelError('compact_result_limit_too_small', { detail: 'resultBytes is too small for a page and its continuation marker' });
  }
  return best.text;
}

export function createCompactTool({ compaction, session, directory, id, sqlite, cacheHealth }: CompactToolDeps) {
  return {
    name: 'compact',
    access: 'read' as const,
    // 上下文管理不依赖模式选择的工具清单：配置了窗口的会话始终可用。
    disclosure: true,
    description: 'Manage this conversation\'s context. action "status" shows context usage, generational block counts, cache health, and compressible range; '
      + '"blocks" lists compaction blocks with generation, tier, topic, refs, and summaries; "read" returns the original events a block covers; '
      + '"spill" reads an overflow file named in a tool result or block summary: pass its name and use the returned offsetBytes to continue; '
      + '"compress" replaces a completed range of earlier turns with a summary you write (supports fromSeq/toSeq or fromRef/toRef and optional topic); '
      + '"decompress" restores a compaction block back to raw events (or its direct parent blocks when oneLevel is true); '
      + '"search" searches across compaction summaries and folded/visible raw events. '
      + 'Compression only changes what later requests see; the session record keeps every event.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'One of status, blocks, read, spill, compress, decompress, search.' },
        summary: { type: 'string', description: 'The summary you wrote for the covered range, for action "compress".' },
        topic: { type: 'string', description: 'Optional short topic label for action "compress".' },
        fromSeq: { type: 'integer', minimum: 0, description: 'First event of the range, for "compress"; defaults to just after the last active block.' },
        toSeq: { type: 'integer', minimum: 0, description: 'Last event of the range, for "compress"; defaults to the latest boundary before the current turn.' },
        fromRef: { type: 'string', description: 'First event short reference (e.g. m0000), for "compress".' },
        toRef: { type: 'string', description: 'Last event short reference (e.g. m0012), for "compress".' },
        blockId: { type: 'integer', minimum: 1, description: 'Block number from "blocks", for actions "read" and "decompress".' },
        oneLevel: { type: 'boolean', description: 'When true on "decompress", expand a merged block into its direct parent blocks instead of raw events.' },
        query: { type: 'string', description: 'Search text or regex pattern, for action "search".' },
        regex: { type: 'boolean', description: 'Treat query as a regex pattern for action "search".' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum hits to return for action "search".' },
        cursor: { type: 'integer', minimum: 0, description: 'Scan cursor returned by an incomplete "search" to continue scanning remaining history.' },
        name: { type: 'string', description: 'Overflow file name shown in a result or block summary, for action "spill".' },
        offsetBytes: { type: 'integer', minimum: 0, description: 'Byte offset to continue from after a truncation, for "read", "spill", or "search".' },
      },
      required: ['action'],
    },
    async run(
      args: {
        action?: string;
        summary?: string;
        topic?: string;
        fromSeq?: number;
        toSeq?: number;
        fromRef?: string;
        toRef?: string;
        blockId?: number;
        oneLevel?: boolean;
        query?: string;
        regex?: boolean;
        limit?: number;
        cursor?: number;
        name?: string;
        offsetBytes?: number;
      },
      { config, signal }: { config: Record<string, unknown>; signal?: AbortSignal },
    ) {
      const resultBytes = resultLimit(config);
      const action = args.action;
      if (typeof action !== 'string' || !ACTIONS.includes(action)) {
        throw new KernelError('compact_action_invalid', { detail: `action must be one of ${ACTIONS.join(', ')}` });
      }
      const events = await session.read();
      const { blocks } = await loadCheckpointFile({ directory, id, events });

      if (action === 'status') {
        const current = compaction();
        if (current === null) return { text: 'no context window is configured; compaction is off for this session' };
        const usage = await current.context();
        const range = compressibleRange(events, blocks);
        const activeBlocks = blocks.filter((block) => block.active !== false);
        const youngCount = activeBlocks.filter((block) => (block.generation ?? 'young') === 'young').length;
        const oldCount = activeBlocks.filter((block) => block.generation === 'old').length;
        const inactiveCount = blocks.length - activeBlocks.length;
        const tiers = activeBlocks.map((block) => `t${block.tier ?? 1}`).join(',') || 'none';
        const health = sqlite !== undefined ? summarizeCacheHealth(sqlite, id) : cacheHealth?.();
        const cacheLine = health === undefined
          ? ''
          : `\ncache health: requests=${health.totalRequests}, input=${health.totalInputTokens}, hit=${health.totalHitInputTokens}, `
            + `avgHitRate=${health.averageHitRate === null ? 'unknown' : `${Math.round(health.averageHitRate * 10000) / 100}%`}, `
            + `latestAttribution=${health.latestAttribution ?? 'none'}`;
        return {
          text: `window ${usage.window} tokens, threshold ${usage.threshold}${usage.reserved > 0 ? ` (output reserved ${usage.reserved})` : ''}, `
            + `soft reminder at ${usage.soft}, estimated ${usage.estimated} (calibration factor ${usage.factor})\n`
            + `compaction blocks: ${blocks.length} (young=${youngCount}, old=${oldCount}, inactive=${inactiveCount}, tiers=${tiers})\n`
            + (range === null
              ? 'no completed history outside the current turn is compressible yet'
              : `compressible range: events ${range.fromSeq}..${range.toSeq} (${formatMessageRef(range.fromSeq)}..${formatMessageRef(range.toSeq)})`)
            + cacheLine,
        };
      }

      if (action === 'blocks') {
        if (blocks.length === 0) return { text: 'no compaction blocks yet; action "status" shows the range that can be summarized' };
        const reasons = new Map<number, string>();
        for (const event of events) {
          if (event.kind === 'compaction' && typeof event.blockId === 'number') reasons.set(event.blockId, String(event.reason));
        }
        const lines = blocks.map((block: CompactionBlock) => {
          const meta = [
            `tier=${block.tier ?? 1}`,
            `gen=${block.generation ?? 'young'}`,
            `survived=${block.survivedCount ?? 0}`,
            `active=${block.active !== false}`,
            ...(block.topic === undefined ? [] : [`topic=${block.topic}`]),
            reasons.get(block.blockId) ?? 'unknown reason',
          ].join(', ');
          return `block ${block.blockId}: ${formatMessageRef(block.fromSeq)}..${formatMessageRef(block.toSeq)} (events ${block.fromSeq}..${block.toSeq}), ~${estimateTokens(block.text)} tokens, ${meta}\n${block.text}`;
        });
        return { text: windowSlice(lines.join('\n\n'), 0, resultBytes, 'the block list') };
      }

      if (action === 'read') {
        if (typeof args.blockId !== 'number' || !Number.isInteger(args.blockId)) {
          throw new KernelError('compact_block_required', { detail: 'action "read" takes the block number from "blocks"' });
        }
        const block = blocks.find((item: CompactionBlock) => item.blockId === args.blockId);
        if (block === undefined) {
          throw new KernelError('compact_block_unknown', { detail: `no block ${args.blockId}; action "blocks" lists the existing ones` });
        }
        const covered = events.filter((event) => Number(event.seq) >= block.fromSeq && Number(event.seq) <= block.toSeq);
        return { text: windowSlice(flatten(covered, collectParentRunCallIds(events)), args.offsetBytes ?? 0, resultBytes, `block ${block.blockId}`) };
      }

      if (action === 'spill') {
        const name = args.name;
        if (typeof name !== 'string' || !(SPILL_NAME.test(name) || SUMMARY_SPILL_NAME.test(name))) {
          throw new KernelError('compact_spill_name_invalid', { detail: 'action "spill" takes an overflow file name referenced by a tool result or block summary' });
        }
        let bytes: Buffer;
        try {
          bytes = await readFile(join(directory, name));
        } catch (cause) {
          throw new KernelError('compact_spill_missing', { cause, detail: `${name} is not in this session's record directory` });
        }
        return { text: windowSlice(bytes.toString('utf8'), args.offsetBytes ?? 0, resultBytes, name) };
      }

      const current = compaction();
      if (current === null) {
        throw new KernelError('compact_window_unset', { detail: 'no context window is configured for this session' });
      }

      if (action === 'decompress') {
        if (typeof args.blockId !== 'number' || !Number.isInteger(args.blockId) || args.blockId < 1) {
          throw new KernelError('compact_block_required', { detail: 'action "decompress" takes the active blockId from "blocks"' });
        }
        if (current.decompressBlock === undefined) {
          throw new KernelError('compact_action_invalid', { detail: 'decompress is unavailable on this compaction handle' });
        }
        const restored = await current.decompressBlock({ blockId: args.blockId, expandMerged: args.oneLevel === true });
        return {
          text: `decompressed block ${restored.blockId} (${formatMessageRef(restored.fromSeq)}..${formatMessageRef(restored.toSeq)}, events ${restored.fromSeq}..${restored.toSeq})`
            + (restored.restoredParentBlockIds.length > 0 ? `, restored parent blocks: ${restored.restoredParentBlockIds.join(', ')}` : ', restored raw events')
            + '; note: this rewrites the history head and the next request will report cache attribution "history_rewritten"',
        };
      }

      if (action === 'search') {
        if (typeof args.query !== 'string' || args.query.trim() === '') {
          throw new KernelError('compact_range_invalid', { detail: 'action "search" takes a non-empty query string' });
        }
        if (current.searchContextDetailed === undefined && current.searchContext === undefined) {
          throw new KernelError('compact_action_invalid', { detail: 'search is unavailable on this compaction handle' });
        }
        const searchArgs = {
          query: args.query,
          regex: args.regex === true,
          ...(args.limit === undefined ? {} : { limit: args.limit }),
          ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
          ...(signal === undefined ? {} : { signal }),
        };
        const result: ContextSearchResult = current.searchContextDetailed !== undefined
          ? await current.searchContextDetailed(searchArgs)
          : {
              hits: await current.searchContext!(searchArgs),
              incomplete: false,
              scannedChars: 0,
              truncatedItems: 0,
              nextCursor: null,
            };
        const notes: string[] = [];
        if (result.incomplete) {
          notes.push(`scan incomplete: scanned ${result.scannedChars} chars, ${result.truncatedItems} truncated item(s)`);
        }
        if (result.nextCursor !== null) {
          notes.push(`more items remain; resume with cursor=${result.nextCursor}`);
        }
        const footer = notes.length > 0 ? `\n(${notes.join('; ')})` : '';
        if (result.hits.length === 0) {
          if (result.incomplete) {
            return { text: `search incomplete before finding matches for ${JSON.stringify(args.query)}${footer}` };
          }
          return { text: `no context matches for ${JSON.stringify(args.query)}${footer}` };
        }
        const rendered = result.hits.map((hit) => hit.source === 'block'
          ? `[block ${hit.blockId} active=${hit.active} ${hit.ref}..${formatMessageRef(hit.toSeq ?? 0)}] ${hit.excerpt}`
          : `[event ${hit.ref} seq=${hit.seq} role=${hit.role} folded=${hit.folded}] ${hit.excerpt}`);
        return { text: windowSlice(`${rendered.join('\n')}${footer}`, args.offsetBytes ?? 0, resultBytes, 'search results') };
      }

      // compress：支持 fromSeq/toSeq 与 fromRef/toRef 双寻址（同时传入且不一致时立即报错）。
      let resolvedFrom = args.fromSeq;
      if (args.fromRef !== undefined) {
        const parsed = parseMessageRef(args.fromRef);
        if (parsed === null) {
          throw new KernelError('compact_range_invalid', { detail: `invalid fromRef ${JSON.stringify(args.fromRef)}; expected format m0000` });
        }
        if (resolvedFrom !== undefined && resolvedFrom !== parsed) {
          throw new KernelError('compact_range_invalid', { detail: `fromSeq (${resolvedFrom}) conflicts with fromRef (${args.fromRef} -> ${parsed})` });
        }
        resolvedFrom = parsed;
      }
      let resolvedTo = args.toSeq;
      if (args.toRef !== undefined) {
        const parsed = parseMessageRef(args.toRef);
        if (parsed === null) {
          throw new KernelError('compact_range_invalid', { detail: `invalid toRef ${JSON.stringify(args.toRef)}; expected format m0000` });
        }
        if (resolvedTo !== undefined && resolvedTo !== parsed) {
          throw new KernelError('compact_range_invalid', { detail: `toSeq (${resolvedTo}) conflicts with toRef (${args.toRef} -> ${parsed})` });
        }
        resolvedTo = parsed;
      }
      const done = await current.compactRange({
        fromSeq: resolvedFrom,
        toSeq: resolvedTo,
        summary: args.summary ?? '',
        ...(args.topic === undefined ? {} : { topic: args.topic }),
      });
      if (done === null) {
        return { text: 'the summary would not shrink the projection, so nothing was compressed; write a shorter summary or compress a larger range' };
      }
      return {
        text: `block ${done.blockId} now covers ${formatMessageRef(done.fromSeq)}..${formatMessageRef(done.toSeq)} (events ${done.fromSeq}..${done.toSeq}) `
          + `(${done.tokensBefore} -> ${done.tokensAfter} estimated tokens); the next request sees the summary in place of that range`,
      };
    },
  };
}

export function createCompactPlugin(deps: CompactToolDeps) {
  return {
    name: 'ligule-compact',
    setup(kernel: { register(tool: unknown): () => void }) {
      return kernel.register(createCompactTool(deps));
    },
  };
}
