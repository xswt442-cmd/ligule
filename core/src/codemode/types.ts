/**
 * Shared contracts for the QuickJS-WASM Code Mode sandbox engine.
 *
 * @experimental Introduced in v0.1.7; contract may evolve before v0.2.0.
 */

/**
 * Validated options parsed from an optional leading `// @options: {...}` directive.
 *
 * @experimental
 */
export interface CodemodeSourceOptions {
  readonly max_output_tokens?: number;
  readonly timeout_ms?: number;
}

/**
 * Result of parsing a Code Mode script source string.
 *
 * @experimental
 */
export interface ParsedCodemodeSource {
  readonly code: string;
  readonly options: CodemodeSourceOptions;
  readonly hasOptionsDirective: boolean;
}

/**
 * Read-only tool descriptor exposed to sandboxed scripts via `ALL_TOOLS`.
 *
 * @experimental
 */
export interface CodemodeToolDescriptor {
  readonly name: string;
  readonly description: string;
}

/**
 * Validated image block emitted by `image(item)` inside the sandbox.
 *
 * @experimental
 */
export interface CodemodeImageItem {
  readonly mediaType: string;
  readonly data: string;
}

/**
 * Bounded store delta returned only when a script finishes with `ok: true`.
 *
 * @experimental
 */
export interface CodemodeStoreWrites {
  readonly set: Readonly<Record<string, unknown>>;
  readonly delete: readonly string[];
}

/**
 * Structured error returned when Code Mode execution fails.
 *
 * @experimental
 */
export type CodemodeErrorCode =
  | 'codemode_source_invalid'
  | 'codemode_runtime_error'
  | 'codemode_syntax_error'
  | 'codemode_oom'
  | 'codemode_timeout'
  | 'codemode_cancelled'
  | 'codemode_deadlock'
  | 'codemode_output_limit'
  | 'codemode_store_limit'
  | 'codemode_worker_error';

/**
 * Error payload produced by a failed Code Mode execution.
 *
 * @experimental
 */
export interface CodemodeExecutionError {
  readonly code: CodemodeErrorCode;
  readonly message: string;
  readonly stack?: string;
}

/**
 * Limits enforced inside the QuickJS-WASM worker thread.
 *
 * @experimental
 */
export interface CodemodeLimits {
  readonly memoryLimitBytes: number;
  readonly maxStackSizeBytes: number;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly maxStoreValueBytes: number;
  readonly maxStoreTotalBytes: number;
  readonly maxImageCount: number;
  readonly maxImageBytes: number;
}

/**
 * Default resource limits for Code Mode execution.
 *
 * @experimental
 */
export const DEFAULT_CODEMODE_LIMITS: CodemodeLimits = Object.freeze({
  memoryLimitBytes: 64 * 1024 * 1024,
  maxStackSizeBytes: 1 * 1024 * 1024,
  timeoutMs: 30_000,
  maxOutputBytes: 32 * 1024,
  maxStoreValueBytes: 256 * 1024,
  maxStoreTotalBytes: 1024 * 1024,
  maxImageCount: 4,
  maxImageBytes: 8 * 1024 * 1024,
});

/**
 * Configuration for `CodemodeSandbox`.
 *
 * @experimental
 */
export interface CodemodeSandboxOptions {
  readonly maxConcurrency?: number;
  readonly memoryLimitBytes?: number;
  readonly maxStackSizeBytes?: number;
  readonly defaultTimeoutMs?: number;
  readonly maxTimeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly maxStoreValueBytes?: number;
  readonly maxStoreTotalBytes?: number;
  readonly maxImageCount?: number;
  readonly maxImageBytes?: number;
}

/**
 * Tool invocation callback passed to `CodemodeSandbox.execute()`.
 *
 * @experimental
 */
export type CodemodeToolCaller = (
  name: string,
  args: unknown,
  context: { readonly signal: AbortSignal },
) => Promise<unknown>;

/**
 * Request payload for `CodemodeSandbox.execute()`.
 *
 * @experimental
 */
export interface CodemodeExecuteRequest {
  readonly source: string;
  readonly filename?: string;
  readonly tools: readonly CodemodeToolDescriptor[];
  readonly callTool: CodemodeToolCaller;
  readonly storeSnapshot?: Readonly<Record<string, unknown>>;
  readonly timeoutMs?: number;
  readonly maxOutputTokens?: number;
  readonly maxOutputBytes?: number;
  readonly memoryLimitBytes?: number;
  readonly signal?: AbortSignal;
}

/**
 * Outcome returned by `CodemodeSandbox.execute()`.
 *
 * @experimental
 */
export interface CodemodeExecuteResult {
  readonly ok: boolean;
  readonly exited: boolean;
  readonly output: string;
  readonly returnValue?: unknown;
  readonly images: readonly CodemodeImageItem[];
  readonly toolCallCount: number;
  readonly durationMs: number;
  readonly maxOutputTokens?: number;
  readonly storeWrites?: CodemodeStoreWrites;
  readonly error?: CodemodeExecutionError;
}

/** @internal */
export interface CodemodeWorkerData {
  readonly code: string;
  readonly filename: string;
  readonly allTools: readonly CodemodeToolDescriptor[];
  readonly storeSnapshot: Readonly<Record<string, unknown>>;
  readonly limits: CodemodeLimits;
  readonly interruptBuffer: SharedArrayBuffer;
}

/** @internal */
export type CodemodeWorkerMessage =
  | {
    readonly type: 'tool_call';
    readonly id: number;
    readonly name: string;
    readonly argsJson: string;
  }
  | {
    readonly type: 'done';
    readonly ok: boolean;
    readonly exited: boolean;
    readonly output: string;
    readonly hasReturnValue: boolean;
    readonly returnValueJson?: string;
    readonly images: readonly CodemodeImageItem[];
    readonly toolCallCount: number;
    readonly storeWrites?: CodemodeStoreWrites;
    readonly error?: CodemodeExecutionError;
  };

/** @internal */
export type CodemodeParentMessage = {
  readonly type: 'tool_result';
  readonly id: number;
  readonly ok: boolean;
  readonly valueJson?: string;
  readonly errorMessage?: string;
};
