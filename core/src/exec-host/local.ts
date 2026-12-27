/**
 * Default local `ExecHost` provider backed by `capability/`.
 *
 * @experimental Introduced in v0.1.8; contract may evolve before v0.2.0.
 */
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { KernelError } from '../errors.js';
import { isWithin, resolveWithin } from '../capability/paths.js';
import { resolveRipgrep, searchWithRipgrep } from '../capability/ripgrep.js';
import { detectPermissionCapabilities } from '../capability/permission-capabilities.js';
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
  type ExecHostSandboxInfo,
  type ExecHostStatResult,
  type SandboxExecutionPolicy,
} from './types.js';

export interface LocalExecHostOptions {
  readonly handle?: ExecHostHandle;
  readonly displayName?: string;
  readonly cwd?: string;
  readonly sandbox?: ExecHostSandboxInfo;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

async function resolveReadable(path: string, policy: SandboxExecutionPolicy): Promise<string> {
  return resolveWithin(policy.workspaceRoot, path, { cwd: policy.workspaceRoot });
}

async function resolveWritable(path: string, policy: SandboxExecutionPolicy): Promise<string> {
  if (policy.mode === 'read-only') {
    throw new KernelError('exec_host_write_forbidden', {
      detail: `write denied under read-only policy for ${path}`,
    });
  }
  const roots = [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])];
  let lastError: unknown;
  for (const root of roots) {
    try {
      return await resolveWithin(root, path, { forWrite: true, cwd: policy.workspaceRoot });
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError instanceof KernelError) throw lastError;
  throw new KernelError('path_escapes_boundary', {
    detail: `${path} escapes allowed writable roots`,
    cause: lastError,
  });
}

async function defaultSandboxInfo(): Promise<ExecHostSandboxInfo> {
  const snapshot = await detectPermissionCapabilities();
  const runners = snapshot.backend === 'unavailable' ? [] : [snapshot.backend];
  const full = snapshot.profiles.readOnly === 'full' || snapshot.profiles.workspaceWrite === 'full';
  return Object.freeze({
    runners: Object.freeze(runners),
    enforcement: full ? 'full' : 'none',
  });
}

function assertExecSandbox(policy: SandboxExecutionPolicy, sandbox: ExecHostSandboxInfo): void {
  if (policy.mode !== 'full-access' && sandbox.enforcement === 'none') {
    throw new KernelError('sandbox_unavailable', {
      detail: `requested sandbox mode '${policy.mode}' but local ExecHost reports enforcement='none'`,
    });
  }
}

async function resolveHomeDirectory(): Promise<string> {
  const raw = homedir();
  try {
    return await realpath(raw);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return resolve(raw);
    throw error;
  }
}

