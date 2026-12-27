/**
 * Docker container `ExecHost` provider (user-layer config only, strict mount boundary).
 *
 * @experimental Introduced in v0.1.8; contract may evolve before v0.2.0.
 */
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { KernelError } from '../errors.js';
import { isWithin } from '../capability/paths.js';
import type { PermissionNetwork } from '../permission.js';
import {
  asExecHostHandle,
  EXEC_HOST_DEFAULT_COPY_MAX_BYTES,
  EXEC_HOST_PROTOCOL_VERSION,
  type ExecHost,
  type ExecHostAuthResponse,
  type ExecHostCopyRequest,
  type ExecHostCopyResult,
  type ExecHostDirEntry,
  type ExecHostExecRequest,
  type ExecHostExecResult,
  type ExecHostFsApi,
  type ExecHostFsEdit,
  type ExecHostHandle,
  type ExecHostLspProcess,
  type ExecHostLspSpawnRequest,
  type ExecHostRipgrepRequest,
  type ExecHostRipgrepResult,
  type ExecHostStatResult,
  type SandboxExecutionPolicy,
} from './types.js';

export interface ContainerExecHostConfig {
  readonly handle: string;
  readonly image: string;
  readonly displayName?: string;
  readonly network?: PermissionNetwork;
  readonly dockerExecutable?: string;
  readonly extraMounts?: readonly string[];
}

