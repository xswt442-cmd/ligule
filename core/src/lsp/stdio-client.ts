/**
 * Bounded `Content-Length` JSON-RPC 2.0 stdio transport for LSP servers.
 * Reuses Windows Job Object (`win32-job.ts`) and POSIX process groups (`mcp-posix.ts`)
 * so server process trees are cleaned up reliably on close, timeout, or revocation.
 *
 * @experimental Introduced in v0.1.7; contract may evolve before v0.2.0.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createOwnedProcessJob, type OwnedProcessJob } from '../capability/win32-job.js';
import { KernelError } from '../errors.js';

export const MAX_LSP_FRAME_BYTES = 8 * 1024 * 1024;
const HEADER_SEPARATOR = Buffer.from('\r\n\r\n', 'ascii');
const MAX_HEADER_BYTES = 16 * 1024;
const POSIX_LAUNCHER_PATH = fileURLToPath(new URL('../capability/mcp-posix.js', import.meta.url));
const SHUTDOWN_GRACE_MS = 1_500;

export interface LspFrameDecoder {
  push(chunk: Buffer): unknown[];
}

/**
 * Incremental decoder enforcing strict `Content-Length` framing and a hard 8 MiB ceiling.
 *
 * @experimental
 */
export function createLspFrameDecoder(maxFrameBytes: number = MAX_LSP_FRAME_BYTES): LspFrameDecoder {
  let buffered: Buffer = Buffer.alloc(0);

  return {
    push(chunk: Buffer): unknown[] {
      buffered = buffered.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffered, chunk]);
      const messages: unknown[] = [];

      while (true) {
        const sepIndex = buffered.indexOf(HEADER_SEPARATOR);
        if (sepIndex === -1) {
          if (buffered.length > MAX_HEADER_BYTES) {
            buffered = Buffer.alloc(0);
            throw new KernelError('lsp_frame_invalid', {
              detail: `LSP header exceeded ${MAX_HEADER_BYTES} bytes without delimiter`,
            });
          }
          break;
        }
        const headerText = buffered.subarray(0, sepIndex).toString('ascii');
        let contentLength: number | undefined;
        for (const line of headerText.split('\r\n')) {
          const colon = line.indexOf(':');
          if (colon === -1) continue;
          const name = line.slice(0, colon).trim().toLowerCase();
          if (name !== 'content-length') continue;
          const rawLength = line.slice(colon + 1).trim();
          if (!/^\d+$/.test(rawLength)) {
            buffered = Buffer.alloc(0);
            throw new KernelError('lsp_frame_invalid', { detail: `invalid Content-Length: ${rawLength}` });
          }
          contentLength = Number(rawLength);
        }
        if (contentLength === undefined || !Number.isSafeInteger(contentLength) || contentLength < 0) {
          buffered = Buffer.alloc(0);
          throw new KernelError('lsp_frame_invalid', { detail: 'missing Content-Length header' });
        }
        if (contentLength > maxFrameBytes) {
          buffered = Buffer.alloc(0);
          throw new KernelError('lsp_frame_too_large', {
            detail: `LSP frame Content-Length ${contentLength} exceeds limit ${maxFrameBytes}`,
          });
        }
        const bodyStart = sepIndex + HEADER_SEPARATOR.length;
        const bodyEnd = bodyStart + contentLength;
        if (buffered.length < bodyEnd) break;

        const bodyText = buffered.subarray(bodyStart, bodyEnd).toString('utf8');
        buffered = buffered.subarray(bodyEnd);
        let parsed: unknown;
        try {
          parsed = JSON.parse(bodyText);
        } catch (error) {
          throw new KernelError('lsp_frame_invalid', {
            cause: error,
            detail: 'LSP frame body is not valid JSON',
          });
        }
        messages.push(parsed);
      }
      return messages;
    },
  };
}

/**
 * Encode a JSON-RPC payload with its `Content-Length` header.
 *
 * @experimental
 */
