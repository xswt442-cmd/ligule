/**
 * SSH remote `ExecHost` provider (user-layer config only, strict host key checking).
 *
 * @experimental Introduced in v0.1.8; contract may evolve before v0.2.0.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { KernelError } from '../errors.js';
import { isRecord } from '../shared/guards.js';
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
  /** Programmatic-only prefix arguments prepended before SSH flags (never read from user config). */
  readonly prefixArgs?: readonly string[];
}

function assertSafeSshToken(value: string, label: string): string {
  if (value === '' || value.startsWith('-') || /[\s\u0000-\u001f\u007f]/.test(value)) {
    throw new KernelError('exec_host_config_invalid', {
      detail: `exec_host.ssh ${label} must not start with '-' or contain whitespace/control characters`,
    });
  }
  return value;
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
    const host = assertSafeSshToken(entry.host.trim(), `${handle}.host`);
    if (entry.user !== undefined) assertSafeSshToken(entry.user, `${handle}.user`);
    if (entry.identityFile !== undefined && entry.identityFile !== '') {
      if (entry.identityFile.startsWith('-') || /[\u0000-\u001f\u007f]/.test(entry.identityFile)) {
        throw new KernelError('exec_host_config_invalid', {
          detail: `exec_host.ssh.${handle}.identityFile must not start with '-' or contain control characters`,
        });
      }
    }
    configs.push(Object.freeze({
      handle,
      host,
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
  const host = assertSafeSshToken(config.host.trim(), `${config.handle}.host`);
  const user = config.user === undefined || config.user === '' ? undefined : assertSafeSshToken(config.user, `${config.handle}.user`);
  const args: string[] = [
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=15',
  ];
  if (config.port !== undefined) {
    args.push('-p', String(config.port));
  }
  if (config.identityFile !== undefined && config.identityFile !== '') {
    if (config.identityFile.startsWith('-') || /[\u0000-\u001f\u007f]/.test(config.identityFile)) {
      throw new KernelError('exec_host_config_invalid', {
        detail: `exec_host.ssh.${config.handle}.identityFile must not start with '-' or contain control characters`,
      });
    }
    args.push('-i', config.identityFile);
  }
  const target = user ? `${user}@${host}` : host;
  args.push('--', target);
  if (remoteCommand !== undefined) {
    args.push(remoteCommand);
  }
  return args;
}

const SSH_RESOLVE_WITHIN_HELPER = "function rw(r,t){const p=require('node:path'),f=require('node:fs');const rr=f.realpathSync(p.resolve(r));let a=p.resolve(rr,t);const m=[];while(true){try{const ra=f.realpathSync(a);const res=m.length?p.resolve(ra,...m):ra;const rel=p.relative(rr,res);if(rel==='..'||rel.startsWith('..'+p.sep)||p.isAbsolute(rel)){console.error('ESCAPES_BOUNDARY');process.exit(9);}return res;}catch(e){if(e.code!=='ENOENT'&&e.code!=='ENOTDIR')throw e;const pr=p.dirname(a);if(pr===a)throw e;m.unshift(p.basename(a));a=pr;}}}";
const SSH_NODE_READ_SCRIPT = `${SSH_RESOLVE_WITHIN_HELPER}const fs=require('node:fs');const p=rw(process.argv[1],process.argv[2]);process.stdout.write(fs.readFileSync(p));`;
const SSH_NODE_WRITE_SCRIPT = `${SSH_RESOLVE_WITHIN_HELPER}const fs=require('node:fs');const p=rw(process.argv[1],process.argv[2]);fs.writeFileSync(p,fs.readFileSync(0));`;
const SSH_NODE_CREATE_SCRIPT = `${SSH_RESOLVE_WITHIN_HELPER}const fs=require('node:fs');const p=rw(process.argv[1],process.argv[2]);fs.writeFileSync(p,fs.readFileSync(0),{flag:'wx'});`;
const SSH_NODE_DELETE_SCRIPT = `${SSH_RESOLVE_WITHIN_HELPER}const path=require('node:path'),fs=require('node:fs');const r=process.argv[1],t=process.argv[2];const rr=fs.realpathSync(path.resolve(r));const abs=path.resolve(rr,t);if(abs===rr){console.error('ESCAPES_BOUNDARY');process.exit(9);}const parent=rw(r,path.dirname(abs));const target=path.join(parent,path.basename(abs));const rel=path.relative(rr,target);if(rel===''||rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel)){console.error('ESCAPES_BOUNDARY');process.exit(9);}fs.unlinkSync(target);`;
const SSH_NODE_LIST_SCRIPT = `${SSH_RESOLVE_WITHIN_HELPER}const fs=require('node:fs');const p=rw(process.argv[1],process.argv[2]);console.log(JSON.stringify(fs.readdirSync(p,{withFileTypes:true}).map(e=>({name:e.name,isFile:e.isFile(),isDirectory:e.isDirectory(),isSymbolicLink:e.isSymbolicLink()}))));`;
const SSH_NODE_STAT_SCRIPT = `${SSH_RESOLVE_WITHIN_HELPER}const fs=require('node:fs');const s=fs.statSync(rw(process.argv[1],process.argv[2]));console.log(JSON.stringify({size:s.size,isFile:s.isFile(),isDirectory:s.isDirectory(),isSymbolicLink:s.isSymbolicLink(),mtimeMs:s.mtimeMs}));`;
const SSH_NODE_REALPATH_SCRIPT = `${SSH_RESOLVE_WITHIN_HELPER}const fs=require('node:fs');console.log(fs.realpathSync(rw(process.argv[1],process.argv[2])));`;
const SSH_NODE_COPY_SCRIPT = `${SSH_RESOLVE_WITHIN_HELPER}const fs=require('node:fs');const[r,s,d,m,o]=process.argv.slice(1);const rs=rw(r,s);const rd=rw(r,d);const st=fs.statSync(rs);if(!st.isFile()){console.error('NOT_FILE');process.exit(2);}if(st.size>Number(m)){console.error('TOO_LARGE:'+st.size);process.exit(3);}fs.copyFileSync(rs,rd,o==='1'?0:fs.constants.COPYFILE_EXCL);console.log(st.size);`;

function buildRemoteEnvPrefix(env: Readonly<Record<string, string>> | undefined): string {
  if (env === undefined) return '';
  const entries = Object.entries(env);
  if (entries.length === 0) return '';
  const assignments = entries.map(([key, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new KernelError('exec_host_config_invalid', { detail: `invalid env variable name: ${key}` });
    }
    return `${key}=${shellQuote(value)}`;
  });
  return `env -- ${assignments.join(' ')} `;
}

function assertRemotePathWithin(path: string, policy: SandboxExecutionPolicy): string {
  const normalizedRoot = policy.workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  const normalizedPath = path.replace(/\\/g, '/');
  if (normalizedPath.includes('\0') || /(^|\/)\.\.(\/|$)/.test(normalizedPath)) {
    throw new KernelError('path_escapes_boundary', { detail: `remote path ${path} contains traversal segments` });
  }
  if (normalizedRoot !== '' && normalizedRoot !== '.') {
    const isAbsolutePath = normalizedPath.startsWith('/') || /^[A-Za-z]:\//.test(normalizedPath);
    if (isAbsolutePath) {
      const within = normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}/`);
      if (!within) {
        throw new KernelError('path_escapes_boundary', { detail: `remote path ${path} escapes workspaceRoot ${policy.workspaceRoot}` });
      }
      return normalizedPath;
    }
    return `${normalizedRoot}/${normalizedPath.replace(/^\.\/+/, '')}`;
  }
  return normalizedPath;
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
    opts?: { readonly timeoutMs?: number; readonly signal?: AbortSignal; readonly stdin?: Buffer | string },
  ): Promise<ExecHostExecResult> => {
    if (opts?.signal?.aborted) {
      return Promise.resolve({ exitCode: null, stdout: '', stderr: '', outcome: 'cancelled' });
    }
    const args = [...(options.prefixArgs ?? []), ...buildSshArgs(config, remoteCommand)];
    return new Promise<ExecHostExecResult>((resolvePromise, rejectPromise) => {
      const child = spawn(sshExe, args, {
        stdio: [opts?.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
      if (opts?.stdin !== undefined && child.stdin !== null) {
        child.stdin.on('error', () => { /* remote may close early; exit code surfaces the error */ });
        child.stdin.end(opts.stdin);
      }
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
            if (/permission denied|host key verification failed|publickey|authentication failed|host key/i.test(detail)) {
              rejectPromise(new KernelError('exec_host_ssh_auth_or_hostkey_failed', {
                detail: `SSH connection to ${config.host} failed (verify known_hosts, SSH agent/key, and Node 24 + ligule CLI on remote): ${truncateDiagnosticLine(detail)}`,
              }));
              return;
            }
            if (/connection closed|broken pipe|connection reset|timed out|lost connection/i.test(detail)) {
              resolvePromise({ exitCode: null, stdout, stderr, outcome: 'unknown' });
              return;
            }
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

  const runRemoteBuffer = (
    remoteCommand: string,
    opts?: { readonly timeoutMs?: number; readonly signal?: AbortSignal; readonly stdin?: Buffer | string },
  ): Promise<{ exitCode: number | null; stdout: Buffer; stderr: string }> => {
    const args = [...(options.prefixArgs ?? []), ...buildSshArgs(config, remoteCommand)];
    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(sshExe, args, {
        stdio: [opts?.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
      if (opts?.stdin !== undefined && child.stdin !== null) {
        child.stdin.on('error', () => { /* remote may close early */ });
        child.stdin.end(opts.stdin);
      }
      activeChildren.add(child);
      const chunks: Buffer[] = [];
      let stderr = '';
      child.stdout?.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
      child.on('error', (error) => {
        activeChildren.delete(child);
        rejectPromise(new KernelError('exec_host_ssh_failed', { detail: error.message, cause: error }));
      });
      child.on('close', (code) => {
        activeChildren.delete(child);
        resolvePromise({ exitCode: code, stdout: Buffer.concat(chunks), stderr });
      });
    });
  };

  const fsApi: ExecHostFsApi = Object.freeze({
    async read(path: string, policy: SandboxExecutionPolicy): Promise<string> {
      const safePath = assertRemotePathWithin(path, policy);
      const result = await runRemote(
        `node -e ${shellQuote(SSH_NODE_READ_SCRIPT)} -- ${shellQuote(policy.workspaceRoot)} ${shellQuote(safePath)}`,
      );
      if (result.exitCode === 9) throw new KernelError('path_escapes_boundary', { detail: `remote path escapes workspaceRoot: ${path}` });
      if (result.exitCode !== 0) {
        throw new KernelError('exec_host_ssh_fs_failed', { detail: truncateDiagnosticLine(result.stderr) });
      }
      return result.stdout;
    },
    async readBytes(path: string, policy: SandboxExecutionPolicy): Promise<Buffer> {
      const safePath = assertRemotePathWithin(path, policy);
      const result = await runRemoteBuffer(
        `node -e ${shellQuote(SSH_NODE_READ_SCRIPT)} -- ${shellQuote(policy.workspaceRoot)} ${shellQuote(safePath)}`,
      );
      if (result.exitCode === 9) throw new KernelError('path_escapes_boundary', { detail: `remote path escapes workspaceRoot: ${path}` });
      if (result.exitCode !== 0) {
        throw new KernelError('exec_host_ssh_fs_failed', { detail: truncateDiagnosticLine(result.stderr) });
      }
      return result.stdout;
    },
    async write(path: string, content: string, policy: SandboxExecutionPolicy): Promise<void> {
      assertWritable(policy, path);
      const safePath = assertRemotePathWithin(path, policy);
      const result = await runRemote(
        `node -e ${shellQuote(SSH_NODE_WRITE_SCRIPT)} -- ${shellQuote(policy.workspaceRoot)} ${shellQuote(safePath)}`,
        { stdin: Buffer.from(content, 'utf8') },
      );
      if (result.exitCode === 9) throw new KernelError('path_escapes_boundary', { detail: `remote path escapes workspaceRoot: ${path}` });
      if (result.exitCode !== 0) {
        throw new KernelError('exec_host_ssh_fs_failed', { detail: truncateDiagnosticLine(result.stderr) });
      }
    },
    async writeBytes(
      path: string,
      content: Buffer,
      policy: SandboxExecutionPolicy,
      opts?: { readonly overwrite?: boolean },
    ): Promise<void> {
      assertWritable(policy, path);
      const safePath = assertRemotePathWithin(path, policy);
      const script = opts?.overwrite === true ? SSH_NODE_WRITE_SCRIPT : SSH_NODE_CREATE_SCRIPT;
      const result = await runRemote(
        `node -e ${shellQuote(script)} -- ${shellQuote(policy.workspaceRoot)} ${shellQuote(safePath)}`,
        { stdin: content },
      );
      if (result.exitCode === 9) throw new KernelError('path_escapes_boundary', { detail: `remote path escapes workspaceRoot: ${path}` });
      if (result.exitCode !== 0) {
        throw new KernelError('exec_host_ssh_fs_failed', { detail: truncateDiagnosticLine(result.stderr) });
      }
    },
    async create(path: string, content: string, policy: SandboxExecutionPolicy): Promise<void> {
      assertWritable(policy, path);
      const safePath = assertRemotePathWithin(path, policy);
      const result = await runRemote(
        `node -e ${shellQuote(SSH_NODE_CREATE_SCRIPT)} -- ${shellQuote(policy.workspaceRoot)} ${shellQuote(safePath)}`,
        { stdin: Buffer.from(content, 'utf8') },
      );
      if (result.exitCode === 9) throw new KernelError('path_escapes_boundary', { detail: `remote path escapes workspaceRoot: ${path}` });
      if (result.exitCode !== 0) {
        throw new KernelError('exec_host_ssh_fs_failed', { detail: truncateDiagnosticLine(result.stderr) });
      }
    },
    async edit(path: string, edit: ExecHostFsEdit, policy: SandboxExecutionPolicy): Promise<void> {
      assertWritable(policy, path);
      const safePath = assertRemotePathWithin(path, policy);
      const current = await fsApi.read(safePath, policy);
      const idx = current.indexOf(edit.oldText);
      if (idx === -1) throw new KernelError('exec_host_edit_not_found', { detail: `oldText not found in ${path}` });
      await fsApi.write(safePath, `${current.slice(0, idx)}${edit.newText}${current.slice(idx + edit.oldText.length)}`, policy);
    },
    async delete(path: string, policy: SandboxExecutionPolicy): Promise<void> {
      assertWritable(policy, path);
      const safePath = assertRemotePathWithin(path, policy);
      const result = await runRemote(
        `node -e ${shellQuote(SSH_NODE_DELETE_SCRIPT)} -- ${shellQuote(policy.workspaceRoot)} ${shellQuote(safePath)}`,
      );
      if (result.exitCode === 9) throw new KernelError('path_escapes_boundary', { detail: `remote path escapes workspaceRoot: ${path}` });
      if (result.exitCode !== 0) {
        throw new KernelError('exec_host_ssh_fs_failed', { detail: truncateDiagnosticLine(result.stderr) });
      }
    },
    async list(path: string, policy: SandboxExecutionPolicy): Promise<readonly ExecHostDirEntry[]> {
      const safePath = assertRemotePathWithin(path, policy);
      const result = await runRemote(
        `node -e ${shellQuote(SSH_NODE_LIST_SCRIPT)} -- ${shellQuote(policy.workspaceRoot)} ${shellQuote(safePath)}`,
      );
      if (result.exitCode === 9) throw new KernelError('path_escapes_boundary', { detail: `remote path escapes workspaceRoot: ${path}` });
      if (result.exitCode !== 0) {
        throw new KernelError('exec_host_ssh_fs_failed', { detail: truncateDiagnosticLine(result.stderr) });
      }
      return JSON.parse(result.stdout) as ExecHostDirEntry[];
    },
    async stat(path: string, policy: SandboxExecutionPolicy): Promise<ExecHostStatResult> {
      const safePath = assertRemotePathWithin(path, policy);
      const result = await runRemote(
        `node -e ${shellQuote(SSH_NODE_STAT_SCRIPT)} -- ${shellQuote(policy.workspaceRoot)} ${shellQuote(safePath)}`,
      );
      if (result.exitCode === 9) throw new KernelError('path_escapes_boundary', { detail: `remote path escapes workspaceRoot: ${path}` });
      if (result.exitCode !== 0) {
        throw new KernelError('exec_host_ssh_fs_failed', { detail: truncateDiagnosticLine(result.stderr) });
      }
      return JSON.parse(result.stdout) as ExecHostStatResult;
    },
    async realpath(path: string, policy: SandboxExecutionPolicy): Promise<string> {
      const safePath = assertRemotePathWithin(path, policy);
      const result = await runRemote(
        `node -e ${shellQuote(SSH_NODE_REALPATH_SCRIPT)} -- ${shellQuote(policy.workspaceRoot)} ${shellQuote(safePath)}`,
      );
      if (result.exitCode === 9) throw new KernelError('path_escapes_boundary', { detail: `remote path escapes workspaceRoot: ${path}` });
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
    async probe(signal?: AbortSignal): Promise<ExecHostAuthResponse> {
      options.onStage?.('connect');
      const connectRes = await runRemote('echo ligule-ok', { timeoutMs: 15_000, signal });
      if (connectRes.exitCode !== 0 || !connectRes.stdout.includes('ligule-ok')) {
        throw new KernelError('exec_host_ssh_probe_failed', { detail: truncateDiagnosticLine(connectRes.stderr || 'SSH probe failed') });
      }
      options.onStage?.('platform');
      const platformRes = await runRemote('uname -s', { timeoutMs: 10_000, signal });
      options.onStage?.('node');
      const nodeRes = await runRemote('node -v', { timeoutMs: 10_000, signal });
      if (nodeRes.exitCode !== 0) {
        throw new KernelError('exec_host_ssh_node_missing', { detail: truncateDiagnosticLine(nodeRes.stderr || 'node is unavailable on remote host') });
      }
      options.onStage?.('daemon');
      options.onStage?.('ripgrep');
      const rgRes = await runRemote('rg --version', { timeoutMs: 10_000, signal });
      options.onStage?.('start');
      const detectedCaps: ExecHostAuthResponse['capabilities'] = rgRes.exitCode === 0
        ? ['fs', 'exec', 'lsp', 'copy', 'ripgrep']
        : ['fs', 'exec', 'lsp', 'copy'];
      return Object.freeze({
        protocol: EXEC_HOST_PROTOCOL_VERSION,
        capabilities: Object.freeze([...detectedCaps]),
        platform: platformRes.exitCode === 0 && platformRes.stdout.trim() !== '' ? platformRes.stdout.trim().toLowerCase() : 'remote-ssh',
        cwd: config.remoteCwd ?? '.',
        home: config.remoteCwd ?? '.',
        sandbox: Object.freeze({
          runners: Object.freeze(['ssh'] as const),
          enforcement: 'none' as const,
        }),
      });
    },
    async exec(request: ExecHostExecRequest): Promise<ExecHostExecResult> {
      if (request.policy.mode !== 'full-access') {
        throw new KernelError('sandbox_unavailable', {
          detail: `requested sandbox mode '${request.policy.mode}' but SSH ExecHost reports enforcement='none'`,
        });
      }
      options.onStage?.('connect');
      const envPrefix = buildRemoteEnvPrefix(request.env);
      const fullCmd = request.args === undefined
        ? `${envPrefix}${request.command}`
        : `${envPrefix}${[request.command, ...request.args].map(shellQuote).join(' ')}`;
      const effectiveCwd = request.cwd ?? request.policy.workspaceRoot ?? config.remoteCwd;
      const wrapped = effectiveCwd ? `cd -- ${shellQuote(effectiveCwd)} && ${fullCmd}` : fullCmd;
      return runRemote(wrapped, { timeoutMs: request.timeoutMs, signal: request.signal });
    },
    async ripgrep(request: ExecHostRipgrepRequest): Promise<ExecHostRipgrepResult> {
      options.onStage?.('ripgrep');
      const limit = request.limit ?? 200;
      const safeTarget = assertRemotePathWithin(request.target ?? '.', request.policy);
      const excludeArgs = (request.excludes ?? [])
        .flatMap((name) => ['--glob', `!**/${name}`, '--glob', `!**/${name}/**`])
        .map(shellQuote);
      const wsRoot = request.policy.workspaceRoot || config.remoteCwd || '.';
      const result = await runRemote(
        `cd -- ${shellQuote(wsRoot)} && rg --no-config --no-ignore --hidden --no-heading --with-filename --line-number --fixed-strings ${excludeArgs.join(' ')} -- ${shellQuote(request.pattern)} ${shellQuote(safeTarget)}`,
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
      const envPrefix = buildRemoteEnvPrefix(request.env);
      const baseCmd = `${envPrefix}${[request.command, ...(request.args ?? [])].map(shellQuote).join(' ')}`;
      const effectiveCwd = request.cwd ?? request.policy.workspaceRoot ?? config.remoteCwd;
      const remoteCmd = effectiveCwd ? `cd -- ${shellQuote(effectiveCwd)} && ${baseCmd}` : baseCmd;
      const child = spawn(sshExe, [...(options.prefixArgs ?? []), ...buildSshArgs(config, remoteCmd)], {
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
        onExit: (listener) => { child.once('exit', listener); },
        onError: (listener) => { child.once('error', listener); },
      };
    },
    async copy(request: ExecHostCopyRequest): Promise<ExecHostCopyResult> {
      assertWritable(request.policy, request.destinationPath);
      const safeSource = assertRemotePathWithin(request.sourcePath, request.policy);
      const safeDest = assertRemotePathWithin(request.destinationPath, request.policy);
      const maxBytes = request.maxBytes ?? EXEC_HOST_DEFAULT_COPY_MAX_BYTES;
      const result = await runRemote(
        `node -e ${shellQuote(SSH_NODE_COPY_SCRIPT)} -- ${shellQuote(request.policy.workspaceRoot)} ${shellQuote(safeSource)} ${shellQuote(safeDest)} ${String(maxBytes)} ${request.overwrite === true ? '1' : '0'}`,
      );
      if (result.exitCode === 9) throw new KernelError('path_escapes_boundary', { detail: 'remote copy path escapes workspaceRoot' });
      if (result.exitCode === 2) throw new KernelError('exec_host_copy_not_file', { detail: `${request.sourcePath} is not a regular file` });
      if (result.exitCode === 3) throw new KernelError('exec_host_copy_too_large', { detail: `file size exceeds maxBytes ${maxBytes}` });
      if (result.exitCode !== 0) throw new KernelError('exec_host_ssh_fs_failed', { detail: truncateDiagnosticLine(result.stderr) });
      return { bytesTransferred: Number(result.stdout.trim()) || 0 };
    },
    dispose(): void {
      for (const child of activeChildren) {
        child.kill();
      }
      activeChildren.clear();
    },
  });
}
