/**
 * Public exports for `core/src/exec-host/`.
 *
 * @experimental Introduced in v0.1.8; contract may evolve before v0.2.0.
 */
export {
  asExecHostHandle,
  EXEC_HOST_DEFAULT_COPY_MAX_BYTES,
  EXEC_HOST_MAX_FRAME_BYTES,
  EXEC_HOST_PROTOCOL_VERSION,
  type ExecHost,
  type ExecHostAuthRequest,
  type ExecHostAuthResponse,
  type ExecHostCapability,
  type ExecHostCopyRequest,
  type ExecHostCopyResult,
  type ExecHostDirEntry,
  type ExecHostExecRequest,
  type ExecHostExecResult,
  type ExecHostFsApi,
  type ExecHostFsEdit,
  type ExecHostHandle,
  type ExecHostInfo,
  type ExecHostKind,
  type ExecHostLspProcess,
  type ExecHostLspSpawnRequest,
  type ExecHostProtocolVersion,
  type ExecHostRegistry,
  type ExecHostRipgrepRequest,
  type ExecHostRipgrepResult,
  type ExecHostSandboxEnforcement,
  type ExecHostSandboxInfo,
  type ExecHostStatResult,
  type SandboxExecutionPolicy,
} from './types.js';
export {
  encodeExecHostFrame,
  ExecHostFrameDecoder,
  ExecHostRpcClient,
  verifyExecHostHandshake,
  type ExecHostRpcClientOptions,
  type ExecHostRpcRequest,
  type ExecHostRpcResponse,
  type ExecHostRpcTransport,
} from './protocol.js';
export { createExecHostRegistry } from './registry.js';
export { createLocalExecHost, type LocalExecHostOptions } from './local.js';
export {
  buildSshArgs,
  createSshExecHost,
  parseSshExecHostConfigs,
  SSH_MAX_DIAGNOSTIC_LINE_CHARS,
  truncateDiagnosticLine,
  type SshConnectStage,
  type SshExecHostConfig,
  type SshExecHostOptions,
} from './ssh.js';
export {
  buildDockerRunArgs,
  createContainerExecHost,
  parseContainerExecHostConfigs,
  validateContainerMounts,
  type ContainerExecHostConfig,
} from './container.js';
