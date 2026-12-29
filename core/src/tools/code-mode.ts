/**
 * `run_code` tool wrapping the QuickJS-WASM Code Mode sandbox.
 * Every nested `tools.<name>(args)` call routes back through `kernel.call()` with a derived
 * call ID so Permission, Policy, approval, Grant, and Durable checks always execute.
 *
 * @experimental Introduced in v0.1.7; contract may evolve before v0.2.0.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { MediaStore } from '../capability/media.js';
import { CodemodeSandbox } from '../codemode/sandbox.js';
import { DEFAULT_CODEMODE_CONFIG, type CodemodeConfig } from '../codemode/config.js';
import type { CodemodeStoreWrites } from '../codemode/types.js';
import { KernelError } from '../kernel/error.js';
import type { Plugin } from '../kernel/assembly.js';
import { currentKernelExecutionContext, withKernelExecutionContext } from '../kernel/execution-context.js';
import type { Kernel, ToolContext, ToolDefinition } from '../kernel/kernel.js';
import { resultLimit } from '../kernel/result.js';
import type { ImageReference } from '../media.js';
import { truncateUtf8 } from './common.js';

const STORE_FILENAME = 'codemode-store.json';
const SESSION_ID_SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/u;
const MAX_STORE_TOTAL_BYTES = 1024 * 1024;
const FORBIDDEN_STORE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const BLOCKED_NESTED_TOOLS = new Set(['run_code', 'subagent']);

/**
 * Compact per-tool execution summary recorded with a `run_code` result.
 *
 * @experimental
 */
export interface CodemodeToolCallStat {
  readonly tool: string;
  readonly calls: number;
  readonly ok: number;
  readonly failed: number;
  readonly denied: number;
}

/**
 * Summary metadata returned alongside `run_code` output without raw nested payloads.
 *
 * @experimental
 */
export interface CodemodeCallsSummary {
  readonly totalCalls: number;
  readonly durationMs: number;
  readonly tools: readonly CodemodeToolCallStat[];
}

export interface CodeModeToolDeps {
  readonly kernel: Kernel;
  readonly config?: CodemodeConfig;
  readonly sandbox?: CodemodeSandbox;
  readonly sessionDirectory?: string;
  readonly sessionId?: string;
  readonly media?: MediaStore;
  readonly supportsImages?: () => boolean;
}

function storePathOf(sessionDirectory: string, sessionId: string | undefined): string {
  if (sessionId === undefined || sessionId === '') {
    return join(sessionDirectory, STORE_FILENAME);
  }
  if (!SESSION_ID_SAFE.test(sessionId) || sessionId.includes('..') || basename(sessionId) !== sessionId) {
    throw new KernelError('codemode_store_session_invalid', { detail: 'sessionId contains unsafe path characters' });
  }
  return join(sessionDirectory, `${sessionId}.${STORE_FILENAME}`);
}