export function encodeLspFrame(payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  if (body.length > MAX_LSP_FRAME_BYTES) {
    throw new KernelError('lsp_frame_too_large', {
      detail: `outgoing LSP frame ${body.length} exceeds limit ${MAX_LSP_FRAME_BYTES}`,
    });
  }
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
  return Buffer.concat([header, body]);
}

export interface LspSpawnedProcess {
  readonly pid: number | undefined;
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  kill(signal?: NodeJS.Signals): void;
  readonly onExit?: (listener: (code: number | null, signal: NodeJS.Signals | null) => void) => void;
  readonly onError?: (listener: (error: Error) => void) => void;
}

export type LspProcessSpawner = (spec: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
}) => LspSpawnedProcess | undefined | Promise<LspSpawnedProcess | undefined>;

export interface LspStdioClientOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly requestTimeoutMs: number;
  readonly maxFrameBytes?: number;
  readonly spawnProcess?: LspProcessSpawner;
  readonly onNotification?: (method: string, params: unknown) => void;
  readonly onFatalError?: (error: Error) => void;
}

export interface LspStdioClient {
  readonly pid: number | undefined;
  readonly alive: boolean;
  request<T = unknown>(method: string, params?: unknown, options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal }): Promise<T>;
  notify(method: string, params?: unknown): void;
  close(): Promise<void>;
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cleanupSignal?: () => void;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Spawn and manage a stdio LSP server process with process-tree cleanup.
 *
 * @experimental
 */
