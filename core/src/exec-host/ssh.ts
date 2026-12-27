/**
 * SSH remote `ExecHost` provider (user-layer config only, strict host key checking).
 *
 * @experimental Introduced in v0.1.8; contract may evolve before v0.2.0.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { KernelError } from '../errors.js';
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

export type SshConnectStage = 'connect' | 'platform' | 'node' | 'daemon' | 'ripgrep' | 'start';

export const SSH_MAX_DIAGNOSTIC_LINE_CHARS = 2_000;

export interface SshExecHostConfig {
  readonly handle: string;
  readonly host: string;
  readonly port?: number;
  readonly user?: string;
  readonly remoteCwd?: string;
  readonly displayName?: string;
  readonly identityFile?: string;
  readonly sshExecutable?: string;
}

export interface SshExecHostOptions {
  readonly onStage?: (stage: SshConnectStage) => void;
  readonly onDiagnostic?: (line: string) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function truncateDiagnosticLine(line: string): string {
  const normalized = line.replace(/\r?\n/g, ' ').trim();
  return normalized.length > SSH_MAX_DIAGNOSTIC_LINE_CHARS
    ? normalized.slice(0, SSH_MAX_DIAGNOSTIC_LINE_CHARS)
    : normalized;
}

export function parseSshExecHostConfigs(userLayer: Record<string, unknown> | undefined): readonly SshExecHostConfig[] {
  const rawRoot = userLayer?.exec_host;
  if (rawRoot === undefined) return [];
  if (!isRecord(rawRoot)) {
    throw new KernelError('exec_host_config_invalid', { detail: 'exec_host must be an object' });
  }
  const rawSsh = rawRoot.ssh;
  if (rawSsh === undefined) return [];
  if (!isRecord(rawSsh)) {
    throw new KernelError('exec_host_config_invalid', { detail: 'exec_host.ssh must be an object mapping handle to config' });
  }
  const configs: SshExecHostConfig[] = [];
  for (const [handle, entry] of Object.entries(rawSsh)) {
    if (!isRecord(entry) || typeof entry.host !== 'string' || entry.host.trim() === '') {
      throw new KernelError('exec_host_config_invalid', { detail: `exec_host.ssh.${handle}.host must be a non-empty string` });
    }
    if (entry.port !== undefined && (typeof entry.port !== 'number' || !Number.isInteger(entry.port) || entry.port < 1 || entry.port > 65535)) {
      throw new KernelError('exec_host_config_invalid', { detail: `exec_host.ssh.${handle}.port must be an integer between 1 and 65535` });
    }
    if (entry.user !== undefined && typeof entry.user !== 'string') {
      throw new KernelError('exec_host_config_invalid', { detail: `exec_host.ssh.${handle}.user must be a string` });
    }
    if (entry.remoteCwd !== undefined && typeof entry.remoteCwd !== 'string') {
      throw new KernelError('exec_host_config_invalid', { detail: `exec_host.ssh.${handle}.remoteCwd must be a string` });
    }
    if (entry.identityFile !== undefined && typeof entry.identityFile !== 'string') {
      throw new KernelError('exec_host_config_invalid', { detail: `exec_host.ssh.${handle}.identityFile must be a string` });
    }
    if (entry.displayName !== undefined && typeof entry.displayName !== 'string') {
      throw new KernelError('exec_host_config_invalid', { detail: `exec_host.ssh.${handle}.displayName must be a string` });
    }
    configs.push(Object.freeze({
      handle,
      host: entry.host.trim(),
      ...(entry.port === undefined ? {} : { port: entry.port }),
      ...(entry.user === undefined ? {} : { user: entry.user }),
      ...(entry.remoteCwd === undefined ? {} : { remoteCwd: entry.remoteCwd }),
      ...(entry.displayName === undefined ? {} : { displayName: entry.displayName }),
      ...(entry.identityFile === undefined ? {} : { identityFile: entry.identityFile }),
    }));
  }
  return Object.freeze(configs);
}

/**
 * Always enforces `StrictHostKeyChecking=yes` and `BatchMode=yes` so unknown host keys
 * and interactive passphrase prompts fail closed instead of hanging or silently trusting.
 */
