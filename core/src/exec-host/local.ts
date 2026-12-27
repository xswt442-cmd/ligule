/**
 * Default local `ExecHost` provider backed by `capability/`.
 *
 * @experimental Introduced in v0.1.8; contract may evolve before v0.2.0.
 */
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { KernelError } from '../errors.js';
import { isWithin, resolveWithin } from '../capability/paths.js';
import { resolveRipgrep, searchWithRipgrep } from '../capability/ripgrep.js';
import { runManagedExec } from '../capability/exec.js';
import { resolveShell } from '../capability/shell.js';
import { createPermissionContext } from '../permission.js';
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
    async readBytes(path: string, policy: SandboxExecutionPolicy): Promise<Buffer> {
      const target = await resolveReadable(path, policy);
      return readFile(target);
    },
    async write(path: string, content: string, policy: SandboxExecutionPolicy): Promise<void> {
      const target = await resolveWritable(path, policy);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, 'utf8');
    },
    async writeBytes(
      path: string,
      content: Buffer,
      policy: SandboxExecutionPolicy,
      options?: { readonly overwrite?: boolean },
    ): Promise<void> {
      const target = await resolveWritable(path, policy);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, { flag: options?.overwrite === true ? 'w' : 'wx' });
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
  const activeLeases = new Set<{ stop: () => Promise<void> }>();

  const killTree = (child: ReturnType<typeof spawn>, signal?: NodeJS.Signals): void => {
    if (process.platform !== 'win32' && child.pid !== undefined) {
      try {
        process.kill(-child.pid, signal ?? 'SIGTERM');
        return;
      } catch {
        // Fall through to direct child kill when process group already exited.
      }
    }
    child.kill(signal);
  };

  return Object.freeze({
    info: Object.freeze({
      handle,
      kind: 'local' as const,
      displayName: options.displayName ?? 'Local',
    }),
    capabilities,
    fs: fsApi,
    async probe(): Promise<ExecHostAuthResponse> {
      const freshSandbox = options.sandbox ?? await defaultSandboxInfo();
      return Object.freeze({
        protocol: EXEC_HOST_PROTOCOL_VERSION,
        capabilities: Object.freeze(['fs', 'exec', 'ripgrep', 'lsp', 'copy'] as const),
        platform: process.platform,
        cwd,
        home: await resolveHomeDirectory(),
        sandbox: freshSandbox,
      });
    },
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

      if (request.policy.mode !== 'full-access') {
        const snapshot = await detectPermissionCapabilities();
        const shell = resolveShell({});
        const permission = createPermissionContext(
          request.policy.mode,
          'disabled',
          snapshot.capabilities,
          { profiles: snapshot.profiles, workspaceTrusted: true },
        );
        const controller = new AbortController();
        const onAbort = () => controller.abort();
        request.signal?.addEventListener('abort', onAbort, { once: true });
        let timedOut = false;
        const timer = request.timeoutMs !== undefined && request.timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              controller.abort();
            }, request.timeoutMs)
          : undefined;
        const commandText = request.args === undefined
          ? request.command
          : [request.command, ...request.args].map((part) => (/\s|["']/u.test(part) ? JSON.stringify(part) : part)).join(' ');
        try {
          const managed = await runManagedExec<{ readonly exitCode: number; readonly text: string }>(
            { command: commandText, cwd: targetCwd },
            {
              config: {
                workspaceRoot: request.policy.workspaceRoot,
                boundary: request.policy.workspaceRoot,
                ...(request.timeoutMs !== undefined && request.timeoutMs > 0
                  ? { limits: { execTimeoutMs: request.timeoutMs } as NonNullable<Parameters<typeof runManagedExec>[1]['config']['limits']> }
                  : {}),
              },
              permission,
              shell,
              signal: controller.signal,
            },
            async (lease) => {
              activeLeases.add(lease);
              const stopLease = () => {
                void lease.stop().catch(() => undefined);
              };
              controller.signal.addEventListener('abort', stopLease, { once: true });
              try {
                if (controller.signal.aborted) {
                  await lease.stop().catch(() => undefined);
                  return { exitCode: -1, text: lease.logs() };
                }
                const exitCode = await lease.completion;
                return { exitCode, text: lease.logs() };
              } catch (error) {
                if (timedOut || controller.signal.aborted) {
                  return { exitCode: -1, text: lease.logs() };
                }
                throw error;
              } finally {
                controller.signal.removeEventListener('abort', stopLease);
                activeLeases.delete(lease);
              }
            },
          );
          if (timedOut || controller.signal.aborted) {
            return { exitCode: null, stdout: managed.text, stderr: '', outcome: 'cancelled' };
          }
          return {
            exitCode: managed.exitCode,
            stdout: managed.text,
            stderr: '',
            outcome: 'exited',
          };
        } finally {
          if (timer !== undefined) clearTimeout(timer);
          request.signal?.removeEventListener('abort', onAbort);
        }
      }

      return new Promise<ExecHostExecResult>((resolvePromise, rejectPromise) => {
        const useShell = request.args === undefined;
        const child = useShell
          ? spawn(request.command, {
              cwd: targetCwd,
              shell: true,
              detached: process.platform !== 'win32',
              windowsHide: true,
              env: { ...process.env, ...request.env },
            })
          : spawn(request.command, [...request.args], {
              cwd: targetCwd,
              shell: false,
              detached: process.platform !== 'win32',
              windowsHide: true,
              env: { ...process.env, ...request.env },
            });
        activeChildren.add(child);
        let stdout = '';
        let stderr = '';
        let cancelled = false;
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          activeChildren.delete(child);
          if (timer !== undefined) clearTimeout(timer);
          if (forceKillTimer !== undefined) clearTimeout(forceKillTimer);
          request.signal?.removeEventListener('abort', onAbort);
          fn();
        };

        const killChild = () => {
          cancelled = true;
          killTree(child, 'SIGTERM');
          if (forceKillTimer === undefined) {
            forceKillTimer = setTimeout(() => {
              if (!settled) killTree(child, 'SIGKILL');
            }, 500);
            forceKillTimer.unref?.();
          }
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
      if (request.policy.mode !== 'full-access') {
        throw new KernelError('sandbox_unavailable', {
          detail: `local LSP spawn requires full-access policy (got '${request.policy.mode}')`,
        });
      }
      const rawRoot = resolve(request.policy.workspaceRoot);
      const realRoot = existsSync(rawRoot) ? realpathSync(rawRoot) : rawRoot;
      const candidateCwd = request.cwd === undefined ? rawRoot : resolve(rawRoot, request.cwd);
      const realCwd = existsSync(candidateCwd) ? realpathSync(candidateCwd) : candidateCwd;
      if (!isWithin(realRoot, realCwd)) {
        throw new KernelError('path_escapes_boundary', { detail: `LSP cwd ${candidateCwd} escapes workspaceRoot` });
      }
      const child = spawn(request.command, request.args ? [...request.args] : [], {
        cwd: realCwd,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, ...request.env },
      });
      activeChildren.add(child);
      child.on('close', () => {
        activeChildren.delete(child);
      });
      return {
        pid: child.pid,
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        kill: (signal?: NodeJS.Signals) => { killTree(child, signal); },
        onExit: (listener) => { child.once('exit', listener); },
        onError: (listener) => { child.once('error', listener); },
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
    async dispose(): Promise<void> {
      const leases = [...activeLeases];
      activeLeases.clear();
      await Promise.allSettled(leases.map((lease) => lease.stop()));

      const children = [...activeChildren];
      await Promise.all(children.map((child) => new Promise<void>((resolveChild) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          killTree(child, 'SIGKILL');
          activeChildren.delete(child);
          resolveChild();
          return;
        }
        const forceTimer = setTimeout(() => {
          killTree(child, 'SIGKILL');
        }, 500);
        forceTimer.unref?.();
        const done = () => {
          clearTimeout(forceTimer);
          activeChildren.delete(child);
          resolveChild();
        };
        child.once('close', done);
        child.once('error', done);
        killTree(child, 'SIGTERM');
      })));
      activeChildren.clear();
    },
  });
}