const FORBIDDEN_MOUNT_SUBSTRINGS = [
  'docker.sock',
  '.ssh',
  '.aws',
  '.gnupg',
  '.config/gcloud',
  '.config\\gcloud',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseContainerExecHostConfigs(userLayer: Record<string, unknown> | undefined): readonly ContainerExecHostConfig[] {
  const rawRoot = userLayer?.exec_host;
  if (rawRoot === undefined) return [];
  if (!isRecord(rawRoot)) {
    throw new KernelError('exec_host_config_invalid', { detail: 'exec_host must be an object' });
  }
  const rawContainer = rawRoot.container;
  if (rawContainer === undefined) return [];
  if (!isRecord(rawContainer)) {
    throw new KernelError('exec_host_config_invalid', { detail: 'exec_host.container must be an object mapping handle to config' });
  }
  const configs: ContainerExecHostConfig[] = [];
  for (const [handle, entry] of Object.entries(rawContainer)) {
    if (!isRecord(entry) || typeof entry.image !== 'string' || entry.image.trim() === '') {
      throw new KernelError('exec_host_config_invalid', { detail: `exec_host.container.${handle}.image must be a non-empty string` });
    }
    if (entry.network !== undefined && entry.network !== 'policy' && entry.network !== 'unrestricted' && entry.network !== 'disabled') {
      throw new KernelError('exec_host_config_invalid', { detail: `exec_host.container.${handle}.network must be policy, unrestricted, or disabled` });
    }
    if (entry.extraMounts !== undefined && (!Array.isArray(entry.extraMounts) || entry.extraMounts.some((m) => typeof m !== 'string'))) {
      throw new KernelError('exec_host_config_invalid', { detail: `exec_host.container.${handle}.extraMounts must be an array of strings` });
    }
    configs.push(Object.freeze({
      handle,
      image: entry.image.trim(),
      ...(typeof entry.displayName === 'string' ? { displayName: entry.displayName } : {}),
      ...(entry.network === undefined ? {} : { network: entry.network }),
      ...(entry.extraMounts === undefined ? {} : { extraMounts: Object.freeze([...entry.extraMounts]) }),
    }));
  }
  return Object.freeze(configs);
}

/**
 * Enforce hard container bind-mount boundaries: only authorized `workspaceRoot` and
 * `additionalWritableRoots` are permitted. Rejects `/`, home directory, `docker.sock`,
 * and host credential directories fail-closed.
 */
export function validateContainerMounts(
  mounts: readonly string[],
  policy: SandboxExecutionPolicy,
  homeDirectory: string = homedir(),
): readonly string[] {
  const allowedRoots = [
    resolve(policy.workspaceRoot),
    ...(policy.additionalWritableRoots ?? []).map((root) => resolve(root)),
  ];
  const resolvedHome = resolve(homeDirectory);
  const validated: string[] = [];

  for (const rawMount of mounts) {
    const normalizedLower = rawMount.toLowerCase();
    for (const forbidden of FORBIDDEN_MOUNT_SUBSTRINGS) {
      if (normalizedLower.includes(forbidden)) {
        throw new KernelError('exec_host_container_mount_forbidden', {
          detail: `refusing to mount sensitive path ${rawMount} (matched ${forbidden})`,
        });
      }
    }
    const resolvedMount = resolve(rawMount);
    if (rawMount.trim() === '/' || resolvedMount === resolve('/') || resolvedMount === resolvedHome) {
      throw new KernelError('exec_host_container_mount_forbidden', {
        detail: `refusing to mount root or home directory: ${rawMount}`,
      });
    }
    if (!allowedRoots.some((root) => isWithin(root, resolvedMount))) {
      throw new KernelError('exec_host_container_mount_forbidden', {
        detail: `refusing to mount path outside authorized workspaceRoot: ${rawMount}`,
      });
    }
    validated.push(resolvedMount);
  }
  return Object.freeze(validated);
}

export function buildDockerRunArgs(
  config: ContainerExecHostConfig,
  containerName: string,
  policy: SandboxExecutionPolicy,
  command: readonly string[],
  homeDirectory?: string,
): string[] {
  if (!config.image.trim()) {
    throw new KernelError('exec_host_config_invalid', { detail: 'container image must be specified' });
  }
  const mountsToCheck = [
    policy.workspaceRoot,
    ...(policy.additionalWritableRoots ?? []),
    ...(config.extraMounts ?? []),
  ];
  const validatedMounts = validateContainerMounts(mountsToCheck, policy, homeDirectory);
  const networkMode: PermissionNetwork = config.network ?? 'disabled';

  const args: string[] = ['run', '--rm', '--name', containerName, '-w', '/workspace'];
  if (networkMode === 'disabled') {
    args.push('--network', 'none');
  }
  const workspaceMount = validatedMounts[0]!;
  args.push('-v', `${workspaceMount}:/workspace${policy.mode === 'read-only' ? ':ro' : ''}`);
  for (let i = 1; i < validatedMounts.length; i += 1) {
    const mount = validatedMounts[i]!;
    if (mount === workspaceMount) continue;
    args.push('-v', `${mount}:${mount}`);
  }
  args.push(config.image, ...command);
  return args;
}

function runDockerCommand(dockerExe: string, args: readonly string[], signal?: AbortSignal): Promise<ExecHostExecResult> {
  if (signal?.aborted) {
    return Promise.resolve({ exitCode: null, stdout: '', stderr: '', outcome: 'cancelled' });
  }
  return new Promise<ExecHostExecResult>((resolvePromise, rejectPromise) => {
    const child = spawn(dockerExe, [...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let cancelled = false;
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => {
      cancelled = true;
      child.kill();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', (error) => {
      finish(() => rejectPromise(new KernelError('exec_host_docker_failed', {
        detail: `failed to run ${dockerExe}: ${error.message}`,
        cause: error,
      })));
    });
    child.on('close', (code) => {
      finish(() => resolvePromise({
        exitCode: code,
        stdout,
        stderr,
        outcome: cancelled ? 'cancelled' : 'exited',
      }));
    });
  });
}

export function createContainerExecHost(config: ContainerExecHostConfig): ExecHost {
  const handle: ExecHostHandle = asExecHostHandle(config.handle);
  const dockerExe = config.dockerExecutable ?? 'docker';
  const activeContainers = new Set<string>();

  const capabilities: ExecHostAuthResponse = Object.freeze({
    protocol: EXEC_HOST_PROTOCOL_VERSION,
    capabilities: Object.freeze(['fs', 'exec', 'ripgrep', 'copy'] as const),
    platform: 'linux-container',
    cwd: '/workspace',
    home: '/root',
    sandbox: Object.freeze({
      runners: Object.freeze(['docker'] as const),
      enforcement: 'full' as const,
    }),
  });

  const removeContainer = async (name: string): Promise<void> => {
    const result = await runDockerCommand(dockerExe, ['rm', '-f', name]);
    activeContainers.delete(name);
    if (result.exitCode !== 0 && !/no such container/i.test(result.stderr)) {
      throw new KernelError('exec_host_container_cleanup_failed', {
        detail: `docker rm -f ${name} failed: ${result.stderr.trim()}`,
      });
    }
  };

  const execInContainer = async (
    policy: SandboxExecutionPolicy,
    command: readonly string[],
    signal?: AbortSignal,
  ): Promise<ExecHostExecResult> => {
    const containerName = `ligule-${randomUUID().slice(0, 12)}`;
    const args = buildDockerRunArgs(config, containerName, policy, command);
    activeContainers.add(containerName);
    try {
      return await runDockerCommand(dockerExe, args, signal);
    } finally {
      if (signal?.aborted) {
        await removeContainer(containerName);
      } else {
        activeContainers.delete(containerName);
      }
    }
  };

  const assertWritable = (policy: SandboxExecutionPolicy, path: string): void => {
    if (policy.mode === 'read-only') {
      throw new KernelError('exec_host_write_forbidden', {
        detail: `write denied under read-only policy for ${path}`,
      });
    }
  };

  const fsApi: ExecHostFsApi = Object.freeze({
    async read(path: string, policy: SandboxExecutionPolicy): Promise<string> {
      const res = await execInContainer(policy, ['cat', '--', path]);
      if (res.exitCode !== 0) throw new KernelError('exec_host_container_fs_failed', { detail: res.stderr.trim() });
      return res.stdout;
    },
    async write(path: string, content: string, policy: SandboxExecutionPolicy): Promise<void> {
      assertWritable(policy, path);
      const b64 = Buffer.from(content, 'utf8').toString('base64');
      const res = await execInContainer(policy, ['node', '-e', `require('node:fs').writeFileSync(${JSON.stringify(path)}, Buffer.from('${b64}','base64'))`]);
      if (res.exitCode !== 0) throw new KernelError('exec_host_container_fs_failed', { detail: res.stderr.trim() });
    },
    async create(path: string, content: string, policy: SandboxExecutionPolicy): Promise<void> {
      assertWritable(policy, path);
      const b64 = Buffer.from(content, 'utf8').toString('base64');
      const res = await execInContainer(policy, ['node', '-e', `require('node:fs').writeFileSync(${JSON.stringify(path)}, Buffer.from('${b64}','base64'), {flag:'wx'})`]);
      if (res.exitCode !== 0) throw new KernelError('exec_host_container_fs_failed', { detail: res.stderr.trim() });
    },
    async edit(path: string, edit: ExecHostFsEdit, policy: SandboxExecutionPolicy): Promise<void> {
      assertWritable(policy, path);
      const current = await fsApi.read(path, policy);
      const idx = current.indexOf(edit.oldText);
      if (idx === -1) throw new KernelError('exec_host_edit_not_found', { detail: `oldText not found in ${path}` });
      await fsApi.write(path, `${current.slice(0, idx)}${edit.newText}${current.slice(idx + edit.oldText.length)}`, policy);
    },
    async delete(path: string, policy: SandboxExecutionPolicy): Promise<void> {
      assertWritable(policy, path);
      const res = await execInContainer(policy, ['rm', '--', path]);
      if (res.exitCode !== 0) throw new KernelError('exec_host_container_fs_failed', { detail: res.stderr.trim() });
    },
    async list(path: string, policy: SandboxExecutionPolicy): Promise<readonly ExecHostDirEntry[]> {
      const res = await execInContainer(policy, ['node', '-e', `console.log(JSON.stringify(require('node:fs').readdirSync(${JSON.stringify(path)},{withFileTypes:true}).map(e=>({name:e.name,isFile:e.isFile(),isDirectory:e.isDirectory(),isSymbolicLink:e.isSymbolicLink()}))))`]);
      if (res.exitCode !== 0) throw new KernelError('exec_host_container_fs_failed', { detail: res.stderr.trim() });
      return JSON.parse(res.stdout) as ExecHostDirEntry[];
    },
    async stat(path: string, policy: SandboxExecutionPolicy): Promise<ExecHostStatResult> {
      const res = await execInContainer(policy, ['node', '-e', `const s=require('node:fs').statSync(${JSON.stringify(path)});console.log(JSON.stringify({size:s.size,isFile:s.isFile(),isDirectory:s.isDirectory(),isSymbolicLink:s.isSymbolicLink(),mtimeMs:s.mtimeMs}))`]);
      if (res.exitCode !== 0) throw new KernelError('exec_host_container_fs_failed', { detail: res.stderr.trim() });
      return JSON.parse(res.stdout) as ExecHostStatResult;
    },
    async realpath(path: string, policy: SandboxExecutionPolicy): Promise<string> {
      const res = await execInContainer(policy, ['node', '-e', `console.log(require('node:fs').realpathSync(${JSON.stringify(path)}))`]);
      if (res.exitCode !== 0) throw new KernelError('exec_host_container_fs_failed', { detail: res.stderr.trim() });
      return res.stdout.trim();
    },
  });

  return Object.freeze({
    info: Object.freeze({
      handle,
      kind: 'container' as const,
      displayName: config.displayName ?? `Container (${config.image})`,
    }),
    capabilities,
    fs: fsApi,
    async exec(request: ExecHostExecRequest): Promise<ExecHostExecResult> {
      const cmd = request.args === undefined ? ['sh', '-lc', request.command] : [request.command, ...request.args];
      return execInContainer(request.policy, cmd, request.signal);
    },
    async ripgrep(request: ExecHostRipgrepRequest): Promise<ExecHostRipgrepResult> {
      const limit = request.limit ?? 200;
      const target = request.target ?? '.';
      const res = await execInContainer(
        request.policy,
        ['rg', '--no-config', '--no-ignore', '--hidden', '--no-heading', '--with-filename', '--line-number', '--fixed-strings', '--', request.pattern, target],
        request.signal,
      );
      if (res.exitCode !== 0 && res.exitCode !== 1) {
        throw new KernelError('exec_host_container_ripgrep_failed', { detail: res.stderr.trim() });
      }
      const lines = res.stdout.split(/\r?\n/).filter((line) => line.length > 0);
      return { hits: lines.slice(0, limit), truncated: lines.length > limit };
    },
    spawnLsp(request: ExecHostLspSpawnRequest): ExecHostLspProcess {
      const containerName = `ligule-lsp-${randomUUID().slice(0, 12)}`;
      const args = buildDockerRunArgs(config, containerName, request.policy, [request.command, ...(request.args ?? [])]);
      activeContainers.add(containerName);
      const child = spawn(dockerExe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      child.on('close', () => { activeContainers.delete(containerName); });
      return {
        pid: child.pid,
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        kill: (signal?: NodeJS.Signals) => { child.kill(signal); },
      };
    },
    async copy(request: ExecHostCopyRequest): Promise<ExecHostCopyResult> {
      assertWritable(request.policy, request.destinationPath);
      const maxBytes = request.maxBytes ?? EXEC_HOST_DEFAULT_COPY_MAX_BYTES;
      const content = await fsApi.read(request.sourcePath, request.policy);
      const size = Buffer.byteLength(content, 'utf8');
      if (size > maxBytes) {
        throw new KernelError('exec_host_copy_too_large', { detail: `file size ${size} exceeds maxBytes ${maxBytes}` });
      }
      if (request.overwrite === true) {
        await fsApi.write(request.destinationPath, content, request.policy);
      } else {
        await fsApi.create(request.destinationPath, content, request.policy);
      }
      return { bytesTransferred: size };
    },
    async dispose(): Promise<void> {
      const errors: unknown[] = [];
      for (const name of [...activeContainers]) {
        try {
          await removeContainer(name);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, 'container ExecHost cleanup failed');
    },
  });
}
