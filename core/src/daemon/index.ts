/**
 * Resident Daemon, local authenticated transport, lifecycle, and replay barrel.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
export {
  connectDaemonClient,
  type DaemonClient,
  type DaemonNotification,
} from './client.js';
export {
  claimDaemonDescriptor,
  isProcessAlive,
  readDaemonControlDescriptor,
  readDaemonDescriptor,
  releaseDaemonDescriptor,
} from './lifecycle.js';
export {
  createSessionReplayBuffer,
  type ReplayedSessionFrame,
  type SessionReplayBuffer,
  type SessionReplayBufferOptions,
  type SessionReplaySnapshot,
} from './replay.js';
export {
  createDaemonServer,
  loadDaemonUserConfig,
  type DaemonServer,
  type DaemonServerOptions,
  type DaemonStatus,
} from './server.js';
export {
  cleanupSocketEndpoint,
  DAEMON_HANDSHAKE_TIMEOUT_MS,
  DAEMON_PROTOCOL_VERSION,
  daemonControlDescriptorPath,
  daemonDescriptorPath,
  daemonDirectory,
  generateDaemonToken,
  MAX_DAEMON_FRAME_BYTES,
  prepareSocketEndpoint,
  resolveDaemonEndpoint,
  secureSocketEndpoint,
  validateDaemonHandshake,
  verifyDaemonToken,
  type DaemonClientKind,
  type DaemonControlDescriptor,
  type DaemonDescriptor,
  type DaemonHandshakeRequest,
  type DaemonHandshakeResponse,
} from './transport.js';
