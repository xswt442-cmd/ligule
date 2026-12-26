/**
 * Atomic Daemon descriptor lifecycle and single-instance locking helpers.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import { readFile, rm } from 'node:fs/promises';
import { KernelError } from '../errors.js';
import { withLockedAtomicFile } from '../storage/locked-file.js';
import {
  daemonControlDescriptorPath,
  daemonDescriptorPath,
  type DaemonControlDescriptor,
  type DaemonDescriptor,
} from './transport.js';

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
    || typeof d.controlToken !== 'string'
    || typeof d.protocolVersion !== 'number'
    || typeof d.startedAt !== 'string'
  ) {
    throw new KernelError('daemon_descriptor_invalid', { detail: path });
  }
  return d as DaemonDescriptor;
}

/**
 * Read the low-privilege control descriptor (contains only `controlToken`, never the UI `token`).
 *
 * @experimental
 */
export async function readDaemonControlDescriptor(
  path = daemonControlDescriptorPath(),
): Promise<DaemonControlDescriptor | undefined> {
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
  const d = parsed as Partial<DaemonControlDescriptor>;
  if (
    typeof d.pid !== 'number'
    || typeof d.endpoint !== 'string'
    || typeof d.instanceId !== 'string'
    || typeof d.controlToken !== 'string'
    || typeof d.protocolVersion !== 'number'
    || typeof d.startedAt !== 'string'
  ) {
    throw new KernelError('daemon_descriptor_invalid', { detail: path });
  }
  return d as DaemonControlDescriptor;
}

/**
 * Atomically claim the daemon descriptor under a cross-process file lock.
 * Cleans up stale descriptors whose recorded PID is no longer alive.
 * Also publishes the separate low-privilege `control-runtime.json` without the UI token.
 *
 * @experimental
 */
export async function claimDaemonDescriptor(
  descriptor: DaemonDescriptor,
  path = daemonDescriptorPath(),
): Promise<{ readonly cleanedStale: boolean }> {
  const claimed = await withLockedAtomicFile(path, {
    run: async () => {
      const existing = await readDaemonDescriptor(path);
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
  const controlDescriptor: DaemonControlDescriptor = {
    pid: descriptor.pid,
    endpoint: descriptor.endpoint,
    instanceId: descriptor.instanceId,
    controlToken: descriptor.controlToken,
    protocolVersion: descriptor.protocolVersion,
    startedAt: descriptor.startedAt,
  };
  await withLockedAtomicFile(daemonControlDescriptorPath(path), {
    run: async () => ({
      content: `${JSON.stringify(controlDescriptor, null, 2)}\n`,
      mode: 0o600,
      result: undefined,
    }),
  });
  return claimed;
}

/**
 * Remove the descriptor file (and companion control descriptor) only if owned by `instanceId`.
 *
 * @experimental
 */
export async function releaseDaemonDescriptor(
  instanceId: string,
  path = daemonDescriptorPath(),
): Promise<void> {
  await withLockedAtomicFile(path, {
    run: async () => {
      const existing = await readDaemonDescriptor(path);
      if (existing === undefined || existing.instanceId !== instanceId) {
        return { write: false as const, result: undefined };
      }
      await rm(path, { force: true });
      return { write: false as const, result: undefined };
    },
  });
  const controlPath = daemonControlDescriptorPath(path);
  await withLockedAtomicFile(controlPath, {
    run: async () => {
      const existing = await readDaemonControlDescriptor(controlPath);
      if (existing === undefined || existing.instanceId !== instanceId) {
        return { write: false as const, result: undefined };
      }
      await rm(controlPath, { force: true });
      return { write: false as const, result: undefined };
    },
  });
}
