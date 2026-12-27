/**
 * Authenticated local transport for the Ligule Daemon.
 * - Linux/macOS: private Unix Domain Socket (dir 0700, socket 0600)
 * - Windows: Named Pipe (`\\.\pipe\ligule-<user-hash>-<instance>`) + constant-time token auth
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { userInfo } from 'node:os';
import { dataRoot } from '../data-root.js';
import { KernelError } from '../errors.js';

export const DAEMON_PROTOCOL_VERSION = 1;

export type DaemonClientKind = 'cli' | 'tui' | 'desktop' | 'web' | 'control';

export interface DaemonHandshakeRequest {
  readonly kind: 'handshake';
  readonly protocolVersion: number;
  readonly instanceId: string;
  readonly token: string;
  readonly client: DaemonClientKind;
}

export interface DaemonHandshakeResponse {
  readonly kind: 'handshake_ack';
  readonly ok: boolean;
  readonly protocolVersion: number;
  readonly instanceId?: string;
  /** Server-assigned trust role derived strictly from the presented credential. */
  readonly role?: 'human' | 'controller';
  readonly tokenKind?: 'ui' | 'control';
  readonly error?: { readonly code: string; readonly detail: string };
}

export interface DaemonDescriptor {
  readonly pid: number;
  readonly endpoint: string;
  readonly instanceId: string;
  /** Trusted local UI credential (`tui` / `desktop`). */
  readonly token: string;
  /** Separate lower-privilege credential for `control` / `cli` clients. */
  readonly controlToken: string;
  readonly protocolVersion: number;
  readonly startedAt: string;
}

/**
 * Low-privilege descriptor written separately for external control clients.
 * Intentionally omits the privileged local UI `token`.
 *
 * @experimental
 */
export interface DaemonControlDescriptor {
  readonly pid: number;
  readonly endpoint: string;
  readonly instanceId: string;
  readonly controlToken: string;
  readonly protocolVersion: number;
  readonly startedAt: string;
}

export function daemonDirectory(): string {
  return join(dataRoot(), 'daemon');
}

export function daemonDescriptorPath(): string {
  return join(daemonDirectory(), 'runtime.json');
}

export function daemonControlDescriptorPath(descriptorPath = daemonDescriptorPath()): string {
  return join(dirname(descriptorPath), 'control-runtime.json');
}

export function generateDaemonToken(): string {
  return randomBytes(32).toString('hex');
}

export function verifyDaemonToken(expected: string, provided: string): boolean {
  if (typeof expected !== 'string' || typeof provided !== 'string') return false;
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length || expectedBuf.length === 0) return false;
  return timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * Derive a platform-appropriate local IPC endpoint scoped to the current OS user.
 *
 * @experimental
 */
export function resolveDaemonEndpoint(instanceId: string, baseDir = daemonDirectory()): string {
  if (typeof instanceId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(instanceId)) {
    throw new KernelError('daemon_instance_id_invalid', { detail: String(instanceId) });
  }
  if (process.platform === 'win32') {
    const user = userInfo().username || 'user';
    const userHash = createHash('sha256').update(user.toLowerCase()).digest('hex').slice(0, 12);
    return `\\\\.\\pipe\\ligule-${userHash}-${instanceId}`;
  }
  return join(baseDir, `daemon-${instanceId}.sock`);
}

export const MAX_DAEMON_FRAME_BYTES = 128 * 1024;
export const DAEMON_HANDSHAKE_TIMEOUT_MS = 5_000;

export function prepareSocketEndpoint(endpoint: string): void {
  if (process.platform === 'win32') return;
  const dir = dirname(endpoint);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  rmSync(endpoint, { force: true });
}

export function secureSocketEndpoint(endpoint: string): void {
  if (process.platform === 'win32') return;
  chmodSync(endpoint, 0o600);
}

export function cleanupSocketEndpoint(endpoint: string): void {
  if (process.platform === 'win32') return;
  rmSync(endpoint, { force: true });
}

const VALID_CLIENTS = new Set<string>(['cli', 'tui', 'desktop', 'web', 'control']);

export function validateDaemonHandshake(
  message: unknown,
  expected: {
    readonly protocolVersion: number;
    readonly instanceId: string;
    readonly token: string;
    readonly controlToken?: string;
  },
): DaemonHandshakeResponse {
  if (typeof message !== 'object' || message === null || Array.isArray(message)) {
    return {
      kind: 'handshake_ack',
      ok: false,
      protocolVersion: expected.protocolVersion,
      error: { code: 'daemon_handshake_invalid', detail: 'handshake must be a JSON object' },
    };
  }
  const msg = message as Partial<DaemonHandshakeRequest>;
  if (msg.kind !== 'handshake') {
    return {
      kind: 'handshake_ack',
      ok: false,
      protocolVersion: expected.protocolVersion,
      error: { code: 'daemon_handshake_required', detail: 'first frame must be a handshake' },
    };
  }
  if (msg.protocolVersion !== expected.protocolVersion) {
    return {
      kind: 'handshake_ack',
      ok: false,
      protocolVersion: expected.protocolVersion,
      error: {
        code: 'daemon_protocol_mismatch',
        detail: `expected protocol ${expected.protocolVersion}, got ${String(msg.protocolVersion)}`,
      },
    };
  }
  if (msg.instanceId !== expected.instanceId) {
    return {
      kind: 'handshake_ack',
      ok: false,
      protocolVersion: expected.protocolVersion,
      error: { code: 'daemon_instance_mismatch', detail: 'instanceId mismatch' },
    };
  }
  if (typeof msg.client !== 'string' || !VALID_CLIENTS.has(msg.client)) {
    return {
      kind: 'handshake_ack',
      ok: false,
      protocolVersion: expected.protocolVersion,
      error: { code: 'daemon_client_invalid', detail: `unsupported client kind ${String(msg.client)}` },
    };
  }
  if (typeof msg.token !== 'string') {
    return {
      kind: 'handshake_ack',
      ok: false,
      protocolVersion: expected.protocolVersion,
      error: { code: 'daemon_auth_failed', detail: 'invalid authentication token' },
    };
  }
  const isUiToken = verifyDaemonToken(expected.token, msg.token);
  const isControlToken = expected.controlToken !== undefined && verifyDaemonToken(expected.controlToken, msg.token);
  if (!isUiToken && !isControlToken) {
    return {
      kind: 'handshake_ack',
      ok: false,
      protocolVersion: expected.protocolVersion,
      error: { code: 'daemon_auth_failed', detail: 'invalid authentication token' },
    };
  }
  // Control credential can never escalate to `human`, even if the handshake claims `client: 'tui'`.
  const role: 'human' | 'controller' = isUiToken && (msg.client === 'tui' || msg.client === 'desktop' || msg.client === 'web')
    ? 'human'
    : 'controller';
  return {
    kind: 'handshake_ack',
    ok: true,
    protocolVersion: expected.protocolVersion,
    instanceId: expected.instanceId,
    role,
    tokenKind: isUiToken ? 'ui' : 'control',
  };
}
