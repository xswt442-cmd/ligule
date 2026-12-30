/**
 * Docker container `ExecHost` provider (user-layer config only, strict mount boundary).
 *
 * @experimental Introduced in v0.1.8; contract may evolve before v0.2.0.
 */
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { KernelError } from '../errors.js';
import { isWithin } from '../capability/paths.js';
import { isRecord } from '../shared/guards.js';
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
}

const FORBIDDEN_MOUNT_SEGMENTS = new Set([
  'docker.sock',
  '.ssh',
  '.aws',
  '.gnupg',
]);

function assertSafeDockerImage(image: string, handle: string): string {
  const trimmed = image.trim();
  if (trimmed === '' || trimmed.startsWith('-') || /[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new KernelError('exec_host_config_invalid', {
      detail: `exec_host.container.${handle}.image must not be empty, start with '-', or contain whitespace/control characters`,
    });
  }
  return trimmed;
}

function realOrResolved(target: string): string {
  const resolved = resolve(target);
  return existsSync(resolved) ? realpathSync(resolved) : resolved;
}

function isFilesystemRoot(rawMount: string, resolvedMount: string): boolean {
  const trimmed = rawMount.trim();
  if (trimmed === '/' || resolvedMount === resolve('/')) return true;
  return /^[A-Za-z]:[\\/]?$/.test(trimmed) || /^[A-Za-z]:[\\/]?$/.test(resolvedMount);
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
    const image = assertSafeDockerImage(entry.image, handle);
    if (entry.network !== undefined && entry.network !== 'policy' && entry.network !== 'unrestricted' && entry.network !== 'disabled') {
      throw new KernelError('exec_host_config_invalid', { detail: `exec_host.container.${handle}.network must be policy, unrestricted, or disabled` });
    }
    if (entry.extraMounts !== undefined) {
      throw new KernelError('exec_host_config_invalid', { detail: `exec_host.container.${handle}.extraMounts is not allowed; only workspaceRoot and additionalWritableRoots are mounted` });
    }
    configs.push(Object.freeze({
      handle,
      image,
      ...(typeof entry.displayName === 'string' ? { displayName: entry.displayName } : {}),
      ...(entry.network === undefined ? {} : { network: entry.network }),
    }));
  }
  return Object.freeze(configs);
}

/**
 * Enforce hard container bind-mount boundaries: only authorized `workspaceRoot` and
 * `additionalWritableRoots` are permitted. Rejects `/`, drive roots, home directory,
 * `docker.sock`, and host credential directories fail-closed (with symlink resolution).
 */
