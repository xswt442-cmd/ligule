/**
 * Registry owning active `ExecHost` instances by opaque handle.
 *
 * @experimental Introduced in v0.1.8; contract may evolve before v0.2.0.
 */
import { KernelError } from '../errors.js';
import type {
  ExecHost,
  ExecHostAuthResponse,
  ExecHostCopyResult,
  ExecHostHandle,
  ExecHostInfo,
  ExecHostRegistry,
  SandboxExecutionPolicy,
} from './types.js';

export function createExecHostRegistry(initialHosts: readonly ExecHost[] = []): ExecHostRegistry {
  const hosts = new Map<ExecHostHandle, ExecHost>();

  const register = (host: ExecHost): (() => void) => {
    const { handle } = host.info;
    if (hosts.has(handle)) {
      throw new KernelError('exec_host_already_registered', { detail: `ExecHost handle ${handle} is already registered` });
    }
    hosts.set(handle, host);
    return () => {
      if (hosts.get(handle) === host) {
        hosts.delete(handle);
      }
    };
  };

  for (const host of initialHosts) {
    register(host);
  }

  const get = (handle: ExecHostHandle): ExecHost => {
    const host = hosts.get(handle);
    if (host === undefined) {
      throw new KernelError('exec_host_not_found', { detail: `ExecHost handle ${handle} is not registered` });
    }
    return host;
  };

  return Object.freeze({
    register,
    list(): readonly ExecHostInfo[] {
      return [...hosts.values()].map((host) => host.info);
    },
    get,
    capabilities(handle: ExecHostHandle): ExecHostAuthResponse {
      return get(handle).capabilities;
    },
    probe(handle: ExecHostHandle, signal?: AbortSignal): Promise<ExecHostAuthResponse> {
      return get(handle).probe(signal);
    },
    async copy(
      from: ExecHostHandle,
      sourcePath: string,
      to: ExecHostHandle,
      destinationPath: string,
      options: {
        readonly policy: SandboxExecutionPolicy;
        readonly maxBytes?: number;
        readonly overwrite?: boolean;
      },
    ): Promise<ExecHostCopyResult> {
      const sourceHost = get(from);
      const targetHost = get(to);
      if (from === to) {
        return sourceHost.copy({
          sourcePath,
          destinationPath,
          policy: options.policy,
          ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
          ...(options.overwrite === undefined ? {} : { overwrite: options.overwrite }),
        });
      }
      const content = await sourceHost.fs.read(sourcePath, options.policy);
      const bytes = Buffer.byteLength(content, 'utf8');
      if (options.maxBytes !== undefined && bytes > options.maxBytes) {
        throw new KernelError('exec_host_copy_too_large', {
          detail: `file size ${bytes} exceeds copy limit ${options.maxBytes}`,
        });
      }
      if (options.overwrite === true) {
        await targetHost.fs.write(destinationPath, content, options.policy);
      } else {
        await targetHost.fs.create(destinationPath, content, options.policy);
      }
      return { bytesTransferred: bytes };
    },
    async dispose(): Promise<void> {
      const errors: unknown[] = [];
      for (const host of hosts.values()) {
        try {
          await host.dispose();
        } catch (error) {
          errors.push(error);
        }
      }
      hosts.clear();
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, 'ExecHost registry dispose failed');
    },
  });
}
