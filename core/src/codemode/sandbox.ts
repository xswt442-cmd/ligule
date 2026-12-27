/**
 * Host-side manager for isolated QuickJS-WASM Code Mode worker threads.
 * Enforces bounded concurrency and releases slots only after Worker exit.
 *
 * @experimental Introduced in v0.1.7; contract may evolve before v0.2.0.
 */
import { Worker } from 'node:worker_threads';
import { KernelError } from '../errors.js';
import { parseCodemodeSource } from './source.js';
import {
  DEFAULT_CODEMODE_LIMITS,
  type CodemodeExecuteRequest,
  type CodemodeExecuteResult,
  type CodemodeLimits,
  type CodemodeParentMessage,
  type CodemodeSandboxOptions,
  type CodemodeWorkerData,
  type CodemodeWorkerMessage,
} from './types.js';

const WORKER_MODULE_URL = new URL('./worker.js', import.meta.url);
const INTERRUPT_GRACE_MS = 120;
const TOOL_SETTLE_GRACE_MS = 5_000;
const DEFAULT_MAX_CONCURRENCY = 4;
const DEFAULT_MAX_TIMEOUT_MS = 60_000;

function requirePositiveInt(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new KernelError('codemode_config_invalid', {
      detail: `${name} must be a positive integer`,
    });
  }
  return value;
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof KernelError) {
    return error.detail === undefined ? error.code : `${error.code}: ${error.detail}`;
  }
  if (error instanceof Error) {
    return error.message || error.name;
  }
  return String(error);
}

/**
 * Runs Code Mode scripts in isolated QuickJS-WASM worker threads with hard limits.
 *
 * @experimental
 */
export class CodemodeSandbox {
  readonly #maxConcurrency: number;
  readonly #baseLimits: CodemodeLimits;
  readonly #maxTimeoutMs: number;
  #activeWorkers = 0;
  readonly #waiters: Array<() => void> = [];