function isBlockedNestedTool(name: string): boolean {
  return BLOCKED_NESTED_TOOLS.has(name) || name.startsWith('subagent_');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isDenialCode(code: string): boolean {
  return code === 'tool_denied'
    || code === 'policy_denied'
    || code === 'approval_denied'
    || code === 'extension_hook_denied'
    || code.startsWith('permission_')
    || code.includes('denied')
    || code.includes('untrusted');
}

async function readStoreSnapshot(sessionDirectory: string | undefined, sessionId: string | undefined): Promise<Record<string, unknown>> {
  if (sessionDirectory === undefined) return {};
  const storePath = storePathOf(sessionDirectory, sessionId);
  let raw: string;
  try {
    raw = await readFile(storePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new KernelError('codemode_store_read_failed', { cause: error, detail: storePath });
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_STORE_TOTAL_BYTES) {
    throw new KernelError('codemode_store_corrupt', { detail: `store exceeds ${MAX_STORE_TOTAL_BYTES} bytes` });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new KernelError('codemode_store_corrupt', { cause: error, detail: 'invalid JSON in codemode store' });
  }
  if (!isPlainRecord(parsed)) {
    throw new KernelError('codemode_store_corrupt', { detail: 'codemode store must be a JSON object' });
  }
  const clean: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(parsed)) {
    if (FORBIDDEN_STORE_KEYS.has(key)) continue;
    clean[key] = parsed[key];
  }
  return clean;
}

async function commitStoreWrites(
  sessionDirectory: string | undefined,
  sessionId: string | undefined,
  snapshot: Readonly<Record<string, unknown>>,
  writes: CodemodeStoreWrites,
): Promise<void> {
  if (sessionDirectory === undefined) return;
  if (Object.keys(writes.set).length === 0 && writes.delete.length === 0) return;

  const next: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(snapshot)) {
    if (!FORBIDDEN_STORE_KEYS.has(key)) next[key] = value;
  }
  for (const key of writes.delete) {
    if (!FORBIDDEN_STORE_KEYS.has(key)) delete next[key];
  }
  for (const [key, value] of Object.entries(writes.set)) {
    if (!FORBIDDEN_STORE_KEYS.has(key)) next[key] = value;
  }
  const json = JSON.stringify(next);
  if (Buffer.byteLength(json, 'utf8') > MAX_STORE_TOTAL_BYTES) {
    throw new KernelError('codemode_store_limit', {
      detail: `persisted codemode store exceeds ${MAX_STORE_TOTAL_BYTES} bytes`,
    });
  }

  await mkdir(sessionDirectory, { recursive: true });
  const targetPath = storePathOf(sessionDirectory, sessionId);
  const tempPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, json, { encoding: 'utf8', mode: 0o600 });
    await rename(tempPath, targetPath);
  } catch (error) {
    try {
      await unlink(tempPath);
    } catch (unlinkError) {
      if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new KernelError('codemode_store_write_failed', {
          cause: new AggregateError([error, unlinkError]),
          detail: targetPath,
        });
      }
    }
    throw new KernelError('codemode_store_write_failed', { cause: error, detail: targetPath });
  }
}

function formatSummaryText(
  output: string,
  hasReturnValue: boolean,
  returnValue: unknown,
  maxBytes: number,
): string {
  const parts: string[] = [];
  if (output !== '') parts.push(output);
  if (hasReturnValue) {
    const serialized = typeof returnValue === 'string'
      ? returnValue
      : JSON.stringify(returnValue, null, 2);
    if (serialized !== undefined) parts.push(serialized);
  }
  const combined = parts.length === 0 ? '(no output)' : parts.join('\n');
  return truncateUtf8(combined, maxBytes).text;
}

/**
 * Create the `run_code` tool bound to a specific `Kernel` instance.
 *
 * @experimental
 */