export async function createLocalExecHost(options: LocalExecHostOptions = {}): Promise<ExecHost> {
  const handle = options.handle ?? asExecHostHandle('local');
  const cwd = resolve(options.cwd ?? process.cwd());
  const home = await resolveHomeDirectory();
  const sandbox = options.sandbox ?? await defaultSandboxInfo();

  const capabilities: ExecHostAuthResponse = Object.freeze({
    protocol: EXEC_HOST_PROTOCOL_VERSION,
    capabilities: Object.freeze(['fs', 'exec', 'ripgrep', 'lsp', 'copy'] as const),
    platform: process.platform,
    cwd,
    home,
    sandbox,
  });

  const fsApi: ExecHostFsApi = Object.freeze({
    async read(path: string, policy: SandboxExecutionPolicy): Promise<string> {
      const target = await resolveReadable(path, policy);
      return readFile(target, 'utf8');
    },
    async write(path: string, content: string, policy: SandboxExecutionPolicy): Promise<void> {
      const target = await resolveWritable(path, policy);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, 'utf8');
    },
    async create(path: string, content: string, policy: SandboxExecutionPolicy): Promise<void> {
      const target = await resolveWritable(path, policy);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, { encoding: 'utf8', flag: 'wx' });
    },
    async edit(path: string, edit: ExecHostFsEdit, policy: SandboxExecutionPolicy): Promise<void> {
      const target = await resolveWritable(path, policy);
      const original = await readFile(target, 'utf8');
      const index = original.indexOf(edit.oldText);
      if (index === -1) {
        throw new KernelError('exec_host_edit_not_found', { detail: `oldText not found in ${path}` });
      }
      const next = `${original.slice(0, index)}${edit.newText}${original.slice(index + edit.oldText.length)}`;
      await writeFile(target, next, 'utf8');
    },
    async delete(path: string, policy: SandboxExecutionPolicy): Promise<void> {
      const target = await resolveWritable(path, policy);
      await unlink(target);
    },
    async list(path: string, policy: SandboxExecutionPolicy): Promise<readonly ExecHostDirEntry[]> {
      const target = await resolveReadable(path, policy);
      const entries = await readdir(target, { withFileTypes: true });
      return entries.map((entry) => ({
        name: entry.name,
        isFile: entry.isFile(),
        isDirectory: entry.isDirectory(),
        isSymbolicLink: entry.isSymbolicLink(),
      }));
    },
    async stat(path: string, policy: SandboxExecutionPolicy): Promise<ExecHostStatResult> {
      const target = await resolveReadable(path, policy);
      const info = await stat(target);
      return {
        size: info.size,
        isFile: info.isFile(),
        isDirectory: info.isDirectory(),
        isSymbolicLink: info.isSymbolicLink(),
        mtimeMs: info.mtimeMs,
      };
    },
    async realpath(path: string, policy: SandboxExecutionPolicy): Promise<string> {
      return resolveReadable(path, policy);
    },
  });

  const activeChildren = new Set<ReturnType<typeof spawn>>();

  return Object.freeze({
    info: Object.freeze({
      handle,
      kind: 'local' as const,
      displayName: options.displayName ?? 'Local',
    }),
    capabilities,
    fs: fsApi,
    async exec(request: ExecHostExecRequest): Promise<ExecHostExecResult> {
      assertExecSandbox(request.policy, sandbox);
      const targetCwd = request.cwd === undefined
        ? request.policy.workspaceRoot
        : await resolveWithin(request.policy.workspaceRoot, request.cwd, { cwd: request.policy.workspaceRoot });
      if (!isWithin(request.policy.workspaceRoot, targetCwd)) {
        throw new KernelError('path_escapes_boundary', { detail: `exec cwd ${targetCwd} escapes workspaceRoot` });
      }
      if (request.signal?.aborted) {
        return { exitCode: null, stdout: '', stderr: '', outcome: 'cancelled' };
      }

      return new Promise<ExecHostExecResult>((resolvePromise, rejectPromise) => {
        const useShell = request.args === undefined;
        const child = useShell
          ? spawn(request.command, {
              cwd: targetCwd,
              shell: true,
              windowsHide: true,
              env: { ...process.env, ...request.env },
            })
          : spawn(request.command, [...request.args], {
              cwd: targetCwd,
              shell: false,
              windowsHide: true,
              env: { ...process.env, ...request.env },
            });
        activeChildren.add(child);
        let stdout = '';
        let stderr = '';
        let cancelled = false;
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;

        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          activeChildren.delete(child);
          if (timer !== undefined) clearTimeout(timer);
          request.signal?.removeEventListener('abort', onAbort);
          fn();
        };

        const killChild = () => {
          cancelled = true;
          child.kill();
        };

        const onAbort = () => killChild();
        request.signal?.addEventListener('abort', onAbort, { once: true });

        if (request.timeoutMs !== undefined && request.timeoutMs > 0) {
          timer = setTimeout(() => killChild(), request.timeoutMs);
        }

        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
        child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
        child.on('error', (error) => finish(() => rejectPromise(error)));
        child.on('close', (code) => finish(() => resolvePromise({
          exitCode: code,
          stdout,
          stderr,
          outcome: cancelled ? 'cancelled' : 'exited',
        })));
      });
    },
    async ripgrep(request: ExecHostRipgrepRequest): Promise<ExecHostRipgrepResult> {
      const resolved = await resolveRipgrep();
      if (!('executable' in resolved)) {
        throw new KernelError(resolved.code, { detail: resolved.detail });
      }
      const target = request.target ?? '.';
      await resolveWithin(request.policy.workspaceRoot, target, { cwd: request.policy.workspaceRoot });
      return searchWithRipgrep({
        executable: resolved.executable,
        boundary: request.policy.workspaceRoot,
        target,
        pattern: request.pattern,
        limit: request.limit ?? 200,
        excludes: request.excludes ? [...request.excludes] : [],
        signal: request.signal,
      });
    },
    spawnLsp(request: ExecHostLspSpawnRequest): ExecHostLspProcess {
      assertExecSandbox(request.policy, sandbox);
      const targetCwd = request.cwd === undefined
        ? request.policy.workspaceRoot
        : resolve(request.policy.workspaceRoot, request.cwd);
      if (!isWithin(request.policy.workspaceRoot, targetCwd)) {
        throw new KernelError('path_escapes_boundary', { detail: `LSP cwd ${targetCwd} escapes workspaceRoot` });
      }
      const child = spawn(request.command, request.args ? [...request.args] : [], {
        cwd: targetCwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, ...request.env },
      });
      activeChildren.add(child);
      child.on('close', () => { activeChildren.delete(child); });
      return {
        pid: child.pid,
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        kill: (signal?: NodeJS.Signals) => { child.kill(signal); },
      };
    },
    async copy(request: ExecHostCopyRequest): Promise<ExecHostCopyResult> {
      const maxBytes = request.maxBytes ?? EXEC_HOST_DEFAULT_COPY_MAX_BYTES;
      const source = await resolveReadable(request.sourcePath, request.policy);
      const destination = await resolveWritable(request.destinationPath, request.policy);
      const sourceInfo = await stat(source);
      if (!sourceInfo.isFile()) {
        throw new KernelError('exec_host_copy_not_file', { detail: `${request.sourcePath} is not a regular file` });
      }
      if (sourceInfo.size > maxBytes) {
        throw new KernelError('exec_host_copy_too_large', {
          detail: `source file size ${sourceInfo.size} exceeds maxBytes ${maxBytes}`,
        });
      }
      await mkdir(dirname(destination), { recursive: true });
      const flags = request.overwrite === true ? 'w' : 'wx';
      try {
        await pipeline(
          createReadStream(source),
          createWriteStream(destination, { flags }),
        );
      } catch (error) {
        if (errorCode(error) === 'EEXIST') {
          throw new KernelError('exec_host_copy_exists', {
            detail: `destination ${request.destinationPath} already exists`,
            cause: error,
          });
        }
        throw error;
      }
      return { bytesTransferred: sourceInfo.size };
    },
    dispose(): void {
      for (const child of activeChildren) {
        child.kill();
      }
      activeChildren.clear();
    },
  });
}
