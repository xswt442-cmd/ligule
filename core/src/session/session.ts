// 会话以追加式 JSONL 事件记录作为事实来源；恢复和模型上下文都从记录重建。
// 写入失败时回退文件长度，清除未完成的末行，避免重试时产生重复序号。
// 新记录首行保存会话元数据和格式版本；版本或事件类型无法识别时拒绝重建。
// 压缩摘要和检查点保存在独立文件中。读取前会验证覆盖事件的哈希，校验失败时忽略检查点。
// 记录读写失败会抛出 `KernelRuntimeError` 并中止循环，不能当作普通工具失败处理。
import { mkdir, open, stat, truncate, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { KernelError, KernelRuntimeError } from '../errors.js';
import { loadCheckpointFile, type CompactionBlock } from './checkpoint.js';
import { checkedImageReferences } from './media.js';
import { createSessionHeader } from './format.js';
import { isRunAcceptance } from './run.js';
import { readSessionRecord } from './record.js';
import { acquireSessionLock } from './lock.js';
import type { SessionEvent, PendingSessionEvent, SessionHeader } from './format.js';
import type { ReadSessionRecord } from './record.js';
import type { SessionLock } from './lock.js';
import { requestCompactionDiagnostics, type RequestDiagnostic } from '../kernel/request-diagnostics.js';
import { createStreamDraft, readStreamDraft, type StreamDraftWriter, type ProvisionalOutput } from './stream-draft.js';

export interface SessionMetadata {
  readonly projectRoot?: string;
  readonly workspace?: string;
  readonly workspaceOrigin?: 'explicit' | 'default';
  readonly mode?: { readonly name: string; readonly layer: string };
}

export interface CreateSessionLogOptions {
  readonly directory: string;
  readonly id: string;
  readonly meta?: SessionMetadata | (() => SessionMetadata | undefined);
}

export interface SessionLog {
  readonly id: string;
  readonly directory: string;
  readonly path: string;
  append(event: PendingSessionEvent): Promise<SessionEvent>;
  acquire(): Promise<void>;
  close(): Promise<void>;
  read(): Promise<SessionEvent[]>;
  header(): Promise<SessionHeader | undefined>;
  modelView(): Promise<unknown[]>;
  modelViewWithDiagnostics?(): Promise<{ readonly messages: unknown[]; readonly compaction: RequestDiagnostic['compaction'] }>;
  beginOutput(userSeq: number | undefined, onFailure: (error: KernelRuntimeError) => void): StreamDraftWriter;
  readProvisionalOutput(events: readonly SessionEvent[]): Promise<ProvisionalOutput | null>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function projectModelView(
  events: readonly SessionEvent[],
  blocks: readonly Pick<CompactionBlock, 'fromSeq' | 'toSeq' | 'text' | 'active'>[] = [],
): unknown[] {
  if (events.some((event) => event.kind === 'operationStarted')) return [];
  const activeBlocks = blocks
    .filter((block) => block.active !== false)
    .slice()
    .sort((left, right) => left.fromSeq - right.fromSeq);
  const view = [];
  const acceptedRunInputs = new Map<string, string>();
  const parentRunCalls = new Set(events.flatMap((event) => {
    if (event.kind !== 'user' || !isRunAcceptance(event.run) || event.run.parentage?.callId === undefined) return [];
    return [event.run.parentage.callId];
  }));
  let blockIndex = 0;
  let reasoning = '';
  for (const event of events) {
    if (event.kind === 'runInput' && event.state === 'accepted'
      && typeof event.inputId === 'string' && typeof event.text === 'string') {
      acceptedRunInputs.set(event.inputId, event.text);
    }
    while (blockIndex < activeBlocks.length && event.seq > activeBlocks[blockIndex].toSeq) blockIndex += 1;
    const block = activeBlocks[blockIndex];
    if (block !== undefined && event.seq >= block.fromSeq) {
      if (event.seq === block.fromSeq) view.push({ role: 'user', text: block.text });
      continue;
    }
    if (event.kind === 'user') {
      reasoning = '';
      view.push({ role: 'user', text: event.text });
    } else if (event.kind === 'reasoning') {
      reasoning += typeof event.text === 'string' ? event.text : '';
    } else if (event.kind === 'assistant') {
      const assistantReasoning = typeof event.reasoning === 'string' ? event.reasoning : reasoning;
      view.push({ role: 'assistant', text: event.text, toolCalls: event.toolCalls,
        ...(assistantReasoning === '' ? {} : { reasoning: assistantReasoning }) });
      reasoning = '';
    } else if (event.kind === 'runInput' && event.state === 'applied' && typeof event.inputId === 'string') {
      const text = acceptedRunInputs.get(event.inputId);
      if (text !== undefined) view.push({ role: 'user', text });
    } else if (event.kind === 'tool') {
      if (typeof event.parentCallId === 'string' && !parentRunCalls.has(event.parentCallId)) continue;
      if (!isRecord(event.result)) throw new TypeError('a tool event has no result object');
      const result = event.result;
      const content = result.content === '' && result.failed ? `${result.code}: ${result.reason ?? 'no output'}` : result.content;
      view.push({ role: 'tool', id: event.callId, tool: event.tool, content, failed: result.failed, code: result.code,
        ...(result.images === undefined ? {} : { images: checkedImageReferences(result.images) }) });
    }
  }
  return view;
}

/**
 * @param {{ directory: string, id: string, meta?: { projectRoot?: string, mode?: { name: string, layer: string } } |
 *   (() => { projectRoot?: string, mode?: { name: string, layer: string } } | undefined) }} options
 *   `meta` 提供首行会话元数据；可以使用函数，以便在创建记录时解析最终模式。
 */
export function createSessionLog({ directory, id, meta }: CreateSessionLogOptions): SessionLog {
  if (typeof directory !== 'string' || directory === '') throw new KernelError('session_directory_required');
  if (typeof id !== 'string' || id === '') throw new KernelError('session_id_required');
  const path = join(directory, `${id}.jsonl`);
  let nextSeq = 0;
  // 首行元数据只写一次。读写前需知道现有记录的末尾序号，以及文件是否仍为空。
  // Host 打开会话时会先读取记录，因此读取操作不能清除待写首行的状态。
  let needsHeader = false;
  let writableProbed = false;
  let ownership: SessionLock | undefined;
  let retained = false;
  let stopped = false;

  async function takeOwnership(): Promise<void> {
    if (stopped) throw new KernelRuntimeError('session_closed', { detail: path });
    if (ownership === undefined) {
      ownership = await acquireSessionLock(path);
      writableProbed = false;
    }
    ownership.assertOwned();
  }

  // 解析结果按文件指纹缓存：状态轮询和分页读取都走 `read()`，同一份未变化的记录
  // 不应该每次都重新解析整份 JSONL。写入成功后主动丢弃缓存，读取方拿到的仍是新记录。
  // 超过上限的记录不缓存：解析后对象可能比原文大数倍，长会话不能让常驻内存无界增长。
  const PARSED_CACHE_MAX_BYTES = 32n * 1024n * 1024n;
  let parsed: { size: bigint; mtimeNs: bigint; record: ReadSessionRecord } | undefined;

  async function fingerprint(): Promise<{ size: bigint; mtimeNs: bigint } | undefined> {
    try {
      const info = await stat(path, { bigint: true });
      return { size: info.size, mtimeNs: info.mtimeNs };
    } catch {
      return undefined;
    }
  }

  async function loadEvents(repair = false): Promise<ReadSessionRecord> {
    // 修复路径会截断文件，必须重新解析，不能命中缓存。
    if (!repair) {
      const stamp = await fingerprint();
      if (stamp !== undefined && parsed !== undefined
        && parsed.size === stamp.size && parsed.mtimeNs === stamp.mtimeNs) {
        // 事件对象不在这里复制：投影和渲染只读字段，复制数组足以防止就地排序污染缓存。
        return { ...parsed.record, events: parsed.record.events.slice() };
      }
    }
    // 先取指纹再解析：只有解析期间文件未变化时才缓存，避免把旧记录当新记录记住。
    const before = repair ? undefined : await fingerprint();
    const record = await readSessionRecord(path);
    if (before !== undefined && before.size <= PARSED_CACHE_MAX_BYTES) {
      const after = await fingerprint();
      if (after !== undefined && after.size === before.size && after.mtimeNs === before.mtimeNs) {
        parsed = { ...after, record };
        // 缓存持有原始数组，读取方拿到副本，就地修改不会污染下一次读取。
        return { ...record, events: record.events.slice() };
      }
    }
    if (repair && record.truncatedBytes > 0) await truncate(path, record.completeBytes);
    return record;
  }

  // 首次写入前读取文件尾部，确保新事件序号紧接最后一条记录。
  // 只有完全空的文件才会写入新会话首行。
  async function probe(): Promise<boolean> {
    if (writableProbed) return needsHeader;
    const { events, header, lastSeq } = await loadEvents(true);
    nextSeq = lastSeq + 1;
    needsHeader = header === undefined && events.length === 0;
    writableProbed = true;
    return needsHeader;
  }

  async function appendOnce(event: PendingSessionEvent): Promise<SessionEvent> {
    const writeHeader = await probe();
    const written: SessionEvent = { seq: nextSeq, ...event };
    const lines: string[] = [];
    if (writeHeader) {
      lines.push(JSON.stringify(createSessionHeader({
        id,
        ...(typeof meta === 'function' ? meta() ?? {} : meta ?? {}),
        createdAt: new Date().toISOString(),
      })));
      // 首行不计入事件序号，因此首个事件仍从 0 开始。
      needsHeader = false;
    }
    lines.push(JSON.stringify(written));
    const line = `${lines.join('\n')}\n`;
    let handle: FileHandle;
    try {
      await mkdir(directory, { recursive: true });
      handle = await open(path, 'a');
    } catch (error) {
      writableProbed = false;
      throw new KernelRuntimeError('session_write_failed', { cause: error });
    }
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await handle.close();
    };
    let size;
    try {
      ({ size } = await handle.stat());
      await handle.writeFile(line, 'utf8');
      await handle.sync();
    } catch (error) {
      writableProbed = false;
      // 回退到写入前的文件长度，避免重试时重复写入相同序号，然后继续抛出原始错误。
      await close();
      // 无法读取原文件长度时不截断文件，以免丢失已有记录。
      // 下一次持有锁的写入会检查并修复末尾残缺行。
      try {
        if (size !== undefined) await truncate(path, size);
      } catch (rollbackError) {
        throw new KernelRuntimeError('session_rollback_failed', { cause: rollbackError });
      }
      parsed = undefined;
      throw new KernelRuntimeError('session_write_failed', { cause: error });
    }
    await close();
    nextSeq += 1;
    // 记录已变化：下次读取必须重新解析，不能返回写入前的缓存。
    parsed = undefined;
    return written;
  }

  // 并发工具调用可能同时写入同一记录，因此序号分配、写入和失败回退必须串行执行。
  // 同一实例的读取也排队，避免读到未完成的追加或过期序号。
  let pending: Promise<unknown> = Promise.resolve();

  // 一次写入失败不会阻止队列中的下一次写入；每个错误仍返回给原调用方。
  function serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = pending.then(action, action);
    pending = result.then(() => undefined, () => undefined);
    return result;
  }

  function append(event: PendingSessionEvent): Promise<SessionEvent> {
    return serialize(async () => {
      await takeOwnership();
      try {
        return await appendOnce(event);
      } finally {
        if (!retained) {
          const lease = ownership;
          ownership = undefined;
          if (lease !== undefined) await lease.release();
        }
      }
    });
  }

  // 读取全部事件；首行元数据由 `header()` 单独提供，不属于事件。
  // 同时刷新末尾序号和空文件状态，确保先读后写时仍能补写首行元数据。
  async function readOnce(): Promise<SessionEvent[]> {
    const { events, header, lastSeq, truncatedBytes } = await loadEvents();
    if (truncatedBytes > 0) writableProbed = false;
    nextSeq = lastSeq + 1;
    needsHeader = header === undefined && events.length === 0;
    return events;
  }

  const session: SessionLog = {
    id,
    directory,
    path,
    append,
    beginOutput: (userSeq, onFailure) => createStreamDraft(directory, id, userSeq, onFailure),
    readProvisionalOutput: events => readStreamDraft(directory, id, events),
    acquire: () => serialize(async () => {
      await takeOwnership();
      retained = true;
    }),
    close: () => serialize(async () => {
      stopped = true;
      retained = false;
      const lease = ownership;
      ownership = undefined;
      if (lease !== undefined) await lease.release();
    }),
    read: () => serialize(readOnce),
    // 旧记录没有首行时按 legacy-v0 读取，不在读取过程中修改文件。
    header: () => serialize(async () => (await loadEvents()).header),

    // 从记录重建模型上次看到的上下文。投影必须包含助手调用和对应工具结果，才能生成合法请求。
    // 推理事件保留在记录中供界面查看，不发送给模型。
    // 压缩块通过校验时，各块用摘要替换其覆盖范围，其余事件保持原样；原始日志不会被修改。
    async modelView(): Promise<unknown[]> {
      const events = await this.read();
      const { blocks } = await loadCheckpointFile({ directory, id, events });
      return projectModelView(events, blocks);
    },
    async modelViewWithDiagnostics(): Promise<{ readonly messages: unknown[]; readonly compaction: RequestDiagnostic['compaction'] }> {
      const events = await this.read();
      const { blocks, reason } = await loadCheckpointFile({ directory, id, events });
      return {
        messages: projectModelView(events, blocks),
        compaction: requestCompactionDiagnostics(events, blocks, reason),
      };
    },
  };
  return session;
}