export function validateContainerMounts(
  mounts: readonly string[],
  policy: SandboxExecutionPolicy,
  homeDirectory: string = homedir(),
): readonly string[] {
  const allowedRoots = [
    realOrResolved(policy.workspaceRoot),
    ...(policy.additionalWritableRoots ?? []).map((root) => realOrResolved(root)),
  ];
  const resolvedHome = realOrResolved(homeDirectory);
  const validated: string[] = [];

  for (const rawMount of mounts) {
    const resolvedMount = realOrResolved(rawMount);
    const segments = resolvedMount.replace(/\\/g, '/').toLowerCase().split('/').filter((s) => s !== '');
    for (const segment of segments) {
      if (FORBIDDEN_MOUNT_SEGMENTS.has(segment)) {
        throw new KernelError('exec_host_container_mount_forbidden', {
          detail: `refusing to mount sensitive path ${rawMount} (matched ${segment})`,
        });
      }
    }
    if (segments.join('/').includes('.config/gcloud')) {
      throw new KernelError('exec_host_container_mount_forbidden', {
        detail: `refusing to mount sensitive path ${rawMount} (matched .config/gcloud)`,
      });
    }
    if (isFilesystemRoot(rawMount, resolvedMount) || resolvedMount === resolvedHome) {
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
  options?: {
    readonly workdir?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly networkMode?: PermissionNetwork;
    readonly interactiveStdin?: boolean;
  },
): string[] {
  const image = assertSafeDockerImage(config.image, config.handle);
  const mountsToCheck = [
    policy.workspaceRoot,
    ...(policy.additionalWritableRoots ?? []),
  ];
  const validatedMounts = validateContainerMounts(mountsToCheck, policy, homeDirectory);
  const networkMode: PermissionNetwork = options?.networkMode ?? config.network ?? 'disabled';
  const readOnlySuffix = policy.mode === 'read-only' ? ':ro' : '';

  const args: string[] = ['run', '--rm'];
  if (options?.interactiveStdin === true) {
    args.push('-i');
  }
  args.push('--name', containerName, '-w', options?.workdir ?? '/workspace');
  // Fail-closed: both `disabled` and unimplemented `policy` isolate container networking.
  if (networkMode !== 'unrestricted') {
    args.push('--network', 'none');
  }
  if (options?.env !== undefined) {
    for (const [key, value] of Object.entries(options.env)) {
      args.push('-e', `${key}=${value}`);
    }
  }
  const workspaceMount = validatedMounts[0]!;
  args.push('-v', `${workspaceMount}:/workspace${readOnlySuffix}`);
  for (let i = 1; i < validatedMounts.length; i += 1) {
    const mount = validatedMounts[i]!;
    if (mount === workspaceMount) continue;
    args.push('-v', `${mount}:${mount}${readOnlySuffix}`);
  }
  args.push(image, ...command);
  return args;
}

function runDockerCommand(
  dockerExe: string,
  args: readonly string[],
  signal?: AbortSignal,
  stdin?: Buffer | string,
): Promise<ExecHostExecResult> {
  if (signal?.aborted) {
    return Promise.resolve({ exitCode: null, stdout: '', stderr: '', outcome: 'cancelled' });
  }
  return new Promise<ExecHostExecResult>((resolvePromise, rejectPromise) => {
    const child = spawn(dockerExe, [...args], {
      stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    if (stdin !== undefined && child.stdin !== null) {
      child.stdin.on('error', () => { /* container may exit early; exit code surfaces the error */ });
      child.stdin.end(stdin);
    }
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
  const pendingCleanups: Promise<void>[] = [];
  const cleanupErrors: unknown[] = [];

  const capabilities: ExecHostAuthResponse = Object.freeze({
    protocol: EXEC_HOST_PROTOCOL_VERSION,
    capabilities: Object.freeze(['fs', 'exec', 'ripgrep', 'lsp', 'copy'] as const),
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
    opts?: {
      readonly workdir?: string;
      readonly env?: Readonly<Record<string, string>>;
      readonly timeoutMs?: number;
      readonly stdin?: Buffer | string;
    },
  ): Promise<ExecHostExecResult> => {
    const containerName = `ligule-${randomUUID().slice(0, 12)}`;
    const args = buildDockerRunArgs(config, containerName, policy, command, undefined, {
      workdir: opts?.workdir,
      env: opts?.env,
      interactiveStdin: opts?.stdin !== undefined,
    });
    activeContainers.add(containerName);
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) controller.abort();
    const timer = opts?.timeoutMs !== undefined && opts.timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, opts.timeoutMs)
      : undefined;
    try {
      const res = await runDockerCommand(dockerExe, args, controller.signal, opts?.stdin);
      if (timedOut || controller.signal.aborted) {
        return { exitCode: null, stdout: res.stdout, stderr: res.stderr, outcome: 'cancelled' };
      }
      return res;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (timedOut || controller.signal.aborted) {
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
    async readBytes(path: string, policy: SandboxExecutionPolicy): Promise<Buffer> {
      const containerName = `ligule-${randomUUID().slice(0, 12)}`;
      const args = buildDockerRunArgs(config, containerName, policy, ['cat', '--', path]);
      const chunks: Buffer[] = [];
      let stderr = '';
      activeContainers.add(containerName);
      let exitCode: number | null;
      try {
        exitCode = await new Promise<number | null>((resolvePromise, rejectPromise) => {
          const child = spawn(dockerExe, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
          child.stdout.on('data', (chunk: Buffer) => { chunks.push(chunk); });
          child.stderr.setEncoding('utf8');
          child.stderr.on('data', (chunk: string) => { stderr += chunk; });
          child.on('error', rejectPromise);
          child.on('close', resolvePromise);
        });
      } finally {
        activeContainers.delete(containerName);
      }
      if (exitCode !== 0) throw new KernelError('exec_host_container_fs_failed', { detail: stderr.trim() });
      return Buffer.concat(chunks);
    },
    async write(path: string, content: string, policy: SandboxExecutionPolicy): Promise<void> {
      assertWritable(policy, path);
      const res = await execInContainer(
        policy,
        ['node', '-e', "const fs=require('node:fs');fs.writeFileSync(process.argv[1],fs.readFileSync(0));", '--', path],
        undefined,
        { stdin: Buffer.from(content, 'utf8') },
      );
      if (res.exitCode !== 0) throw new KernelError('exec_host_container_fs_failed', { detail: res.stderr.trim() });
    },
    async writeBytes(
      path: string,
      content: Buffer,
      policy: SandboxExecutionPolicy,
      options?: { readonly overwrite?: boolean },
    ): Promise<void> {
      assertWritable(policy, path);
      const script = options?.overwrite === true
        ? "const fs=require('node:fs');fs.writeFileSync(process.argv[1],fs.readFileSync(0));"
        : "const fs=require('node:fs');fs.writeFileSync(process.argv[1],fs.readFileSync(0),{flag:'wx'});";
      const res = await execInContainer(
        policy,
        ['node', '-e', script, '--', path],
        undefined,
        { stdin: content },
      );
      if (res.exitCode !== 0) throw new KernelError('exec_host_container_fs_failed', { detail: res.stderr.trim() });
    },
    async create(path: string, content: string, policy: SandboxExecutionPolicy): Promise<void> {
      assertWritable(policy, path);
      const res = await execInContainer(
        policy,
        ['node', '-e', "const fs=require('node:fs');fs.writeFileSync(process.argv[1],fs.readFileSync(0),{flag:'wx'});", '--', path],
        undefined,
        { stdin: Buffer.from(content, 'utf8') },
      );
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
    async probe(signal?: AbortSignal): Promise<ExecHostAuthResponse> {
      const infoRes = await runDockerCommand(dockerExe, ['info', '--format', '{{.OSType}}'], signal);
      if (infoRes.exitCode !== 0) {
        throw new KernelError('exec_host_docker_unavailable', { detail: infoRes.stderr.trim() || 'docker daemon unavailable' });
      }
      const inspectRes = await runDockerCommand(dockerExe, ['image', 'inspect', '--format', '{{.Id}}', config.image], signal);
      if (inspectRes.exitCode !== 0) {
        throw new KernelError('exec_host_docker_image_missing', { detail: inspectRes.stderr.trim() || `image ${config.image} not found locally` });
      }
      const capCheck = await runDockerCommand(
        dockerExe,
        ['run', '--rm', '--network=none', '--entrypoint', 'sh', config.image, '-c', 'command -v rg >/dev/null 2>&1 && echo has_rg || true'],
        signal,
      );
      if (capCheck.exitCode !== 0) {
        throw new KernelError('exec_host_container_probe_failed', {
          detail: capCheck.stderr.trim() || `container capability probe failed with exit code ${capCheck.exitCode}`,
        });
      }
      const detected: string[] = ['fs', 'exec', 'copy'];
      if (capCheck.stdout.includes('has_rg')) detected.push('ripgrep');
      return Object.freeze({
        protocol: EXEC_HOST_PROTOCOL_VERSION,
        capabilities: Object.freeze(detected as ExecHostAuthResponse['capabilities'][number][]),
        platform: infoRes.stdout.trim().toLowerCase() || capabilities.platform,
        cwd: capabilities.cwd,
        home: capabilities.home,
        sandbox: capabilities.sandbox,
      });
    },
    async exec(request: ExecHostExecRequest): Promise<ExecHostExecResult> {
      const cmd = request.args === undefined ? ['sh', '-lc', request.command] : [request.command, ...request.args];
      return execInContainer(request.policy, cmd, request.signal, {
        workdir: request.cwd,
        env: request.env,
        timeoutMs: request.timeoutMs,
      });
    },
    async ripgrep(request: ExecHostRipgrepRequest): Promise<ExecHostRipgrepResult> {
      const limit = request.limit ?? 200;
      const target = request.target ?? '.';
      const res = await execInContainer(
        request.policy,
        [
          'rg', '--no-config', '--no-ignore', '--hidden', '--no-heading', '--with-filename', '--line-number', '--fixed-strings',
          ...(request.excludes ?? []).flatMap((name) => ['--glob', `!**/${name}`, '--glob', `!**/${name}/**`]),
          '--', request.pattern, target,
        ],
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
      const args = buildDockerRunArgs(config, containerName, request.policy, [request.command, ...(request.args ?? [])], undefined, {
        workdir: request.cwd,
        env: request.env,
        interactiveStdin: true,
      });
      activeContainers.add(containerName);
      const child = spawn(dockerExe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      child.on('close', () => { activeContainers.delete(containerName); });
      return {
        pid: child.pid,
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        kill: (signal?: NodeJS.Signals) => {
          child.kill(signal);
          const task = removeContainer(containerName).then(
            () => undefined,
            (error: unknown) => {
              cleanupErrors.push(error);
            },
          );
          pendingCleanups.push(task);
        },
        onExit: (listener) => { child.once('exit', listener); },
        onError: (listener) => { child.once('error', listener); },
      };
    },
    async copy(request: ExecHostCopyRequest): Promise<ExecHostCopyResult> {
      assertWritable(request.policy, request.destinationPath);
      const maxBytes = request.maxBytes ?? EXEC_HOST_DEFAULT_COPY_MAX_BYTES;
      const copyScript = "const fs=require('node:fs');const[s,d,m,o]=process.argv.slice(1);const st=fs.statSync(s);if(!st.isFile()){console.error('NOT_FILE');process.exit(2);}if(st.size>Number(m)){console.error('TOO_LARGE:'+st.size);process.exit(3);}fs.copyFileSync(s,d,o==='1'?0:fs.constants.COPYFILE_EXCL);console.log(st.size);";
      const res = await execInContainer(
        request.policy,
        ['node', '-e', copyScript, '--', request.sourcePath, request.destinationPath, String(maxBytes), request.overwrite === true ? '1' : '0'],
      );
      if (res.exitCode === 2) {
        throw new KernelError('exec_host_copy_not_file', { detail: `${request.sourcePath} is not a regular file` });
      }
      if (res.exitCode === 3) {
        throw new KernelError('exec_host_copy_too_large', { detail: `file size exceeds maxBytes ${maxBytes}` });
      }
      if (res.exitCode !== 0) {
        throw new KernelError('exec_host_container_fs_failed', { detail: res.stderr.trim() });
      }
      return { bytesTransferred: Number(res.stdout.trim()) || 0 };
    },
    async dispose(): Promise<void> {
      const errors: unknown[] = [];
      if (pendingCleanups.length > 0) {
        const batch = pendingCleanups.splice(0, pendingCleanups.length);
        await Promise.allSettled(batch);
      }
      if (cleanupErrors.length > 0) {
        errors.push(...cleanupErrors.splice(0, cleanupErrors.length));
      }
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