export function buildSshArgs(config: SshExecHostConfig, remoteCommand?: string): string[] {
  const args: string[] = [
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=15',
  ];
  if (config.port !== undefined) {
    args.push('-p', String(config.port));
  }
  if (config.identityFile !== undefined && config.identityFile !== '') {
    args.push('-i', config.identityFile);
  }
  const target = config.user ? `${config.user}@${config.host}` : config.host;
  args.push(target);
  if (remoteCommand !== undefined) {
    args.push(remoteCommand);
  }
  return args;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function createSshExecHost(config: SshExecHostConfig, options: SshExecHostOptions = {}): ExecHost {
  const handle: ExecHostHandle = asExecHostHandle(config.handle);
  const sshExe = config.sshExecutable ?? 'ssh';
  const activeChildren = new Set<ChildProcess>();
  const diagnosticLines: string[] = [];

  const recordDiagnostic = (line: string): void => {
    const truncated = truncateDiagnosticLine(line);
    if (truncated === '') return;
    diagnosticLines.push(truncated);
    if (diagnosticLines.length > 50) diagnosticLines.shift();
    options.onDiagnostic?.(truncated);
  };

  const capabilities: ExecHostAuthResponse = Object.freeze({
    protocol: EXEC_HOST_PROTOCOL_VERSION,
    capabilities: Object.freeze(['fs', 'exec', 'ripgrep', 'lsp', 'copy'] as const),
    platform: 'remote-ssh',
    cwd: config.remoteCwd ?? '.',
    home: config.remoteCwd ?? '.',
    sandbox: Object.freeze({
      runners: Object.freeze(['ssh'] as const),
      enforcement: 'none' as const,
    }),
  });

  const runRemote = (
    remoteCommand: string,
    opts?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<ExecHostExecResult> => {
    if (opts?.signal?.aborted) {
      return Promise.resolve({ exitCode: null, stdout: '', stderr: '', outcome: 'cancelled' });
    }
    const args = buildSshArgs(config, remoteCommand);
    return new Promise<ExecHostExecResult>((resolvePromise, rejectPromise) => {
      const child = spawn(sshExe, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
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
        opts?.signal?.removeEventListener('abort', onAbort);
        fn();
      };

      const onAbort = () => {
        cancelled = true;
        child.kill();
      };
      opts?.signal?.addEventListener('abort', onAbort, { once: true });

      if (opts?.timeoutMs !== undefined && opts.timeoutMs > 0) {
        timer = setTimeout(() => {
          cancelled = true;
          child.kill();
        }, opts.timeoutMs);
      }

      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
      child.stderr?.on('data', (chunk: string) => {
        stderr += chunk;
        for (const line of chunk.split(/\r?\n/)) {
          if (line.trim() !== '') recordDiagnostic(line);
        }
      });
      child.on('error', (error) => {
        finish(() => rejectPromise(new KernelError('exec_host_ssh_failed', {
          detail: `failed to spawn ${sshExe}: ${error.message}`,
          cause: error,
        })));
      });
      child.on('close', (code) => {
        finish(() => {
          if (!cancelled && code === 255) {
            const detail = diagnosticLines.at(-1) ?? stderr.trim();
            rejectPromise(new KernelError('exec_host_ssh_auth_or_hostkey_failed', {
              detail: `SSH connection to ${config.host} failed (verify known_hosts, SSH agent/key, and Node 24 + ligule CLI on remote): ${truncateDiagnosticLine(detail)}`,
            }));
            return;
          }
          resolvePromise({
            exitCode: code,
            stdout,
            stderr,
            outcome: cancelled ? 'cancelled' : 'exited',
          });
        });
      });
    });
  };

  const assertWritable = (policy: SandboxExecutionPolicy, path: string): void => {
    if (policy.mode === 'read-only') {
      throw new KernelError('exec_host_write_forbidden', {
        detail: `write denied under read-only policy for ${path}`,
      });
    }
  };

  const fsApi: ExecHostFsApi = Object.freeze({
    async read(path: string): Promise<string> {
      const result = await runRemote(`cat -- ${shellQuote(path)}`);
      if (result.exitCode !== 0) {
        throw new KernelError('exec_host_ssh_fs_failed', { detail: truncateDiagnosticLine(result.stderr) });
      }
      return result.stdout;
    },
    async write(path: string, content: string, policy: SandboxExecutionPolicy): Promise<void> {
      assertWritable(policy, path);
      const b64 = Buffer.from(content, 'utf8').toString('base64');
      const result = await runRemote(`node -e "require('node:fs').writeFileSync(${JSON.stringify(path)}, Buffer.from('${b64}','base64'))"`);
      if (result.exitCode !== 0) {
        throw new KernelError('exec_host_ssh_fs_failed', { detail: truncateDiagnosticLine(result.stderr) });
      }
    },
    async create(path: string, content: string, policy: SandboxExecutionPolicy): Promise<void> {
      assertWritable(policy, path);
      const b64 = Buffer.from(content, 'utf8').toString('base64');
      const result = await runRemote(`node -e "require('node:fs').writeFileSync(${JSON.stringify(path)}, Buffer.from('${b64}','base64'), {flag:'wx'})"`);
      if (result.exitCode !== 0) {
        throw new KernelError('exec_host_ssh_fs_failed', { detail: truncateDiagnosticLine(result.stderr) });
      }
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
      const result = await runRemote(`rm -- ${shellQuote(path)}`);
      if (result.exitCode !== 0) {
        throw new KernelError('exec_host_ssh_fs_failed', { detail: truncateDiagnosticLine(result.stderr) });
      }
    },
    async list(path: string): Promise<readonly ExecHostDirEntry[]> {
      const result = await runRemote(`node -e "console.log(JSON.stringify(require('node:fs').readdirSync(${JSON.stringify(path)},{withFileTypes:true}).map(e=>({name:e.name,isFile:e.isFile(),isDirectory:e.isDirectory(),isSymbolicLink:e.isSymbolicLink()}))))"`);
      if (result.exitCode !== 0) {
        throw new KernelError('exec_host_ssh_fs_failed', { detail: truncateDiagnosticLine(result.stderr) });
      }
      return JSON.parse(result.stdout) as ExecHostDirEntry[];
    },
    async stat(path: string): Promise<ExecHostStatResult> {
      const result = await runRemote(`node -e "const s=require('node:fs').statSync(${JSON.stringify(path)});console.log(JSON.stringify({size:s.size,isFile:s.isFile(),isDirectory:s.isDirectory(),isSymbolicLink:s.isSymbolicLink(),mtimeMs:s.mtimeMs}))"`);
      if (result.exitCode !== 0) {
        throw new KernelError('exec_host_ssh_fs_failed', { detail: truncateDiagnosticLine(result.stderr) });
      }
      return JSON.parse(result.stdout) as ExecHostStatResult;
    },
    async realpath(path: string): Promise<string> {
      const result = await runRemote(`node -e "console.log(require('node:fs').realpathSync(${JSON.stringify(path)}))"`);
      if (result.exitCode !== 0) {
        throw new KernelError('exec_host_ssh_fs_failed', { detail: truncateDiagnosticLine(result.stderr) });
      }
      return result.stdout.trim();
    },
  });

  return Object.freeze({
    info: Object.freeze({
      handle,
      kind: 'ssh' as const,
      displayName: config.displayName ?? `SSH (${config.host})`,
    }),
    capabilities,
    fs: fsApi,
    async exec(request: ExecHostExecRequest): Promise<ExecHostExecResult> {
      if (request.policy.mode !== 'full-access') {
        throw new KernelError('sandbox_unavailable', {
          detail: `requested sandbox mode '${request.policy.mode}' but SSH ExecHost reports enforcement='none'`,
        });
      }
      options.onStage?.('connect');
      const fullCmd = request.args === undefined
        ? request.command
        : [request.command, ...request.args].map(shellQuote).join(' ');
      const wrapped = request.cwd ? `cd -- ${shellQuote(request.cwd)} && ${fullCmd}` : fullCmd;
      return runRemote(wrapped, { timeoutMs: request.timeoutMs, signal: request.signal });
    },
    async ripgrep(request: ExecHostRipgrepRequest): Promise<ExecHostRipgrepResult> {
      options.onStage?.('ripgrep');
      const limit = request.limit ?? 200;
      const target = request.target ?? '.';
      const result = await runRemote(
        `rg --no-config --no-ignore --hidden --no-heading --with-filename --line-number --fixed-strings -- ${shellQuote(request.pattern)} ${shellQuote(target)}`,
        { signal: request.signal },
      );
      if (result.exitCode !== 0 && result.exitCode !== 1) {
        throw new KernelError('exec_host_ssh_ripgrep_failed', { detail: truncateDiagnosticLine(result.stderr) });
      }
      const lines = result.stdout.split(/\r?\n/).filter((line) => line.length > 0);
      return {
        hits: lines.slice(0, limit),
        truncated: lines.length > limit,
      };
    },
    spawnLsp(request: ExecHostLspSpawnRequest): ExecHostLspProcess {
      if (request.policy.mode !== 'full-access') {
        throw new KernelError('sandbox_unavailable', {
          detail: `requested sandbox mode '${request.policy.mode}' but SSH ExecHost reports enforcement='none'`,
        });
      }
      options.onStage?.('start');
      const remoteCmd = [request.command, ...(request.args ?? [])].map(shellQuote).join(' ');
      const child = spawn(sshExe, buildSshArgs(config, remoteCmd), {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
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
    dispose(): void {
      for (const child of activeChildren) {
        child.kill();
      }
      activeChildren.clear();
    },
  });
}
