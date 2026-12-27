/**
 * Unified `ExecHost` execution-world contracts.
 *
 * @experimental Introduced in v0.1.8; contract may evolve before v0.2.0.
 */

export type ExecHostHandle = string & { readonly __brand: 'ExecHostHandle' };

export type ExecHostKind = 'local' | 'ssh' | 'container';

export type ExecHostCapability = 'fs' | 'exec' | 'pty' | 'ripgrep' | 'lsp' | 'copy';

export interface ExecHostProtocolVersion {
  readonly major: number;
  readonly minor: number;
}

export const EXEC_HOST_PROTOCOL_VERSION: ExecHostProtocolVersion = Object.freeze({
  major: 1,
  minor: 0,
});

export const EXEC_HOST_MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const EXEC_HOST_DEFAULT_COPY_MAX_BYTES = 64 * 1024 * 1024;

export type ExecHostSandboxEnforcement = 'full' | 'none';

export interface ExecHostSandboxInfo {
  readonly runners: readonly string[];
  readonly enforcement: ExecHostSandboxEnforcement;
}

export interface SandboxExecutionPolicy {
  readonly mode: 'read-only' | 'workspace-write' | 'full-access';
  readonly workspaceRoot: string;
  readonly additionalWritableRoots?: readonly string[];
}

export interface ExecHostAuthRequest {
  readonly protocol: ExecHostProtocolVersion;
  readonly requiredCapabilities: readonly ExecHostCapability[];
  readonly packageVersion: string;
}

export interface ExecHostAuthResponse {
  readonly protocol: ExecHostProtocolVersion;
  readonly capabilities: readonly ExecHostCapability[];
  readonly platform: NodeJS.Platform | string;
  readonly cwd: string;
  readonly home: string;
  readonly sandbox: ExecHostSandboxInfo;
}

export interface ExecHostInfo {
  readonly handle: ExecHostHandle;
  readonly kind: ExecHostKind;
  readonly displayName: string;
}

export interface ExecHostStatResult {
  readonly size: number;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
  readonly mtimeMs: number;
}

export interface ExecHostDirEntry {
  readonly name: string;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
}

export interface ExecHostFsEdit {
  readonly oldText: string;
  readonly newText: string;
}

export interface ExecHostFsApi {
  read(path: string, policy: SandboxExecutionPolicy): Promise<string>;
  readBytes?(path: string, policy: SandboxExecutionPolicy): Promise<Buffer>;
  write(path: string, content: string, policy: SandboxExecutionPolicy): Promise<void>;
  writeBytes?(path: string, content: Buffer, policy: SandboxExecutionPolicy, options?: { readonly overwrite?: boolean }): Promise<void>;
  create(path: string, content: string, policy: SandboxExecutionPolicy): Promise<void>;
  edit(path: string, edit: ExecHostFsEdit, policy: SandboxExecutionPolicy): Promise<void>;
  delete(path: string, policy: SandboxExecutionPolicy): Promise<void>;
  list(path: string, policy: SandboxExecutionPolicy): Promise<readonly ExecHostDirEntry[]>;
  stat(path: string, policy: SandboxExecutionPolicy): Promise<ExecHostStatResult>;
  realpath(path: string, policy: SandboxExecutionPolicy): Promise<string>;
}

export interface ExecHostExecRequest {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly policy: SandboxExecutionPolicy;
  readonly signal?: AbortSignal;
}

export interface ExecHostExecResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly outcome: 'exited' | 'cancelled' | 'unknown';
}

export interface ExecHostRipgrepRequest {
  readonly pattern: string;
  readonly target?: string;
  readonly limit?: number;
  readonly excludes?: readonly string[];
  readonly policy: SandboxExecutionPolicy;
  readonly signal?: AbortSignal;
}

export interface ExecHostRipgrepResult {
  readonly hits: readonly string[];
  readonly truncated: boolean;
}

export interface ExecHostLspSpawnRequest {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly policy: SandboxExecutionPolicy;
}

export interface ExecHostLspProcess {
  readonly pid: number | undefined;
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  kill(signal?: NodeJS.Signals): void;
  readonly onExit?: (listener: (code: number | null, signal: NodeJS.Signals | null) => void) => void;
  readonly onError?: (listener: (error: Error) => void) => void;
}

export interface ExecHostCopyRequest {
  readonly sourcePath: string;
  readonly destinationPath: string;
  readonly maxBytes?: number;
  readonly overwrite?: boolean;
  readonly policy: SandboxExecutionPolicy;
}

export interface ExecHostCopyResult {
  readonly bytesTransferred: number;
}

export interface ExecHost {
  readonly info: ExecHostInfo;
  readonly capabilities: ExecHostAuthResponse;
  readonly fs: ExecHostFsApi;
  probe(signal?: AbortSignal): Promise<ExecHostAuthResponse>;
  exec(request: ExecHostExecRequest): Promise<ExecHostExecResult>;
  ripgrep(request: ExecHostRipgrepRequest): Promise<ExecHostRipgrepResult>;
  spawnLsp(request: ExecHostLspSpawnRequest): ExecHostLspProcess;
  copy(request: ExecHostCopyRequest): Promise<ExecHostCopyResult>;
  dispose(): Promise<void> | void;
}

export interface ExecHostRegistry {
  register(host: ExecHost): () => void;
  list(): readonly ExecHostInfo[];
  get(handle: ExecHostHandle): ExecHost;
  capabilities(handle: ExecHostHandle): ExecHostAuthResponse;
  probe(handle: ExecHostHandle, signal?: AbortSignal): Promise<ExecHostAuthResponse>;
  copy(
    from: ExecHostHandle,
    sourcePath: string,
    to: ExecHostHandle,
    destinationPath: string,
    options: {
      readonly policy: SandboxExecutionPolicy;
      readonly maxBytes?: number;
      readonly overwrite?: boolean;
    },
  ): Promise<ExecHostCopyResult>;
  dispose(): Promise<void>;
}

export function asExecHostHandle(value: string): ExecHostHandle {
  return value as ExecHostHandle;
}
