/**
 * Controlled turn-boundary atomic hot reload with automatic rollback.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import { KernelError } from '../kernel/error.js';
import { scanBeforeEnable } from '../security/shield.js';

/**
 * Built generation produced in an isolated staging context before swapping.
 *
 * @experimental
 */
export interface ReloadGeneration<T> {
  readonly value: T;
  readonly digest?: string;
  /** Optional files/directories scanned with AgentShield before committing this staged generation. */
  readonly securityTargets?: readonly string[];
  dispose(): void | Promise<void>;
}

/**
 * Diagnostic outcome returned from `RuntimeReloader.reload()`.
 *
 * @experimental
 */
export interface ReloadResult<T> {
  readonly ok: boolean;
  readonly version: number;
  readonly digest?: string;
  readonly waitedForTurn: boolean;
  readonly error?: { readonly code: string; readonly detail: string };
  readonly value: T;
}

/**
 * Options for `createRuntimeReloader`.
 *
 * @experimental
 */
export interface RuntimeReloaderOptions<T> {
  readonly initial: ReloadGeneration<T>;
  /** Returns true while a Turn is actively executing and reload must wait for settlement. */
  readonly isTurnActive?: () => boolean;
  /** Optional promise that resolves when the current active Turn reaches a settlement boundary. */
  readonly waitForTurnBoundary?: (signal: AbortSignal) => Promise<void>;
  /** Called synchronously during the swap window to update active pointers/catalogs. */
  readonly onCommit?: (next: T, previous: T, version: number) => void;
  /** Default timeout waiting for an active Turn boundary (ms). */
  readonly defaultWaitTimeoutMs?: number;
  /** Optional files/directories scanned with AgentShield before committing a reload. */
  readonly securityTargets?: readonly string[];
}

/**
 * Controller coordinating four-phase atomic hot reload:
 * 1. Build & validate in an isolated context.
 * 2. Wait for the active Turn settlement boundary (bounded by timeout).
 * 3. Synchronously swap the active generation pointer.
 * 4. Dispose the old generation in reverse; rollback the new generation on any earlier failure.
 *
 * @experimental
 */
export interface RuntimeReloader<T> {
  current(): T;
  version(): number;
  digest(): string | undefined;
  reload(
    build: () => Promise<ReloadGeneration<T>> | ReloadGeneration<T>,
    options?: { readonly timeoutMs?: number },
  ): Promise<ReloadResult<T>>;
  dispose(): Promise<void>;
}

function errorInfo(error: unknown): { readonly code: string; readonly detail: string } {
  if (error instanceof KernelError) {
    return { code: error.code, detail: error.detail ?? error.message };
  }
  return {
    code: 'runtime_reload_failed',
    detail: error instanceof Error ? error.message : String(error),
  };
}

async function waitWithTimeout(
  waitFn: ((signal: AbortSignal) => Promise<void>) | undefined,
  timeoutMs: number,
): Promise<boolean> {
  if (waitFn === undefined) return false;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new KernelError('runtime_reload_turn_timeout', {
          detail: `active turn did not settle within ${timeoutMs}ms`,
        }));
      }, timeoutMs);
      waitFn(controller.signal).then(resolve, reject);
    });
    return true;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    controller.abort();
  }
}

/**
 * Create a turn-boundary atomic reload controller.
 *
 * @experimental
 */
export function createRuntimeReloader<T>(options: RuntimeReloaderOptions<T>): RuntimeReloader<T> {
  let active: ReloadGeneration<T> = options.initial;
  let version = 1;
  let inFlight: Promise<ReloadResult<T>> | undefined;
  const defaultWaitTimeoutMs = options.defaultWaitTimeoutMs ?? 30_000;

  async function performReload(
    build: () => Promise<ReloadGeneration<T>> | ReloadGeneration<T>,
    timeoutMs: number,
  ): Promise<ReloadResult<T>> {
    // Phase 1: build and validate in isolation without touching active state.
    let staged: ReloadGeneration<T>;
    try {
      if (options.securityTargets && options.securityTargets.length > 0) {
        await scanBeforeEnable(options.securityTargets);
      }
      staged = await build();
      if (!staged || typeof staged.dispose !== 'function') {
        throw new KernelError('runtime_reload_invalid_generation');
      }
      if (staged.securityTargets && staged.securityTargets.length > 0) {
        try {
          await scanBeforeEnable(staged.securityTargets);
        } catch (scanError) {
          await staged.dispose();
          throw scanError;
        }
      }
    } catch (error) {
      return {
        ok: false,
        version,
        digest: active.digest,
        waitedForTurn: false,
        error: errorInfo(error),
        value: active.value,
      };
    }

    // Phase 2: wait for active Turn boundary if a Turn is running.
    let waitedForTurn = false;
    try {
      if (options.isTurnActive?.() === true) {
        if (options.waitForTurnBoundary === undefined) {
          throw new KernelError('runtime_reload_boundary_unavailable', {
            detail: 'active turn is running and no waitForTurnBoundary handler is configured',
          });
        }
        waitedForTurn = await waitWithTimeout(options.waitForTurnBoundary, timeoutMs);
      }
    } catch (error) {
      const cleanupErrors: unknown[] = [];
      try {
        await staged.dispose();
      } catch (disposeError) {
        cleanupErrors.push(disposeError);
      }
      if (cleanupErrors.length > 0) {
        throw new AggregateError([error, ...cleanupErrors], 'runtime reload boundary wait and rollback cleanup failed');
      }
      return {
        ok: false,
        version,
        digest: active.digest,
        waitedForTurn: true,
        error: errorInfo(error),
        value: active.value,
      };
    }

    // Phase 3: synchronous atomic pointer swap.
    const previous = active;
    const nextVersion = version + 1;
    try {
      options.onCommit?.(staged.value, previous.value, nextVersion);
      active = staged;
      version = nextVersion;
    } catch (error) {
      const cleanupErrors: unknown[] = [];
      try {
        await staged.dispose();
      } catch (disposeError) {
        cleanupErrors.push(disposeError);
      }
      if (cleanupErrors.length > 0) {
        throw new AggregateError([error, ...cleanupErrors], 'runtime reload commit and rollback cleanup failed');
      }
      return {
        ok: false,
        version,
        digest: active.digest,
        waitedForTurn,
        error: errorInfo(error),
        value: active.value,
      };
    }

    // Phase 4: dispose previous generation after swap succeeds.
    await previous.dispose();

    return {
      ok: true,
      version,
      ...(active.digest === undefined ? {} : { digest: active.digest }),
      waitedForTurn,
      value: active.value,
    };
  }

  return {
    current: () => active.value,
    version: () => version,
    digest: () => active.digest,
    reload(build, reloadOptions) {
      if (inFlight !== undefined) {
        return Promise.resolve({
          ok: false,
          version,
          digest: active.digest,
          waitedForTurn: false,
          error: { code: 'runtime_reload_in_progress', detail: 'another reload is already running' },
          value: active.value,
        });
      }
      const timeoutMs = reloadOptions?.timeoutMs ?? defaultWaitTimeoutMs;
      const run = performReload(build, timeoutMs).finally(() => {
        if (inFlight === run) inFlight = undefined;
      });
      inFlight = run;
      return run;
    },
    async dispose() {
      await active.dispose();
    },
  };
}
