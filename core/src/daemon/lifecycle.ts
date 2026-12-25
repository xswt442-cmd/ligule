/**
 * Atomic Daemon descriptor lifecycle and single-instance locking helpers.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import { readFile, rm } from 'node:fs/promises';
import { KernelError } from '../errors.js';
import { withLockedAtomicFile } from '../storage/locked-file.js';
import { daemonDescriptorPath, type DaemonDescriptor } from './transport.js';

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // EPERM means the process exists but belongs to another owner.
    return code === 'EPERM';
  }
}

export async function readDaemonDescriptor(path = daemonDescriptorPath()): Promise<DaemonDescriptor | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new KernelError('daemon_descriptor_unreadable', { cause: error, detail: path });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new KernelError('daemon_descriptor_invalid', { cause: error, detail: path });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new KernelError('daemon_descriptor_invalid', { detail: path });
  }
  const d = parsed as Partial<DaemonDescriptor>;
  if (
    typeof d.pid !== 'number'
    || typeof d.endpoint !== 'string'
    || typeof d.instanceId !== 'string'
    || typeof d.token !== 'string'
    || typeof d.protocolVersion !== 'number'
    || typeof d.startedAt !== 'string'
  ) {
    throw new KernelError('daemon_descriptor_invalid', { detail: path });
  }
  return d as DaemonDescriptor;
}

/**
 * Atomically claim the daemon descriptor under a cross-process file lock.
 * Cleans up stale descriptors whose recorded PID is no longer alive.
 *
 * @experimental
 */
export async function claimDaemonDescriptor(
  descriptor: DaemonDescriptor,
  path = daemonDescriptorPath(),
): Promise<{ readonly cleanedStale: boolean }> {
  return await withLockedAtomicFile(path, {
    run: async () => {
      let existing: DaemonDescriptor | undefined;
      try {
        existing = await readDaemonDescriptor(path);
      } catch {
        existing = undefined;
      }
      if (existing !== undefined && existing.pid !== descriptor.pid && isProcessAlive(existing.pid)) {
        throw new KernelError('daemon_already_running', {
          detail: `daemon pid ${existing.pid} is already active at ${existing.endpoint}`,
        });
      }
      return {
        content: `${JSON.stringify(descriptor, null, 2)}\n`,
        mode: 0o600,
        result: { cleanedStale: existing !== undefined },
      };
    },
  });
}

/**
 * Remove the descriptor file only if it still belongs to the given `instanceId`.
 *
 * @experimental
 */
export async function releaseDaemonDescriptor(
  instanceId: string,
  path = daemonDescriptorPath(),
): Promise<void> {
  await withLockedAtomicFile(path, {
    run: async () => {
      const existing = await readDaemonDescriptor(path).catch(() => undefined);
      if (existing === undefined || existing.instanceId !== instanceId) {
        return { write: false as const, result: undefined };
      }
      await rm(path, { force: true });
      return { write: false as const, result: undefined };
    },
  });
}