export function createCodeModeTool(deps: CodeModeToolDeps): ToolDefinition {
  const config = deps.config ?? DEFAULT_CODEMODE_CONFIG;
  const sandbox = deps.sandbox ?? new CodemodeSandbox({
    maxTimeoutMs: config.maxTimeoutMs,
    defaultTimeoutMs: Math.min(30_000, config.maxTimeoutMs),
    memoryLimitBytes: config.memoryLimitBytes,
  });

  return {
    name: 'run_code',
    access: 'read',
    execution: 'serial',
    description: 'Execute a JavaScript orchestration script inside an isolated QuickJS-WASM sandbox (no Node.js I/O, fetch, or timers). '
      + 'Call available tools via `await tools.<name>(args)` (every call goes through full permission, policy, and approval checks). '
      + 'Available globals: `ALL_TOOLS`, `text(value)`, `console.log|info|warn|error|debug`, `image(dataUrlOrBlock)`, `store(key, value)`, `load(key)`, `exit()`. '
      + 'Optional first line: `// @options: {"max_output_tokens": 2000, "timeout_ms": 30000}`. '
      + 'Intermediate tool outputs stay inside the sandbox; only what you emit via `text()` or `return` is sent back.',
    parameters: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description: 'JavaScript code (supports top-level await) to run inside the QuickJS-WASM sandbox.',
        },
      },
      required: ['code'],
    },
    async run(rawArgs: unknown, context: ToolContext) {
      const args = (isPlainRecord(rawArgs) ? rawArgs : {}) as { code?: unknown };
      if (typeof args.code !== 'string' || args.code.trim() === '') {
        throw new KernelError('codemode_source_invalid', { detail: 'code must be a non-empty string' });
      }
      const code = args.code;
      const outerCallId = context.callId ?? randomUUID();
      const effectiveSessionId = deps.sessionId ?? context.sessionId;
      const parentExecution = currentKernelExecutionContext();
      const storeSnapshot = await readStoreSnapshot(deps.sessionDirectory, effectiveSessionId);

      // Expose only tools visible in the current manifest (Mode + Permission filtered),
      // excluding `run_code` itself and `subagent*` delegation tools.
      const availableTools = deps.kernel.manifest()
        .filter((tool) => !isBlockedNestedTool(tool.name))
        .map((tool) => ({ name: tool.name, description: tool.description }));
      const allowedNames = new Set(availableTools.map((tool) => tool.name));

      const stats = new Map<string, { calls: number; ok: number; failed: number; denied: number }>();
      let callIndex = 0;
      let callLimitExceeded = false;

      const recordStat = (toolName: string, outcome: 'ok' | 'failed' | 'denied'): void => {
        let entry = stats.get(toolName);
        if (entry === undefined) {
          entry = { calls: 0, ok: 0, failed: 0, denied: 0 };
          stats.set(toolName, entry);
        }
        entry.calls += 1;
        entry[outcome] += 1;
      };

      const callTool = async (
        name: string,
        toolArgs: unknown,
        callContext: { readonly signal: AbortSignal },
      ): Promise<unknown> => {
        if (isBlockedNestedTool(name)) {
          recordStat(name, 'denied');
          throw new KernelError('tool_denied', { detail: `${name} cannot be called from run_code` });
        }
        if (!allowedNames.has(name)) {
          recordStat(name, 'denied');
          throw new KernelError('tool_not_found', { detail: `tool "${name}" is not available in run_code` });
        }
        callIndex += 1;
        if (callIndex > config.maxCallsPerRun) {
          callLimitExceeded = true;
          recordStat(name, 'denied');
          throw new KernelError('codemode_call_limit_exceeded', {
            detail: `run_code exceeded maxCallsPerRun (${config.maxCallsPerRun})`,
          });
        }

        const derivedCallId = `${outerCallId}:cm-${callIndex}`;
        const childContext = parentExecution === undefined
          ? undefined
          : {
            ...parentExecution,
            callId: derivedCallId,
            parentCallId: outerCallId,
            signal: callContext.signal,
            scope: { active: true },
          };

        let childDispatched = false;
        const invoke = () => deps.kernel.call(name, toolArgs, {
          callId: derivedCallId,
          parentCallId: outerCallId,
          signal: callContext.signal,
          ...(context.sessionId === undefined ? {} : { sessionId: context.sessionId }),
          ...(context.runId === undefined ? {} : { runId: context.runId }),
          ...(context.executionId === undefined ? {} : { executionId: context.executionId }),
          ...(context.userSeq === undefined ? {} : { userSeq: context.userSeq }),
          ...(context.parentRunId === undefined ? {} : { parentRunId: context.parentRunId }),
          ...(context.parentExecutionId === undefined ? {} : { parentExecutionId: context.parentExecutionId }),
          ...(parentExecution?.onBeforeChildExecute === undefined
            ? {}
            : {
              onBeforeExecute: () => {
                childDispatched = true;
                return parentExecution.onBeforeChildExecute!(name, derivedCallId);
              },
            }),
        });

        try {
          const result = childContext === undefined
            ? await invoke()
            : await withKernelExecutionContext(childContext, invoke);
          if (childDispatched) parentExecution?.onChildSettled?.(derivedCallId);
          recordStat(name, 'ok');
          return result;
        } catch (error) {
          const code = error instanceof KernelError ? error.code : 'tool_failed';
          if (childDispatched) {
            parentExecution?.onChildOutcome?.(derivedCallId, callContext.signal.aborted ? 'aborted' : 'failed', code);
          }
          recordStat(name, isDenialCode(code) ? 'denied' : 'failed');
          throw error;
        } finally {
          if (childContext !== undefined) {
            childContext.scope.active = false;
          }
        }
      };

      const maxBytes = resultLimit(context.config);
      const result = await sandbox.execute({
        source: code,
        filename: 'run_code.js',
        tools: availableTools,
        callTool,
        storeSnapshot,
        maxOutputBytes: Math.min(32 * 1024, maxBytes),
        memoryLimitBytes: config.memoryLimitBytes,
        ...(context.signal === undefined ? {} : { signal: context.signal }),
      });

      const callsSummary: CodemodeCallsSummary = {
        totalCalls: callIndex,
        durationMs: result.durationMs,
        tools: [...stats.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([tool, s]) => ({ tool, calls: s.calls, ok: s.ok, failed: s.failed, denied: s.denied })),
      };

      if (!result.ok) {
        const errorInfo = result.error ?? { code: 'codemode_runtime_error', message: 'Code Mode execution failed' };
        const detailParts = [errorInfo.message];
        if (errorInfo.stack !== undefined && errorInfo.stack.trim() !== '') {
          detailParts.push(errorInfo.stack.trim());
        }
        if (result.output !== '') {
          detailParts.push(`Output before error:\n${result.output}`);
        }
        if (callsSummary.totalCalls > 0) {
          const perTool = callsSummary.tools
            .map((t) => `${t.tool}:${t.calls} (ok=${t.ok}, failed=${t.failed}, denied=${t.denied})`)
            .join(', ');
          detailParts.push(`Nested calls before error: total=${callsSummary.totalCalls} (${perTool})`);
        }
        const code = callLimitExceeded ? 'codemode_call_limit_exceeded' : errorInfo.code;
        throw new KernelError(code, {
          detail: truncateUtf8(detailParts.join('\n'), maxBytes).text,
        });
      }

      const effectiveMaxBytes = result.maxOutputTokens !== undefined
        ? Math.min(maxBytes, Math.max(128, result.maxOutputTokens * 4))
        : maxBytes;
      let text = formatSummaryText(
        result.output,
        Object.hasOwn(result, 'returnValue'),
        result.returnValue,
        effectiveMaxBytes,
      );

      let persistedImages: ImageReference[] | undefined;
      if (result.images.length > 0) {
        if (deps.media !== undefined && deps.supportsImages?.() === true) {
          const refs: ImageReference[] = [];
          for (const image of result.images) {
            const buffer = Buffer.from(image.data, 'base64');
            refs.push(await deps.media.put(buffer, 'file', context.signal));
          }
          persistedImages = refs;
        } else {
          text = `${text}\n[${result.images.length} image(s) omitted: image input is not enabled for this session/model]`;
        }
      }

      if (result.storeWrites !== undefined) {
        await commitStoreWrites(deps.sessionDirectory, effectiveSessionId, storeSnapshot, result.storeWrites);
      }

      if (persistedImages !== undefined && persistedImages.length > 0) {
        return {
          kind: 'image_result',
          text,
          images: persistedImages,
          callsSummary,
        };
      }
      return {
        text,
        callsSummary,
      };
    },
  };
}

/**
 * Plugin wrapper registering `run_code` on a `Kernel`.
 *
 * @experimental
 */
export function createCodeModePlugin(deps: CodeModeToolDeps): Plugin<Kernel> {
  return {
    name: 'code-mode',
    setup(kernel) {
      return kernel.register(createCodeModeTool({ ...deps, kernel }));
    },
  };
}
