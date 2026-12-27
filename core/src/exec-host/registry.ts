/**
 * Registry owning active `ExecHost` instances by opaque handle.
 *
 * @experimental Introduced in v0.1.8; contract may evolve before v0.2.0.
 */
import { KernelError } from '../errors.js';
import {
  EXEC_HOST_DEFAULT_COPY_MAX_BYTES,
  type ExecHost,
  type ExecHostAuthResponse,
  type ExecHostCopyResult,
  type ExecHostHandle,
  type ExecHostInfo,
  type ExecHostRegistry,
  type SandboxExecutionPolicy,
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
      const maxBytes = options.maxBytes ?? EXEC_HOST_DEFAULT_COPY_MAX_BYTES;
      const sourceInfo = await sourceHost.fs.stat(sourcePath, options.policy);
      if (sourceInfo.size > maxBytes) {
        throw new KernelError('exec_host_copy_too_large', {
          detail: `file size ${sourceInfo.size} exceeds copy limit ${maxBytes}`,
        });
      }
      if (sourceHost.fs.readBytes !== undefined && targetHost.fs.writeBytes !== undefined) {
        const data = await sourceHost.fs.readBytes(sourcePath, options.policy);
        if (data.byteLength > maxBytes) {
          throw new KernelError('exec_host_copy_too_large', {
            detail: `file size ${data.byteLength} exceeds copy limit ${maxBytes}`,
          });
        }
        await targetHost.fs.writeBytes(destinationPath, data, options.policy, { overwrite: options.overwrite === true });
        return { bytesTransferred: data.byteLength };
      }
      const content = await sourceHost.fs.read(sourcePath, options.policy);
      const bytes = Buffer.byteLength(content, 'utf8');
      if (bytes > maxBytes) {
        throw new KernelError('exec_host_copy_too_large', {
          detail: `file size ${bytes} exceeds copy limit ${maxBytes}`,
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