  constructor(options: CodemodeSandboxOptions = {}) {
    this.#maxConcurrency = requirePositiveInt(options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY, 'maxConcurrency');
    this.#maxTimeoutMs = requirePositiveInt(options.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT_MS, 'maxTimeoutMs');
    const defaultTimeoutMs = requirePositiveInt(
      options.defaultTimeoutMs ?? DEFAULT_CODEMODE_LIMITS.timeoutMs,
      'defaultTimeoutMs',
    );
    this.#baseLimits = Object.freeze({
      memoryLimitBytes: requirePositiveInt(
        options.memoryLimitBytes ?? DEFAULT_CODEMODE_LIMITS.memoryLimitBytes,
        'memoryLimitBytes',
      ),
      maxStackSizeBytes: requirePositiveInt(
        options.maxStackSizeBytes ?? DEFAULT_CODEMODE_LIMITS.maxStackSizeBytes,
        'maxStackSizeBytes',
      ),
      timeoutMs: Math.min(defaultTimeoutMs, this.#maxTimeoutMs),
      maxOutputBytes: requirePositiveInt(
        options.maxOutputBytes ?? DEFAULT_CODEMODE_LIMITS.maxOutputBytes,
        'maxOutputBytes',
      ),
      maxStoreValueBytes: requirePositiveInt(
        options.maxStoreValueBytes ?? DEFAULT_CODEMODE_LIMITS.maxStoreValueBytes,
        'maxStoreValueBytes',
      ),
      maxStoreTotalBytes: requirePositiveInt(
        options.maxStoreTotalBytes ?? DEFAULT_CODEMODE_LIMITS.maxStoreTotalBytes,
        'maxStoreTotalBytes',
      ),
      maxImageCount: requirePositiveInt(
        options.maxImageCount ?? DEFAULT_CODEMODE_LIMITS.maxImageCount,
        'maxImageCount',
      ),
      maxImageBytes: requirePositiveInt(
        options.maxImageBytes ?? DEFAULT_CODEMODE_LIMITS.maxImageBytes,
        'maxImageBytes',
      ),
    });
  }

  get activeWorkers(): number {
    return this.#activeWorkers;
  }

  get queuedExecutions(): number {
    return this.#waiters.length;
  }

  get maxConcurrency(): number {
    return this.#maxConcurrency;
  }

  async #acquireSlot(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new KernelError('loop_cancelled');
    }
    if (this.#activeWorkers < this.#maxConcurrency) {
      this.#activeWorkers += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const waiter = (): void => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = (): void => {
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        reject(new KernelError('loop_cancelled'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#waiters.push(waiter);
    });
  }

  #releaseSlot(): void {
    const next = this.#waiters.shift();
    if (next !== undefined) {
      // Hand the slot directly to the next queued execution without opening a gap.
      next();
      return;
    }
    this.#activeWorkers = Math.max(0, this.#activeWorkers - 1);
  }

  /**
   * Execute a Code Mode script in a fresh QuickJS-WASM worker thread.
   * Rejects invalid source directives before allocating a worker slot.
   *
   * @experimental
   */
  async execute(request: CodemodeExecuteRequest): Promise<CodemodeExecuteResult> {
    const parsed = parseCodemodeSource(request.source);
    const requestedTimeout = request.timeoutMs ?? parsed.options.timeout_ms ?? this.#baseLimits.timeoutMs;
    const effectiveTimeoutMs = Math.min(requirePositiveInt(requestedTimeout, 'timeoutMs'), this.#maxTimeoutMs);
    const effectiveOutputBytes = request.maxOutputBytes === undefined
      ? this.#baseLimits.maxOutputBytes
      : requirePositiveInt(request.maxOutputBytes, 'maxOutputBytes');
    const effectiveMemoryBytes = request.memoryLimitBytes === undefined
      ? this.#baseLimits.memoryLimitBytes
      : requirePositiveInt(request.memoryLimitBytes, 'memoryLimitBytes');
    const maxOutputTokens = request.maxOutputTokens ?? parsed.options.max_output_tokens;

    await this.#acquireSlot(request.signal);

    const startedAt = Date.now();
    const interruptBuffer = new SharedArrayBuffer(4);
    const interruptView = new Int32Array(interruptBuffer);
    const toolAbort = new AbortController();
    const limits: CodemodeLimits = {
      ...this.#baseLimits,
      timeoutMs: effectiveTimeoutMs,
      maxOutputBytes: effectiveOutputBytes,
      memoryLimitBytes: effectiveMemoryBytes,
    };

    const workerData: CodemodeWorkerData = {
      code: parsed.code,
      filename: request.filename ?? 'codemode.js',
      allTools: request.tools.map((tool) => ({ name: tool.name, description: tool.description })),
      storeSnapshot: request.storeSnapshot ?? {},
      limits,
      interruptBuffer,
    };

    let worker: Worker;
    try {
      worker = new Worker(WORKER_MODULE_URL, { workerData });
    } catch (error) {
      this.#releaseSlot();
      throw new KernelError('codemode_worker_spawn_failed', {
        cause: error,
        detail: formatErrorMessage(error),
      });
    }

    return await new Promise<CodemodeExecuteResult>((resolve) => {
      let doneMessage: CodemodeWorkerMessage | null = null;
      let workerError: Error | null = null;
      let terminateReason: 'timeout' | 'cancelled' | null = null;
      let stopRequested = false;
      let workerTerminated = false;
      let forceTimer: ReturnType<typeof setTimeout> | undefined;
      let finalized = false;
      const inFlightCalls = new Set<Promise<void>>();

      const clearTimers = (): void => {
        clearTimeout(timeoutTimer);
        if (forceTimer !== undefined) {
          clearTimeout(forceTimer);
          forceTimer = undefined;
        }
      };

      const terminateWorker = (): void => {
        if (workerTerminated || finalized) return;
        workerTerminated = true;
        worker.terminate().catch((error: unknown) => {
          if (!finalized) workerError = error instanceof Error ? error : new Error(String(error));
        });
      };

      const triggerStop = (reason: 'timeout' | 'cancelled'): void => {
        if (terminateReason === null) terminateReason = reason;
        Atomics.store(interruptView, 0, reason === 'timeout' ? 2 : 1);
        toolAbort.abort();
        if (!stopRequested) {
          stopRequested = true;
          // Give QuickJS a brief chance to return cleanly via interrupt handler, then force-terminate.
          forceTimer = setTimeout(() => {
            terminateWorker();
          }, INTERRUPT_GRACE_MS);
          forceTimer.unref?.();
        }
      };

      const onAbort = (): void => {
        triggerStop('cancelled');
      };

      const timeoutTimer = setTimeout(() => {
        triggerStop('timeout');
      }, effectiveTimeoutMs);
      timeoutTimer.unref?.();

      request.signal?.addEventListener('abort', onAbort, { once: true });

      if (request.signal?.aborted) {
        triggerStop('cancelled');
      }

      const sendToWorker = (message: CodemodeParentMessage): void => {
        if (stopRequested || workerTerminated || finalized) return;
        try {
          worker.postMessage(message);
        } catch (error) {
          const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
          if (code !== 'ERR_WORKER_NOT_RUNNING' && code !== 'ERR_CLOSED') {
            workerError = error instanceof Error ? error : new Error(String(error));
            terminateWorker();
          }
        }
      };

      worker.on('message', (raw: CodemodeWorkerMessage) => {
        if (raw.type === 'tool_call') {
          let callPromise: Promise<void>;
          callPromise = Promise.resolve()
            .then(() => {
              let args: unknown;
              try {
                args = JSON.parse(raw.argsJson) as unknown;
              } catch (error) {
                throw new Error(`Invalid JSON tool arguments: ${formatErrorMessage(error)}`);
              }
              return request.callTool(raw.name, args, { signal: toolAbort.signal });
            })
            .then((value) => {
              if (value === undefined) {
                sendToWorker({ type: 'tool_result', id: raw.id, ok: true });
                return;
              }
              const valueJson = JSON.stringify(value);
              if (valueJson === undefined) {
                sendToWorker({
                  type: 'tool_result',
                  id: raw.id,
                  ok: false,
                  errorMessage: 'Tool result is not JSON-serializable',
                });
                return;
              }
              sendToWorker({ type: 'tool_result', id: raw.id, ok: true, valueJson });
            })
            .catch((error: unknown) => {
              sendToWorker({
                type: 'tool_result',
                id: raw.id,
                ok: false,
                errorMessage: formatErrorMessage(error),
              });
            })
            .finally(() => {
              inFlightCalls.delete(callPromise);
            });
          inFlightCalls.add(callPromise);
          return;
        }

        if (raw.type === 'done') {
          doneMessage = raw;
          clearTimers();
          stopRequested = true;
          terminateWorker();
        }
      });

      worker.on('error', (error) => {
        workerError = error;
        clearTimers();
        stopRequested = true;
        terminateWorker();
      });

      worker.once('exit', (exitCode) => {
        void (async () => {
          finalized = true;
          clearTimers();
          request.signal?.removeEventListener('abort', onAbort);
          toolAbort.abort();

          if (inFlightCalls.size > 0) {
            let settleTimer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
              Promise.allSettled([...inFlightCalls]),
              new Promise<void>((resolveWait) => {
                settleTimer = setTimeout(resolveWait, TOOL_SETTLE_GRACE_MS);
                settleTimer.unref?.();
              }),
            ]);
            if (settleTimer !== undefined) clearTimeout(settleTimer);
          }

          const unsettledCount = inFlightCalls.size;
          // Release slot only after the worker thread exits and dispatched host calls settle (or grace expires).
          this.#releaseSlot();

          const durationMs = Date.now() - startedAt;
          if (unsettledCount > 0) {
            const doneOutput = doneMessage !== null && doneMessage.type === 'done' ? doneMessage.output : '';
            const doneImages = doneMessage !== null && doneMessage.type === 'done' ? doneMessage.images : [];
            const doneToolCalls = doneMessage !== null && doneMessage.type === 'done' ? doneMessage.toolCallCount : 0;
            const code = terminateReason === 'timeout'
              ? 'codemode_timeout'
              : terminateReason === 'cancelled'
                ? 'codemode_cancelled'
                : 'codemode_runtime_error';
            const prefix = doneMessage !== null && doneMessage.type === 'done' && !doneMessage.ok && doneMessage.error !== undefined
              ? `${doneMessage.error.message}; `
              : '';
            resolve({
              ok: false,
              exited: false,
              output: doneOutput,
              images: doneImages,
              toolCallCount: doneToolCalls,
              durationMs,
              ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
              error: {
                code,
                message: `${prefix}${unsettledCount} nested host tool call(s) did not finish cleanup within ${TOOL_SETTLE_GRACE_MS} ms`,
              },
            });
            return;
          }

          if (doneMessage !== null && doneMessage.type === 'done') {
            let returnValue: unknown;
            let hasReturnValue = doneMessage.hasReturnValue;
            if (doneMessage.hasReturnValue && doneMessage.returnValueJson !== undefined) {
              try {
                returnValue = JSON.parse(doneMessage.returnValueJson) as unknown;
              } catch (error) {
                hasReturnValue = false;
                resolve({
                  ok: false,
                  exited: false,
                  output: doneMessage.output,
                  images: doneMessage.images,
                  toolCallCount: doneMessage.toolCallCount,
                  durationMs,
                  ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
                  error: {
                    code: 'codemode_runtime_error',
                    message: `Invalid return value JSON: ${formatErrorMessage(error)}`,
                  },
                });
                return;
              }
            }
            resolve({
              ok: doneMessage.ok,
              exited: doneMessage.exited,
              output: doneMessage.output,
              ...(hasReturnValue ? { returnValue } : {}),
              images: doneMessage.images,
              toolCallCount: doneMessage.toolCallCount,
              durationMs,
              ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
              ...(doneMessage.ok && doneMessage.storeWrites !== undefined ? { storeWrites: doneMessage.storeWrites } : {}),
              ...(doneMessage.error === undefined ? {} : { error: doneMessage.error }),
            });
            return;
          }

          if (terminateReason === 'cancelled') {
            resolve({
              ok: false,
              exited: false,
              output: '',
              images: [],
              toolCallCount: 0,
              durationMs,
              ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
              error: {
                code: 'codemode_cancelled',
                message: 'Script execution cancelled',
              },
            });
            return;
          }

          if (terminateReason === 'timeout') {
            resolve({
              ok: false,
              exited: false,
              output: '',
              images: [],
              toolCallCount: 0,
              durationMs,
              ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
              error: {
                code: 'codemode_timeout',
                message: `Script exceeded timeout of ${effectiveTimeoutMs} ms`,
              },
            });
            return;
          }

          resolve({
            ok: false,
            exited: false,
            output: '',
            images: [],
            toolCallCount: 0,
            durationMs,
            ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
            error: {
              code: 'codemode_worker_error',
              message: workerError !== null
                ? workerError.message
                : `Code Mode worker exited unexpectedly with code ${exitCode}`,
            },
          });
        })();
      });
    });
  }
}
