/**
 * Lightweight reversible service container with hierarchical scopes.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import { KernelError } from '../kernel/error.js';
import { loadAssembly, type Assembly, type Plugin } from '../kernel/assembly.js';

/**
 * Runtime container scope level.
 *
 * @experimental
 */
export type RuntimeScope = 'root' | 'workspace' | 'session';

/**
 * Typed service lookup token backed by a unique symbol.
 *
 * @experimental
 */
export interface ServiceToken<T> {
  readonly id: string;
  readonly key: symbol;
  /** Phantom type marker; never assigned at runtime. */
  readonly __type?: T;
}

/**
 * Create a unique typed service token.
 *
 * @experimental
 */
export function createServiceToken<T>(id: string): ServiceToken<T> {
  if (typeof id !== 'string' || id.trim() === '') {
    throw new KernelError('runtime_service_token_invalid', { detail: 'service token id must be a non-empty string' });
  }
  return Object.freeze({ id, key: Symbol(id) });
}

interface RegisteredEntry {
  readonly id: string;
  readonly key: symbol;
  readonly value: unknown;
  readonly dispose: () => void;
  disposed: boolean;
}

/**
 * Scoped dependency container with deterministic reverse-order disposal.
 *
 * @experimental
 */
export interface RuntimeContainer {
  readonly scope: RuntimeScope;
  readonly parent?: RuntimeContainer;
  readonly disposed: boolean;
  /** Register a service instance in the current scope and return an idempotent disposer. */
  register<T>(token: ServiceToken<T>, value: T, dispose?: () => void): () => void;
  /** Resolve a service from this scope or any ancestor; throws if missing. */
  resolve<T>(token: ServiceToken<T>): T;
  /** Resolve a service from this scope or any ancestor, returning undefined when absent. */
  tryResolve<T>(token: ServiceToken<T>): T | undefined;
  /** Return whether the service exists in this scope or any ancestor. */
  has(token: ServiceToken<unknown>): boolean;
  /** List registered service ids in the current scope (registration order). */
  list(): string[];
  /** Create a child container linked to this container's lifecycle. */
  createChild(scope: RuntimeScope): RuntimeContainer;
  /** Bridge `loadAssembly` so plugin disposal runs inside this container's unwind order. */
  registerAssembly<TKernel>(kernel: TKernel, manifest: readonly Plugin<TKernel>[]): Assembly;
  /** Dispose child containers and registered services in reverse order. Idempotent. */
  dispose(): void;
}

interface DisposableChild {
  container: RuntimeContainer;
  disposed: boolean;
}

function throwCollected(errors: readonly unknown[], message: string): void {
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, message);
}

/**
 * Create a runtime container for the given scope.
 *
 * @experimental
 */
export function createRuntimeContainer(
  scope: RuntimeScope = 'root',
  parent?: RuntimeContainer,
  onDisposeSelf?: () => void,
): RuntimeContainer {
  const entries = new Map<symbol, RegisteredEntry>();
  const registrationOrder: RegisteredEntry[] = [];
  const children: DisposableChild[] = [];
  let isDisposed = false;

  function assertAlive(): void {
    if (isDisposed) throw new KernelError('runtime_container_disposed', { detail: scope });
  }

  const container: RuntimeContainer = {
    get scope(): RuntimeScope { return scope; },
    ...(parent === undefined ? {} : { parent }),
    get disposed(): boolean { return isDisposed; },

    register<T>(token: ServiceToken<T>, value: T, dispose?: () => void): () => void {
      assertAlive();
      if (!token || typeof token.key !== 'symbol' || typeof token.id !== 'string' || token.id === '') {
        throw new KernelError('runtime_service_token_invalid');
      }
      if (entries.has(token.key)) {
        throw new KernelError('runtime_service_duplicate', { detail: token.id });
      }
      if (dispose !== undefined && typeof dispose !== 'function') {
        throw new KernelError('runtime_service_dispose_invalid', { detail: token.id });
      }
      const entry: RegisteredEntry = {
        id: token.id,
        key: token.key,
        value,
        dispose: dispose ?? (() => {}),
        disposed: false,
      };
      entries.set(token.key, entry);
      registrationOrder.push(entry);

      return () => {
        if (entry.disposed) return;
        entry.disposed = true;
        entries.delete(entry.key);
        const index = registrationOrder.indexOf(entry);
        if (index >= 0) registrationOrder.splice(index, 1);
        entry.dispose();
      };
    },

    tryResolve<T>(token: ServiceToken<T>): T | undefined {
      if (!token || typeof token.key !== 'symbol') {
        throw new KernelError('runtime_service_token_invalid');
      }
      const local = entries.get(token.key);
      if (local !== undefined) return local.value as T;
      return parent?.tryResolve(token);
    },

    resolve<T>(token: ServiceToken<T>): T {
      if (!token || typeof token.key !== 'symbol') {
        throw new KernelError('runtime_service_token_invalid');
      }
      const local = entries.get(token.key);
      if (local !== undefined) return local.value as T;
      if (parent !== undefined) return parent.resolve(token);
      throw new KernelError('runtime_service_missing', { detail: token.id });
    },

    has(token: ServiceToken<unknown>): boolean {
      if (!token || typeof token.key !== 'symbol') {
        throw new KernelError('runtime_service_token_invalid');
      }
      return entries.has(token.key) || (parent?.has(token) ?? false);
    },

    list(): string[] {
      return registrationOrder.map((entry) => entry.id);
    },

    createChild(childScope: RuntimeScope): RuntimeContainer {
      assertAlive();
      const record: DisposableChild = {
        container: undefined as unknown as RuntimeContainer,
        disposed: false,
      };
      const child = createRuntimeContainer(childScope, container, () => {
        record.disposed = true;
        const index = children.indexOf(record);
        if (index >= 0) children.splice(index, 1);
      });
      record.container = child;
      children.push(record);
      return child;
    },

    registerAssembly<TKernel>(kernel: TKernel, manifest: readonly Plugin<TKernel>[]): Assembly {
      assertAlive();
      const assembly = loadAssembly(kernel, manifest);
      let assemblyDisposed = false;
      const disposeAssembly = (): void => {
        if (assemblyDisposed) return;
        assemblyDisposed = true;
        assembly.dispose();
      };
      const assemblyToken = createServiceToken<Assembly>(`assembly:${scope}:${registrationOrder.length}`);
      const unregister = container.register(assemblyToken, assembly, disposeAssembly);
      return {
        list: () => assembly.list(),
        dispose: () => { unregister(); },
      };
    },

    dispose(): void {
      if (isDisposed) return;
      isDisposed = true;
      onDisposeSelf?.();
      const errors: unknown[] = [];

      // Dispose active child scopes in reverse creation order first.
      while (children.length > 0) {
        const child = children.pop()!;
        if (child.disposed) continue;
        child.disposed = true;
        try {
          child.container.dispose();
        } catch (error) {
          errors.push(error);
        }
      }

      // Dispose services registered in this scope in reverse registration order.
      while (registrationOrder.length > 0) {
        const entry = registrationOrder.pop()!;
        entries.delete(entry.key);
        if (entry.disposed) continue;
        entry.disposed = true;
        try {
          entry.dispose();
        } catch (error) {
          errors.push(error);
        }
      }

      throwCollected(errors, `runtime container cleanup failed (${scope})`);
    },
  };

  return container;
}