export async function createLspStdioClient(options: LspStdioClientOptions): Promise<LspStdioClient> {
  const spawnEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...(options.env ?? {}),
  };

  let proc: LspSpawnedProcess | undefined;
  let winJob: OwnedProcessJob | undefined;
  const isPosix = process.platform !== 'win32';
  let usingCustomSpawner = false;

  try {
    if (options.spawnProcess !== undefined) {
      const custom = await options.spawnProcess({
        command: options.command,
        args: options.args,
        cwd: options.cwd,
        ...(options.env === undefined ? {} : { env: options.env }),
      });
      if (custom !== undefined) {
        proc = custom;
        usingCustomSpawner = true;
      }
    }
    if (proc === undefined) {
      if (isPosix) {
        const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [POSIX_LAUNCHER_PATH, options.command, ...options.args], {
          cwd: options.cwd,
          env: spawnEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        proc = {
          pid: child.pid,
          stdin: child.stdin,
          stdout: child.stdout,
          stderr: child.stderr,
          kill: (sig) => { child.kill(sig); },
          onExit: (cb) => { child.once('exit', cb); },
          onError: (cb) => { child.once('error', cb); },
        };
      } else {
        winJob = await createOwnedProcessJob({ assignCurrentProcess: false });
        const child: ChildProcessWithoutNullStreams = spawn(options.command, [...options.args], {
          cwd: options.cwd,
          env: spawnEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
        if (child.pid !== undefined) {
          winJob.assignPid(child.pid);
        }
        proc = {
          pid: child.pid,
          stdin: child.stdin,
          stdout: child.stdout,
          stderr: child.stderr,
          kill: (sig) => { child.kill(sig); },
          onExit: (cb) => { child.once('exit', cb); },
          onError: (cb) => { child.once('error', cb); },
        };
      }
    }
  } catch (error) {
    winJob?.close();
    const errno = (error as NodeJS.ErrnoException).code;
    throw new KernelError(errno === 'ENOENT' ? 'lsp_server_unavailable' : 'lsp_server_spawn_failed', {
      cause: error,
      detail: `failed to spawn LSP server "${options.command}": ${error instanceof Error ? error.message : String(error)}`,
    });
  }

  let closed = false;
  let exited = false;
  let posixGroupKilled = false;
  let processTreeCleaned = false;
  let nextId = 1;
  let closePromise: Promise<void> | undefined;
  const pending = new Map<number, PendingRequest>();
  const decoder = createLspFrameDecoder(options.maxFrameBytes ?? MAX_LSP_FRAME_BYTES);
  const stderrChunks: string[] = [];
  let stderrBytes = 0;

  const killProcessTree = (): void => {
    if (usingCustomSpawner) {
      if (!processTreeCleaned) {
        processTreeCleaned = true;
        proc.kill('SIGKILL');
      }
      return;
    }
    if (winJob !== undefined) {
      winJob.close();
      winJob = undefined;
      return;
    }
    if (proc.pid !== undefined && !posixGroupKilled) {
      posixGroupKilled = true;
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH' && !exited) {
          proc.kill('SIGKILL');
        }
      }
    }
  };

  const failAllPending = (error: Error): void => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.cleanupSignal?.();
      pending.delete(id);
      entry.reject(error);
    }
  };

  const isStdinDestroyed = (): boolean => Boolean((proc.stdin as { destroyed?: boolean }).destroyed);

  const writeFrame = (payload: unknown): void => {
    if (closed || exited || isStdinDestroyed()) {
      throw new KernelError('lsp_client_closed', { detail: 'LSP stdio client is closed' });
    }
    proc.stdin.write(encodeLspFrame(payload));
  };

  const handleServerMessage = (raw: unknown): void => {
    if (!isObjectRecord(raw)) return;

    // Response to a client->server request.
    if (typeof raw.id === 'number' && (Object.hasOwn(raw, 'result') || Object.hasOwn(raw, 'error'))) {
      const entry = pending.get(raw.id);
      if (entry === undefined) return;
      pending.delete(raw.id);
      clearTimeout(entry.timer);
      entry.cleanupSignal?.();
      if (Object.hasOwn(raw, 'error') && raw.error !== undefined) {
        const errObj = isObjectRecord(raw.error) ? raw.error : {};
        const message = typeof errObj.message === 'string' ? errObj.message : 'LSP request failed';
        entry.reject(new KernelError('lsp_request_failed', { detail: message }));
      } else {
        entry.resolve(raw.result);
      }
      return;
    }

    // Server->client request requiring a response.
    if (typeof raw.method === 'string' && raw.id !== undefined) {
      if (raw.method === 'workspace/configuration') {
        writeFrame({ jsonrpc: '2.0', id: raw.id, result: [] });
      } else if (raw.method === 'client/registerCapability' || raw.method === 'window/workDoneProgress/create') {
        writeFrame({ jsonrpc: '2.0', id: raw.id, result: null });
      } else {
        writeFrame({
          jsonrpc: '2.0',
          id: raw.id,
          error: { code: -32601, message: `Method not implemented: ${raw.method}` },
        });
      }
      return;
    }

    // Server->client notification.
    if (typeof raw.method === 'string') {
      options.onNotification?.(raw.method, raw.params);
    }
  };

  const terminateForProtocolError = (error: Error): void => {
    closed = true;
    failAllPending(error);
    killProcessTree();
    options.onFatalError?.(error);
  };

  proc.stdin.on('error', (error: Error) => {
    if (closed) return;
    const wrapped = new KernelError('lsp_server_error', {
      cause: error,
      detail: `LSP server stdin error: ${error.message}`,
    });
    terminateForProtocolError(wrapped);
  });

  proc.stdout.on('data', (chunk: Buffer) => {
    try {
      const messages = decoder.push(chunk);
      for (const message of messages) {
        handleServerMessage(message);
      }
    } catch (error) {
      const wrapped = error instanceof KernelError
        ? error
        : new KernelError('lsp_frame_invalid', { cause: error, detail: String(error) });
      terminateForProtocolError(wrapped);
    }
  });

  proc.stderr.on('data', (chunk: Buffer) => {
    if (stderrBytes >= 8 * 1024) return;
    const text = chunk.toString('utf8');
    stderrChunks.push(text);
    stderrBytes += chunk.length;
  });

  const exitPromise = new Promise<void>((resolve) => {
    let settled = false;
    const onError = (error: Error): void => {
      if (settled) return;
      settled = true;
      exited = true;
      const errno = (error as NodeJS.ErrnoException).code;
      const detail = errno === 'ENOENT'
        ? `LSP server executable "${options.command}" not found`
        : `LSP server process error: ${error.message}`;
      failAllPending(new KernelError(errno === 'ENOENT' ? 'lsp_server_unavailable' : 'lsp_server_error', {
        cause: error,
        detail,
      }));
      killProcessTree();
      resolve();
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      exited = true;
      if (!closed) {
        const stderrTail = stderrChunks.join('').trim();
        failAllPending(new KernelError('lsp_server_exited', {
          detail: `LSP server exited (code=${String(code)}, signal=${String(signal)})${stderrTail ? `: ${stderrTail}` : ''}`,
        }));
      }
      killProcessTree();
      resolve();
    };
    if (proc.onError !== undefined) proc.onError(onError);
    if (proc.onExit !== undefined) {
      proc.onExit(onExit);
    } else {
      proc.stdout.once('close', () => onExit(null, null));
    }
  });

  const request = async <T = unknown>(
    method: string,
    params?: unknown,
    reqOptions: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
  ): Promise<T> => {
    if (closed || exited) {
      throw new KernelError('lsp_client_closed', { detail: `cannot send ${method}: LSP client is closed` });
    }
    if (reqOptions.signal?.aborted) {
      throw new KernelError('loop_cancelled');
    }
    const id = nextId;
    nextId += 1;
    const timeoutMs = reqOptions.timeoutMs ?? options.requestTimeoutMs;

    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        cleanupSignal?.();
        reject(new KernelError('lsp_request_timeout', {
          detail: `LSP request "${method}" timed out after ${timeoutMs} ms`,
        }));
      }, timeoutMs);
      timer.unref?.();

      const onAbort = (): void => {
        pending.delete(id);
        clearTimeout(timer);
        reject(new KernelError('loop_cancelled'));
      };
      const cleanupSignal = reqOptions.signal === undefined
        ? undefined
        : () => reqOptions.signal?.removeEventListener('abort', onAbort);
      reqOptions.signal?.addEventListener('abort', onAbort, { once: true });

      pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        cleanupSignal,
      });

      try {
        writeFrame({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        cleanupSignal?.();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };

  const notify = (method: string, params?: unknown): void => {
    if (closed || exited) return;
    writeFrame({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
  };

  const close = async (): Promise<void> => {
    if (closePromise !== undefined) return await closePromise;
    closePromise = (async () => {
      if (!exited && !closed) {
        try {
          await request('shutdown', null, { timeoutMs: SHUTDOWN_GRACE_MS });
          notify('exit');
        } catch (error) {
          const code = error instanceof KernelError ? error.code : undefined;
          if (code !== 'lsp_request_timeout' && code !== 'lsp_client_closed' && code !== 'lsp_server_exited') {
            process.stderr.write(`lsp shutdown warning: ${error instanceof Error ? error.message : String(error)}\n`);
          }
        }
      }
      closed = true;
      failAllPending(new KernelError('lsp_client_closed', { detail: 'LSP client closed' }));
      if (!isStdinDestroyed()) {
        proc.stdin.end();
      }
      if (!exited) {
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          exitPromise,
          new Promise<void>((resolve) => {
            graceTimer = setTimeout(resolve, 400);
            graceTimer.unref?.();
          }),
        ]);
        if (graceTimer !== undefined) clearTimeout(graceTimer);
      }
      killProcessTree();
      if (!exited) {
        await exitPromise;
      }
    })();
    return await closePromise;
  };

  return {
    get pid() {
      return proc.pid;
    },
    get alive() {
      return !closed && !exited;
    },
    request,
    notify,
    close,
  };
}
