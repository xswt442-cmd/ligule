/**
 * Multi-client, multi-workspace resident Daemon server with separated UI/Control
 * token authentication, real per-workspace Host hosting, SQLite WAL + Durable
 * Engine persistence, bidirectional approval forwarding, active heartbeat/zombie
 * eviction, idle shutdown, and cursor-backed replay with JSONL fallback.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer, type Server, type Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createInteractivePermissionContext } from '../capability/permission-capabilities.js';
import { KernelError } from '../errors.js';
import { createDurableEngine, type DurableEngine } from '../durable/engine.js';
import { parkInteraction, settleInteraction } from '../durable/interaction-signal.js';
import { reconcileUnknownOutcomesToSessionLogs } from '../durable/recovery-bridge.js';
import type { DurableTaskRecord } from '../durable/types.js';
import { MEMORY_EXTRACT_TASK_KIND } from '../memory/extract.js';
import { createCronScheduler, createWebhookServer, type AutomationRecord, type WebhookServer } from '../automation/index.js';
import {
  createFeishuAdapter,
  createImService,
  createTelegramAdapter,
  parseFeishuInboundEvent,
  parseTelegramApprovalCallback,
  parseTelegramInboundMessage,
  type ImAllowlist,
  type ImService,
} from '../im/index.js';
import { IM_SERVICE } from '../runtime/seams.js';
import { createPermissionContext } from '../kernel/permission.js';
import { isTrusted } from '../kernel/workspace-trust.js';
import { createControl } from '../host/control.js';
import { delegationPathOf, listDelegationGrants, recordDelegationEvent, requireDelegationGrant } from '../host/agent-control.js';
import { loadUserConfigLayer } from '../kernel/config-file.js';
import { createConfigStore } from '../kernel/config-store.js';
import { createRuntimeContainer, type RuntimeContainer } from '../runtime/container.js';
import { sessionDirectory } from '../session/list.js';
import { createSqliteSessionBridge } from '../session/sqlite-bridge.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../storage/migrations.js';
import { defaultStateDatabasePath, openSqliteDatabase, type SqliteDatabase } from '../storage/sqlite.js';
import { workspaceIdentity } from '../workspace-identity.js';
import { ENTRY_TRUSTED_UI } from '../host/entry.js';
import { loadHostEnvironment } from '../host/environment.js';
import { createHost } from '../host/host.js';
import { HOST_CONNECTION_TRUST } from '../host/types.js';
import { METHODS as HOST_METHODS } from '../host/protocol.js';
import type { Host, HostClientConnection } from '../host/types.js';
import { claimDaemonDescriptor, releaseDaemonDescriptor } from './lifecycle.js';
import { createSessionReplayBuffer, type SessionReplayBuffer } from './replay.js';
import {
  cleanupSocketEndpoint,
  DAEMON_HANDSHAKE_TIMEOUT_MS,
  DAEMON_PROTOCOL_VERSION,
  daemonDescriptorPath,
  generateDaemonToken,
  MAX_DAEMON_FRAME_BYTES,
  prepareSocketEndpoint,
  resolveDaemonEndpoint,
  secureSocketEndpoint,
  validateDaemonHandshake,
  type DaemonClientKind,
  type DaemonDescriptor,
} from './transport.js';

export interface DaemonServerOptions {
  readonly instanceId?: string;
  readonly endpoint?: string;
  readonly descriptorPath?: string;
  readonly token?: string;
  readonly controlToken?: string;
  readonly sqlite?: SqliteDatabase;
  readonly sqlitePath?: string;
  readonly durable?: DurableEngine;
  readonly replayBuffer?: SessionReplayBuffer;
  readonly hostFactory?: (workspaceRoot: string, runtime: RuntimeContainer, shared: {
    readonly sqlite: SqliteDatabase;
    readonly durable: DurableEngine;
  }) => Promise<Host> | Host;
  readonly grantHostFactory?: (workspaceRoot: string, runtime: RuntimeContainer, shared: {
    readonly sqlite: SqliteDatabase;
    readonly durable: DurableEngine;
    readonly permission: ReturnType<typeof createPermissionContext>;
    readonly agentControl: {
      readonly grantId: string;
      readonly storePath: string;
      readonly operator: false;
      readonly validate: () => Promise<Awaited<ReturnType<typeof requireDelegationGrant>>>;
    };
  }) => Promise<Host> | Host;
  readonly idleExitMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly clientIdleTimeoutMs?: number;
  readonly onCheckpoint?: () => void | Promise<void>;
  readonly onAutomationTrigger?: (automation: AutomationRecord, context: { readonly kind: 'cron' | 'webhook'; readonly eventId?: string; readonly payload?: unknown }) => Promise<{ readonly status: 'succeeded' | 'failed'; readonly sessionId?: string; readonly runId?: string }>;
  readonly webhook?: {
    readonly enabled: boolean;
    readonly secretEnv: string;
    readonly host?: string;
    readonly port?: number;
    readonly maxSkewMs?: number;
    readonly maxBodyBytes?: number;
  };
  readonly im?: {
    readonly allowlist?: ImAllowlist;
    readonly telegramTokenEnv?: string;
    readonly telegramPolling?: {
      readonly enabled: boolean;
      readonly grantId: string;
      readonly intervalMs?: number;
      readonly apiBaseUrl?: string;
      readonly allowInsecureLoopback?: boolean;
    };
    readonly feishuTokenEnv?: string;
    readonly feishuAppIdEnv?: string;
    readonly feishuAppSecretEnv?: string;
    readonly feishuEncryptKeyEnv?: string;
    readonly feishuWebhook?: {
      readonly enabled: boolean;
      readonly grantId: string;
      readonly host?: string;
      readonly port?: number;
      readonly maxBodyBytes?: number;
    };
  };
}

interface ConnectedClient {
  readonly id: string;
  readonly kind: DaemonClientKind;
  readonly role: 'human' | 'controller';
  readonly tokenKind: 'ui' | 'control';
  readonly socket: Socket;
  readonly attachedSessions: Set<string>;
  readonly registeredWorkspaces: string[];
  readonly diskReplayCursors: Map<string, { readonly cursor: number; readonly eventSeq: number }>;
  lastActivityAt: number;
}

interface ManagedWorkspace {
  readonly identity: string;
  readonly root: string;
  readonly container: RuntimeContainer;
  host?: Host;
  activeRuns: number;
  readonly activeRunSessions: Set<string>;
}

interface PendingHostInteraction {
  readonly sessionId: string;
  readonly runId: string;
  readonly requestId: string;
  readonly kind: 'approval' | 'question';
  readonly taskId?: string;
  readonly resolve: (value: Record<string, unknown>) => void;
}

export interface DaemonStatus {
  readonly pid: number;
  readonly instanceId: string;
  readonly endpoint: string;
  readonly protocolVersion: number;
  readonly startedAt: string;
  readonly uptimeMs: number;
  readonly connectedClients: number;
  readonly workspaceCount: number;
  readonly activeRuns: number;
}

export interface DaemonServer {
  readonly descriptor: DaemonDescriptor;
  readonly runtime: RuntimeContainer;
  readonly sqlite: SqliteDatabase;
  readonly durable: DurableEngine;
  readonly replayBuffer: SessionReplayBuffer;
  readonly imService: ImService;
  registerWorkspace(identity: string): void;
  parkPendingInteraction(options: {
    readonly sessionId: string;
    readonly runId?: string;
    readonly requestId: string;
    readonly kind: 'approval' | 'question';
    readonly grantCeiling?: string;
    readonly tool?: string;
    readonly summary?: Record<string, unknown>;
  }): string;
  publishSessionFrame(
    sessionId: string,
    kind: 'event' | 'delta' | 'approval.settled' | 'question.settled',
    payload: Record<string, unknown>,
  ): number;
  settleInteractionOnce(options: {
    readonly sessionId: string;
    readonly requestId: string;
    readonly kind: 'approval' | 'question';
    readonly source: 'human' | 'controller';
    readonly response: Record<string, unknown>;
    readonly requestedPermissionProfile?: string;
  }): {
    readonly settled: boolean;
    readonly duplicate: boolean;
    readonly notFound?: boolean;
    readonly deniedCode?: string;
    readonly mayRemember: boolean;
  };
  status(): DaemonStatus;
  start(): Promise<DaemonDescriptor>;
  stop(): Promise<void>;
}

const SHIPPED_MODES_DIR = fileURLToPath(new URL('../../modes/', import.meta.url));
const RUN_TRACKING_METHODS = new Set(['run.start', 'session.compact']);
const REPLAY_RESPONSE_BYTE_BUDGET = 96 * 1024;

function truncateOversizedStrings(value: unknown, maxBytes: number): unknown {
  if (typeof value === 'string') {
    if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
    const slice = Buffer.from(value, 'utf8').subarray(0, Math.max(0, maxBytes - 32)).toString('utf8');
    return `${slice}...[truncated]`;
  }
  if (Array.isArray(value)) return value.map((item) => truncateOversizedStrings(item, Math.max(1024, Math.floor(maxBytes / Math.max(1, value.length)))));
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = truncateOversizedStrings(v, maxBytes);
    return out;
  }
  return value;
}

function budgetAttachEnvelope(input: {
  readonly pendingInteractions: readonly unknown[];
  readonly provisionalOutput: unknown;
  readonly maxEnvelopeBytes: number;
}): {
  readonly pendingInteractions: unknown[];
  readonly provisionalOutput: unknown;
  readonly provisionalOutputTruncated: boolean;
} {
  let provisionalOutput = input.provisionalOutput;
  let provisionalOutputTruncated = false;
  const maxProvisionalBytes = Math.max(2048, Math.floor(input.maxEnvelopeBytes / 2));
  if (provisionalOutput !== null && provisionalOutput !== undefined) {
    const provBytes = Buffer.byteLength(JSON.stringify(provisionalOutput), 'utf8');
    if (provBytes > maxProvisionalBytes) {
      provisionalOutput = truncateOversizedStrings(provisionalOutput, Math.max(1024, Math.floor(maxProvisionalBytes / 2)));
      provisionalOutputTruncated = true;
    }
  }
  const provisionalBytes = provisionalOutput === null || provisionalOutput === undefined
    ? 4
    : Buffer.byteLength(JSON.stringify(provisionalOutput), 'utf8');
  const pendingBudget = Math.max(2048, input.maxEnvelopeBytes - provisionalBytes - 1024);
  const pendingInteractions: unknown[] = [];
  let usedPending = 0;
  for (const raw of input.pendingInteractions) {
    const bytes = Buffer.byteLength(JSON.stringify(raw), 'utf8') + 1;
    if (usedPending + bytes <= pendingBudget) {
      pendingInteractions.push(raw);
      usedPending += bytes;
      continue;
    }
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
      const rec = raw as Record<string, unknown>;
      const compact: Record<string, unknown> = {
        ...(typeof rec.kind === 'string' ? { kind: rec.kind } : {}),
        ...(typeof rec.requestId === 'string' ? { requestId: rec.requestId } : {}),
        ...(typeof rec.sessionId === 'string' ? { sessionId: rec.sessionId } : {}),
        ...(typeof rec.tool === 'string' ? { tool: rec.tool } : {}),
        incomplete: true,
        detailsAvailable: true,
      };
      pendingInteractions.push(compact);
      usedPending += Buffer.byteLength(JSON.stringify(compact), 'utf8') + 1;
    }
  }
  return { pendingInteractions, provisionalOutput, provisionalOutputTruncated };
}

function fitReplayFramesToByteBudget<T extends { cursor: number; kind: string; payload: Record<string, unknown> }>(
  frames: readonly T[],
  byteBudget = REPLAY_RESPONSE_BYTE_BUDGET,
): { readonly frames: T[]; readonly truncated: boolean } {
  const maxSingleFrameBytes = Math.max(1024, Math.min(byteBudget, MAX_DAEMON_FRAME_BYTES - 4096));
  const kept: T[] = [];
  let used = 0;
  let truncated = false;
  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i]!;
    const serialized = JSON.stringify(frame);
    const bytes = Buffer.byteLength(serialized, 'utf8') + 1;
    if (kept.length > 0 && used + bytes > byteBudget) {
      truncated = true;
      break;
    }
    if (bytes > maxSingleFrameBytes) {
      let strLimit = Math.max(256, Math.floor(maxSingleFrameBytes / 2));
      let compacted: T | undefined;
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const compactPayload = truncateOversizedStrings(frame.payload, strLimit) as Record<string, unknown>;
        const candidate: T = { ...frame, payload: { ...compactPayload, contentTruncated: true, truncated: true } };
        if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') + 1 <= maxSingleFrameBytes) {
          compacted = candidate;
          break;
        }
        strLimit = Math.max(128, Math.floor(strLimit / 2));
      }
      if (compacted === undefined) {
        compacted = {
          ...frame,
          payload: {
            ...(typeof frame.payload.seq === 'number' ? { seq: frame.payload.seq } : {}),
            ...(typeof frame.payload.kind === 'string' ? { kind: frame.payload.kind } : {}),
            contentTruncated: true,
            truncated: true,
          },
        };
      }
      kept.push(compacted);
      truncated = i + 1 < frames.length;
      break;
    }
    kept.push(frame);
    used += bytes;
    if (bytes > byteBudget) {
      truncated = i < frames.length - 1;
      break;
    }
  }
  return { frames: kept, truncated };
}

function sendFrame(socket: Socket, frame: Record<string, unknown>, closeAfterFlush = false): void {
  if (socket.destroyed || !socket.writable) return;
  socket.write(`${JSON.stringify(frame)}\n`, (err) => {
    if (err || closeAfterFlush) socket.destroy();
  });
}

function isExistingDirectory(candidate: string): boolean {
  try {
    return existsSync(candidate) && statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

async function createDefaultWorkspaceHost(
  workspaceRoot: string,
  container: RuntimeContainer,
  shared: { readonly sqlite: SqliteDatabase; readonly durable: DurableEngine },
): Promise<Host> {
  const loadEnv = (root: string) => loadHostEnvironment(root, SHIPPED_MODES_DIR);
  const { layers, ...environment } = await loadEnv(workspaceRoot);
  const permission = await createInteractivePermissionContext({
    shellConfig: environment.config,
    workspaceRoot: environment.config.workspaceRoot ?? environment.config.boundary ?? workspaceRoot,
  });
  return createHost({
    ...environment,
    permission,
    loadEnvironment: loadEnv,
    interactive: true,
    permissionControl: true,
    configLayers: layers,
    configStoreFor: (root, ownLayers) => createConfigStore({ projectRoot: root, layers: ownLayers }),
    runtime: container,
    sqlite: shared.sqlite,
    durable: shared.durable,
  });
}

/**
 * Create a resident Daemon server over Unix Domain Socket or Windows Named Pipe.
 * Hosts a root `RuntimeContainer`, shared SQLite WAL database (`dataRoot()/state.sqlite`
 * by default), `DurableEngine`, and lazily instantiated per-workspace `Host` instances.
 *
 * @experimental
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalNonEmptyString(record: Record<string, unknown>, key: string, code: string): string | undefined {
  if (!Object.hasOwn(record, key) || record[key] === undefined) return undefined;
  const value = record[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new KernelError(code, { detail: `${key} must be a non-empty string` });
  }
  return value.trim();
}

function optionalPositiveInt(record: Record<string, unknown>, key: string, code: string): number | undefined {
  if (!Object.hasOwn(record, key) || record[key] === undefined) return undefined;
  const value = record[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new KernelError(code, { detail: `${key} must be a positive integer` });
  }
  return value;
}

function optionalStringArray(record: Record<string, unknown>, key: string, code: string): string[] | undefined {
  if (!Object.hasOwn(record, key) || record[key] === undefined) return undefined;
  const value = record[key];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new KernelError(code, { detail: `${key} must be an array of strings` });
  }
  return value as string[];
}

export async function loadDaemonUserConfig(userHome?: string): Promise<Pick<DaemonServerOptions, 'webhook' | 'im'>> {
  const user = await loadUserConfigLayer(userHome);
  const result: { webhook?: DaemonServerOptions['webhook']; im?: DaemonServerOptions['im'] } = {};

  if (Object.hasOwn(user, 'webhook') && user.webhook !== undefined) {
    if (!isPlainRecord(user.webhook)) {
      throw new KernelError('daemon_webhook_config_invalid', { detail: 'webhook must be a table' });
    }
    const raw = user.webhook;
    if (typeof raw.enabled !== 'boolean') {
      throw new KernelError('daemon_webhook_config_invalid', { detail: 'webhook.enabled must be a boolean' });
    }
    const secretEnv = optionalNonEmptyString(raw, 'secretEnv', 'daemon_webhook_config_invalid');
    if (raw.enabled && secretEnv === undefined) {
      throw new KernelError('daemon_webhook_config_invalid', {
        detail: 'webhook.secretEnv is required when webhook.enabled is true',
      });
    }
    const host = optionalNonEmptyString(raw, 'host', 'daemon_webhook_config_invalid');
    const port = optionalPositiveInt(raw, 'port', 'daemon_webhook_config_invalid');
    const maxSkewMs = optionalPositiveInt(raw, 'maxSkewMs', 'daemon_webhook_config_invalid');
    const maxBodyBytes = optionalPositiveInt(raw, 'maxBodyBytes', 'daemon_webhook_config_invalid');
    result.webhook = {
      enabled: raw.enabled,
      secretEnv: secretEnv ?? '',
      ...(host === undefined ? {} : { host }),
      ...(port === undefined ? {} : { port }),
      ...(maxSkewMs === undefined ? {} : { maxSkewMs }),
      ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }),
    };
  }

  if (Object.hasOwn(user, 'im') && user.im !== undefined) {
    if (!isPlainRecord(user.im)) {
      throw new KernelError('daemon_im_config_invalid', { detail: 'im must be a table' });
    }
    const raw = user.im;
    const telegramTokenEnv = optionalNonEmptyString(raw, 'telegramTokenEnv', 'daemon_im_config_invalid');
    const feishuTokenEnv = optionalNonEmptyString(raw, 'feishuTokenEnv', 'daemon_im_config_invalid');
    const feishuAppIdEnv = optionalNonEmptyString(raw, 'feishuAppIdEnv', 'daemon_im_config_invalid');
    const feishuAppSecretEnv = optionalNonEmptyString(raw, 'feishuAppSecretEnv', 'daemon_im_config_invalid');
    const feishuEncryptKeyEnv = optionalNonEmptyString(raw, 'feishuEncryptKeyEnv', 'daemon_im_config_invalid');
    let allowlist: ImAllowlist | undefined;
    if (Object.hasOwn(raw, 'allowlist') && raw.allowlist !== undefined) {
      if (!isPlainRecord(raw.allowlist)) {
        throw new KernelError('daemon_im_config_invalid', { detail: 'im.allowlist must be a table' });
      }
      const allowedChatIds = optionalStringArray(raw.allowlist, 'allowedChatIds', 'daemon_im_config_invalid') ?? [];
      const allowedSenderIds = optionalStringArray(raw.allowlist, 'allowedSenderIds', 'daemon_im_config_invalid') ?? [];
      allowlist = { allowedChatIds, allowedSenderIds };
    }
    let telegramPolling: NonNullable<DaemonServerOptions['im']>['telegramPolling'] | undefined;
    if (Object.hasOwn(raw, 'telegramPolling') && raw.telegramPolling !== undefined) {
      if (!isPlainRecord(raw.telegramPolling)) {
        throw new KernelError('daemon_im_config_invalid', { detail: 'im.telegramPolling must be a table' });
      }
      const tp = raw.telegramPolling;
      if (typeof tp.enabled !== 'boolean') {
        throw new KernelError('daemon_im_config_invalid', { detail: 'im.telegramPolling.enabled must be a boolean' });
      }
      const grantId = optionalNonEmptyString(tp, 'grantId', 'daemon_im_config_invalid');
      if (tp.enabled && (grantId === undefined || telegramTokenEnv === undefined)) {
        throw new KernelError('daemon_im_config_invalid', {
          detail: 'im.telegramPolling.grantId and im.telegramTokenEnv are required when telegramPolling.enabled is true',
        });
      }
      const intervalMs = optionalPositiveInt(tp, 'intervalMs', 'daemon_im_config_invalid');
      const apiBaseUrl = optionalNonEmptyString(tp, 'apiBaseUrl', 'daemon_im_config_invalid');
      if (tp.allowInsecureLoopback !== undefined && typeof tp.allowInsecureLoopback !== 'boolean') {
        throw new KernelError('daemon_im_config_invalid', { detail: 'im.telegramPolling.allowInsecureLoopback must be a boolean' });
      }
      telegramPolling = {
        enabled: tp.enabled,
        grantId: grantId ?? '',
        ...(intervalMs === undefined ? {} : { intervalMs }),
        ...(apiBaseUrl === undefined ? {} : { apiBaseUrl }),
        ...(tp.allowInsecureLoopback === undefined ? {} : { allowInsecureLoopback: tp.allowInsecureLoopback }),
      };
    }
    let feishuWebhook: NonNullable<DaemonServerOptions['im']>['feishuWebhook'] | undefined;
    if (Object.hasOwn(raw, 'feishuWebhook') && raw.feishuWebhook !== undefined) {
      if (!isPlainRecord(raw.feishuWebhook)) {
        throw new KernelError('daemon_im_config_invalid', { detail: 'im.feishuWebhook must be a table' });
      }
      const fw = raw.feishuWebhook;
      if (typeof fw.enabled !== 'boolean') {
        throw new KernelError('daemon_im_config_invalid', { detail: 'im.feishuWebhook.enabled must be a boolean' });
      }
      const grantId = optionalNonEmptyString(fw, 'grantId', 'daemon_im_config_invalid');
      if (fw.enabled && (grantId === undefined || feishuEncryptKeyEnv === undefined)) {
        throw new KernelError('daemon_im_config_invalid', {
          detail: 'im.feishuWebhook.grantId and im.feishuEncryptKeyEnv are required when feishuWebhook.enabled is true',
        });
      }
      const host = optionalNonEmptyString(fw, 'host', 'daemon_im_config_invalid');
      const port = optionalPositiveInt(fw, 'port', 'daemon_im_config_invalid');
      const maxBodyBytes = optionalPositiveInt(fw, 'maxBodyBytes', 'daemon_im_config_invalid');
      feishuWebhook = {
        enabled: fw.enabled,
        grantId: grantId ?? '',
        ...(host === undefined ? {} : { host }),
        ...(port === undefined ? {} : { port }),
        ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }),
      };
    }
    result.im = {
      ...(allowlist === undefined ? {} : { allowlist }),
      ...(telegramTokenEnv === undefined ? {} : { telegramTokenEnv }),
      ...(telegramPolling === undefined ? {} : { telegramPolling }),
      ...(feishuTokenEnv === undefined ? {} : { feishuTokenEnv }),
      ...(feishuAppIdEnv === undefined ? {} : { feishuAppIdEnv }),
      ...(feishuAppSecretEnv === undefined ? {} : { feishuAppSecretEnv }),
      ...(feishuEncryptKeyEnv === undefined ? {} : { feishuEncryptKeyEnv }),
      ...(feishuWebhook === undefined ? {} : { feishuWebhook }),
    };
  }

  return result;
}

export function createDaemonServer(options: DaemonServerOptions = {}): DaemonServer {
  const instanceId = options.instanceId ?? `d-${randomUUID().slice(0, 8)}`;
  const endpoint = options.endpoint ?? resolveDaemonEndpoint(instanceId);
  const descriptorPath = options.descriptorPath ?? daemonDescriptorPath();
  const token = options.token ?? generateDaemonToken();
  const controlToken = options.controlToken ?? generateDaemonToken();
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();

  const runtime = createRuntimeContainer('root');
  const ownsSqlite = options.sqlite === undefined;
  const sqlite = options.sqlite ?? openSqliteDatabase({ path: options.sqlitePath ?? defaultStateDatabasePath() });
  applyMigrations(sqlite, CORE_SCHEMA_MIGRATIONS);
  const ownsDurable = options.durable === undefined;
  const durable = options.durable ?? createDurableEngine({ db: sqlite, migrate: false });
  const sessionBridge = createSqliteSessionBridge({ db: sqlite, migrate: false });
  const replayBuffer = options.replayBuffer ?? createSessionReplayBuffer();
  let activeDispatchCount = 0;
  const dispatchToHost = async (input: {
    readonly workspaceIdentity: string;
    readonly grantId: string;
    readonly prompt: string;
  }): Promise<{ readonly status: 'succeeded' | 'failed'; readonly sessionId?: string; readonly runId?: string; readonly errorCode?: string }> => {
    activeDispatchCount += 1;
    refreshIdleTimer();
    let grantHost: Host | undefined;
    let grantControl: ReturnType<typeof createControl> | undefined;
    let injectedSessionId: string | undefined;
    let injectedHost: Host | undefined;
    let injectedConnection: HostClientConnection | undefined;
    try {
      const grantStorePath = delegationPathOf();
      const grant = await requireDelegationGrant(grantStorePath, input.grantId, input.workspaceIdentity);
      if (!(await isTrusted(grant.projectRoot))) {
        return { status: 'failed', errorCode: 'control_project_untrusted' };
      }
      const loadEnv = (root: string) => loadHostEnvironment(root, SHIPPED_MODES_DIR);
      const { layers, ...environment } = await loadEnv(grant.projectRoot);
      const capabilities = await createInteractivePermissionContext({
        shellConfig: environment.config,
        workspaceRoot: environment.config.workspaceRoot ?? environment.config.boundary ?? grant.projectRoot,
      });
      const permission = createPermissionContext(grant.defaultPermissionProfile, grant.defaultNetwork, capabilities.capabilities, {
        profiles: capabilities.profiles,
        limitations: capabilities.limitations,
        partialWorkspaceWriteConfirmationRequired: capabilities.partialWorkspaceWriteConfirmationRequired,
        partialWorkspaceWriteConfirmed: grant.confirmedPartialWorkspaceWrite,
      });
      const agentControl = {
        grantId: grant.id,
        storePath: grantStorePath,
        operator: false as const,
        validate: () => requireDelegationGrant(grantStorePath, grant.id, grant.projectRoot),
      };
      const grantScope = runtime.createChild('workspace');
      try {
        grantHost = options.grantHostFactory !== undefined
          ? await options.grantHostFactory(grant.projectRoot, grantScope, {
              sqlite,
              durable,
              permission,
              agentControl,
            })
          : createHost({
              ...environment,
              permission,
              loadEnvironment: loadEnv,
              interactive: true,
              configLayers: layers,
              configStoreFor: (root, ownLayers) => createConfigStore({ projectRoot: root, layers: ownLayers }),
              runtime: grantScope,
              sqlite,
              durable,
              agentControl,
            });
        await recordDelegationEvent(grantStorePath, { kind: 'grant.used', grantId: grant.id });
        grantControl = createControl(grantHost, grant.projectRoot, {
          operator: false,
          denyInteractionsWithoutOperator: true,
        });
        const created = await grantControl.create(grant.projectRoot);
        const started = await grantControl.start(created.sessionId, input.prompt) as { operationId?: string; runId?: string };
        const operationId = typeof started.operationId === 'string' ? started.operationId : undefined;
        let runId = typeof started.runId === 'string' ? started.runId : undefined;
        if (operationId !== undefined) {
          const MAX_DISPATCH_WAIT_MS = 600_000;
          const CONTROL_AWAIT_CHUNK_MS = 300_000;
          const deadline = Date.now() + MAX_DISPATCH_WAIT_MS;
          let settled = await grantControl.await(operationId, CONTROL_AWAIT_CHUNK_MS);
          while (settled.state === 'running' && Date.now() < deadline) {
            const remaining = Math.min(CONTROL_AWAIT_CHUNK_MS, Math.max(1, deadline - Date.now()));
            settled = await grantControl.await(operationId, remaining);
          }
          if (runId === undefined && typeof settled.result?.runId === 'string') runId = settled.result.runId;
          if (settled.state === 'running') {
            await grantControl.cancel(operationId).catch(() => undefined);
            return {
              status: 'failed',
              sessionId: created.sessionId,
              ...(runId === undefined ? {} : { runId }),
              errorCode: 'automation_run_timeout',
            };
          }
          if (settled.state !== 'done') {
            return {
              status: 'failed',
              sessionId: created.sessionId,
              ...(runId === undefined ? {} : { runId }),
              errorCode: typeof settled.code === 'string' ? settled.code : 'automation_run_failed',
            };
          }
        }
        let replyText: string | undefined;
        try {
          const readRes = await grantHost.handle(
            { method: 'session.read', params: { sessionId: created.sessionId } },
            { notify() {}, request: async () => ({ decision: 'unavailable', code: 'im_reply_readonly' }) },
          ) as { events?: readonly Record<string, unknown>[] };
          if (Array.isArray(readRes?.events)) {
            for (let i = readRes.events.length - 1; i >= 0; i -= 1) {
              const ev = readRes.events[i]!;
              if (ev.kind === 'assistant' && typeof ev.text === 'string' && ev.text.trim() !== '') {
                replyText = ev.text.trim();
                break;
              }
            }
          }
        } catch {
          // Reading final assistant text is best-effort for outbound reply delivery.
        }
        return {
          status: 'succeeded',
          sessionId: created.sessionId,
          ...(runId === undefined ? {} : { runId }),
          ...(replyText === undefined ? {} : { replyText }),
        };
      } finally {
        try {
          if (grantControl !== undefined) await grantControl.release();
          else if (grantHost !== undefined) await grantHost.release();
        } finally {
          grantScope.dispose();
        }
      }
    } catch (error) {
      const code = (error as { code?: string } | undefined)?.code;
      return { status: 'failed', errorCode: typeof code === 'string' ? code : 'automation_dispatch_failed' };
    } finally {
      if (injectedHost !== undefined && injectedSessionId !== undefined && injectedConnection !== undefined) {
        try {
          await injectedHost.handle({ method: 'session.close', params: { sessionId: injectedSessionId } }, injectedConnection);
        } catch (closeError) {
          process.stderr.write(`daemon_dispatch_session_close_failed (${injectedSessionId}): ${closeError instanceof Error ? closeError.message : String(closeError)}\n`);
        }
      }
      activeDispatchCount -= 1;
      refreshIdleTimer();
    }
  };
  const imService = createImService({
    db: sqlite,
    deferredInboundDispatch: options.im !== undefined,
    ...(options.im?.allowlist === undefined ? {} : { allowlist: options.im.allowlist }),
    validateGrant: async (grantId) => {
      const store = await listDelegationGrants(delegationPathOf());
      const found = store.grants.find((g) => g.id === grantId);
      if (found === undefined || found.revokedAt !== null) {
        throw new KernelError('agent_control_grant_invalid', { detail: grantId });
      }
      if (found.expiresAt !== null && Date.parse(found.expiresAt) <= Date.now()) {
        throw new KernelError('agent_control_grant_expired', { detail: grantId });
      }
      await requireDelegationGrant(delegationPathOf(), grantId, found.projectRoot);
    },
    onDispatch: async (message) => {
      const store = await listDelegationGrants(delegationPathOf());
      const grant = store.grants.find((g) => g.id === message.grantId);
      if (grant === undefined) {
        throw new KernelError('agent_control_grant_invalid', { detail: message.grantId });
      }
      const outcome = await dispatchToHost({
        workspaceIdentity: grant.projectRoot,
        grantId: message.grantId,
        prompt: `[source=im chat=${message.chatKey} sender=${message.senderId}]\n${message.text}`,
      });
      if (outcome.status !== 'succeeded') {
        return { sessionId: outcome.sessionId, runId: outcome.runId, errorCode: outcome.errorCode ?? 'im_dispatch_failed' };
      }
      const replyText = (outcome as { replyText?: string }).replyText;
      if (typeof replyText === 'string' && replyText !== '' && imService.status().adapters.includes(message.sourceId)) {
        await imService.sendOutbound(message.sourceId, {
          operationId: `im-reply:${message.messageKey}`,
          chatKey: message.chatKey,
          text: replyText,
        });
      }
      return { sessionId: outcome.sessionId, runId: outcome.runId };
    },
  });
  let telegramAdapter: ReturnType<typeof createTelegramAdapter> | undefined;
  let feishuAdapter: ReturnType<typeof createFeishuAdapter> | undefined;
  if (options.im?.telegramTokenEnv) {
    telegramAdapter = createTelegramAdapter({
      tokenEnv: options.im.telegramTokenEnv,
      ...(options.im.telegramPolling?.apiBaseUrl === undefined ? {} : { apiBaseUrl: options.im.telegramPolling.apiBaseUrl }),
      ...(options.im.telegramPolling?.allowInsecureLoopback === undefined ? {} : { allowInsecureLoopback: options.im.telegramPolling.allowInsecureLoopback }),
    });
    imService.registerAdapter(telegramAdapter);
  }
  if (options.im?.feishuTokenEnv || (options.im?.feishuAppIdEnv && options.im?.feishuAppSecretEnv)) {
    feishuAdapter = createFeishuAdapter({
      ...(options.im.feishuTokenEnv === undefined ? {} : { tokenEnv: options.im.feishuTokenEnv }),
      ...(options.im.feishuAppIdEnv === undefined ? {} : { appIdEnv: options.im.feishuAppIdEnv }),
      ...(options.im.feishuAppSecretEnv === undefined ? {} : { appSecretEnv: options.im.feishuAppSecretEnv }),
      ...(options.im.feishuEncryptKeyEnv === undefined ? {} : { encryptKeyEnv: options.im.feishuEncryptKeyEnv }),
    });
    imService.registerAdapter(feishuAdapter);
  }
  runtime.register(IM_SERVICE, imService);
  let telegramPollTimer: NodeJS.Timeout | undefined;
  let telegramPollInFlight = false;
  let telegramPollPromise: Promise<void> | undefined;
  let lastTelegramPollError: string | undefined;
  let telegramOffset: number | undefined;
  let feishuWebhookServer: HttpServer | undefined;
  const closeImInbound = async (): Promise<void> => {
    if (telegramPollTimer !== undefined) {
      clearInterval(telegramPollTimer);
      telegramPollTimer = undefined;
    }
    if (telegramPollPromise !== undefined) {
      await Promise.race([
        telegramPollPromise.catch(() => undefined),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 3_000);
          t.unref?.();
        }),
      ]);
      telegramPollPromise = undefined;
    }
    if (feishuWebhookServer !== undefined) {
      const activeFeishu = feishuWebhookServer;
      feishuWebhookServer = undefined;
      await new Promise<void>((resolve) => activeFeishu.close(() => resolve()));
    }
  };

  const descriptor: DaemonDescriptor = Object.freeze({
    pid: process.pid,
    endpoint,
    instanceId,
    token,
    controlToken,
    protocolVersion: DAEMON_PROTOCOL_VERSION,
    startedAt,
  });

  const clients = new Map<string, ConnectedClient>();
  const managedWorkspaces = new Map<string, ManagedWorkspace>();
  const inFlightWorkspaces = new Map<string, Promise<ManagedWorkspace>>();
  const pendingHostInteractions = new Map<string, PendingHostInteraction>();
  let server: Server | undefined;
  let stopping: Promise<void> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let memoryWakeRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let reconcileRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlightReconcile: Promise<unknown> | undefined;

  const lastEventSeqOf = (frames: readonly { readonly payload: Record<string, unknown> }[]): number | null => {
    const last = frames[frames.length - 1];
    return last !== undefined && typeof last.payload.seq === 'number' ? last.payload.seq : null;
  };
  const resolveDiskAfterEventSeq = (
    client: ConnectedClient,
    sessionId: string,
    afterCursor: number,
    explicitAfterEventSeq: number | undefined,
  ): number => {
    if (explicitAfterEventSeq !== undefined) return explicitAfterEventSeq;
    if (afterCursor <= 0) return -1;
    const saved = client.diskReplayCursors.get(sessionId);
    if (saved !== undefined && saved.cursor === afterCursor) return saved.eventSeq;
    return -1;
  };

  const totalActiveRuns = (): number => {
    let total = activeDispatchCount;
    for (const ws of managedWorkspaces.values()) total += ws.activeRuns + ws.activeRunSessions.size;
    return total;
  };

  const pendingInteractionCount = (): number =>
    durable.store.listByStatus(['waiting_signal']).length + pendingHostInteractions.size;

  const refreshIdleTimer = (): void => {
    const ms = options.idleExitMs;
    const isBusy = ms === undefined || ms <= 0 || stopping !== undefined
      || clients.size > 0 || totalActiveRuns() > 0 || pendingInteractionCount() > 0;
    if (isBusy) {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      return;
    }
    // Already counting down while idle; do not reset on heartbeat ticks.
    if (idleTimer !== undefined) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (clients.size === 0 && totalActiveRuns() === 0 && pendingInteractionCount() === 0) {
        void stop();
      }
    }, ms);
    idleTimer.unref();
  };

  const ensureWorkspace = async (rootOrId: string): Promise<ManagedWorkspace> => {
    if (stopping !== undefined) throw new KernelError('daemon_stopping');
    const id = workspaceIdentity(rootOrId);
    const inFlight = inFlightWorkspaces.get(id);
    if (inFlight !== undefined) return await inFlight;
    const existing = managedWorkspaces.get(id);
    if (existing !== undefined && existing.host !== undefined) return existing;
    if (existing !== undefined && options.hostFactory === undefined && !isExistingDirectory(rootOrId)) return existing;

    const init = (async (): Promise<ManagedWorkspace> => {
      if (existing !== undefined) {
        existing.host = options.hostFactory !== undefined
          ? await options.hostFactory(rootOrId, existing.container, { sqlite, durable })
          : await createDefaultWorkspaceHost(rootOrId, existing.container, { sqlite, durable });
        return existing;
      }
      const container = runtime.createChild('workspace');
      let host: Host | undefined;
      try {
        if (options.hostFactory !== undefined) {
          host = await options.hostFactory(rootOrId, container, { sqlite, durable });
        } else if (isExistingDirectory(rootOrId)) {
          host = await createDefaultWorkspaceHost(rootOrId, container, { sqlite, durable });
        }
      } catch (error) {
        container.dispose();
        throw error;
      }
      const entry: ManagedWorkspace = {
        identity: id,
        root: rootOrId,
        container,
        host,
        activeRuns: 0,
        activeRunSessions: new Set(),
      };
      managedWorkspaces.set(id, entry);
      return entry;
    })().finally(() => {
      if (inFlightWorkspaces.get(id) === init) inFlightWorkspaces.delete(id);
    });
    inFlightWorkspaces.set(id, init);
    return await init;
  };

  const findHostForSession = (sessionId: string, projectRoot?: string): ManagedWorkspace | undefined => {
    const hasExplicitRoot = projectRoot !== undefined && projectRoot !== '';
    const indexed = sessionBridge.getIndexedSession(sessionId);
    const hasIndexedRoot = indexed !== undefined && indexed.projectRoot !== '';
    if (hasExplicitRoot && hasIndexedRoot && workspaceIdentity(projectRoot) !== workspaceIdentity(indexed.projectRoot)) {
      throw new KernelError('workspace_mismatch', {
        detail: `session ${sessionId} belongs to a different workspace`,
      });
    }
    if (hasExplicitRoot) {
      const byRoot = managedWorkspaces.get(workspaceIdentity(projectRoot));
      if (byRoot?.host !== undefined) return byRoot;
    }
    if (hasIndexedRoot) {
      const byIndexed = managedWorkspaces.get(workspaceIdentity(indexed.projectRoot));
      if (byIndexed?.host !== undefined) return byIndexed;
    }
    if (managedWorkspaces.size === 1) {
      const only = managedWorkspaces.values().next().value;
      if (only?.host !== undefined) return only;
    }
    if (managedWorkspaces.size > 1) {
      throw new KernelError('workspace_ambiguous', {
        detail: `projectRoot is required when multiple workspaces are open for session ${sessionId}`,
      });
    }
    return undefined;
  };

  const broadcastToSession = (sessionId: string, frame: Record<string, unknown>): void => {
    for (const client of clients.values()) {
      if (client.attachedSessions.has(sessionId)) {
        sendFrame(client.socket, frame);
      }
    }
  };

  const publishSessionFrame: DaemonServer['publishSessionFrame'] = (sessionId, kind, payload) => {
    const allocatedCursor = !sqlite.readOnly
      ? sessionBridge.advanceCursor(sessionId, typeof payload.seq === 'number' ? payload.seq : -1)
      : undefined;
    const entry = allocatedCursor !== undefined
      ? replayBuffer.appendWithCursor(sessionId, allocatedCursor, kind, payload)
      : replayBuffer.append(sessionId, kind, payload);
    broadcastToSession(sessionId, {
      notify: kind,
      sessionId,
      cursor: entry.cursor,
      payload,
    });
    return entry.cursor;
  };

  const parkPendingInteraction: DaemonServer['parkPendingInteraction'] = ({
    sessionId,
    runId = 'daemon',
    requestId,
    kind,
    grantCeiling,
    tool,
    summary,
  }) => {
    const submissionId = `daemon:interaction:${sessionId}:${kind}:${requestId}`;
    const submitted = durable.submit({
      requestId: submissionId,
      sessionId,
      kind: 'interaction',
      phase: `awaiting_${kind}`,
      sideEffectClass: 'pure',
      checkpoint: { requestId, kind, runId, ...(tool === undefined ? {} : { tool }) },
    });
    parkInteraction({
      engine: durable,
      taskId: submitted.taskId,
      metadata: {
        kind,
        sessionId,
        runId,
        requestId,
        ...(tool === undefined ? {} : { tool }),
        ...(summary === undefined ? {} : { summary }),
        ...(grantCeiling === undefined ? {} : { grantCeiling }),
        requestedAt: durable.clock.now(),
      },
    });
    return submitted.taskId;
  };

  const settleInteractionOnce: DaemonServer['settleInteractionOnce'] = ({
    sessionId,
    requestId,
    kind,
    source,
    response,
    requestedPermissionProfile,
  }) => {
    const pendingHost = pendingHostInteractions.get(requestId);
    if (pendingHost !== undefined && (pendingHost.sessionId !== sessionId || pendingHost.kind !== kind)) {
      return { settled: false, duplicate: false, deniedCode: 'daemon_interaction_mismatch', mayRemember: false };
    }
    const waitingTasks = durable.store.listByStatus(['waiting_signal']).filter((task) => {
      if (task.ownerSessionId !== sessionId) return false;
      const cp = task.checkpoint as { requestId?: unknown; kind?: unknown } | null;
      return cp?.requestId === requestId && (cp?.kind === undefined || cp.kind === kind);
    });

    if (pendingHost === undefined && waitingTasks.length === 0) {
      // Distinguish a previously settled interaction from a completely unknown requestId.
      const priorTaskId = durable.store.getSubmissionTaskId(`daemon:interaction:${sessionId}:${kind}:${requestId}`);
      if (priorTaskId !== undefined) {
        return { settled: false, duplicate: true, mayRemember: false };
      }
      return { settled: false, duplicate: false, notFound: true, mayRemember: false };
    }

    const targetRunId = pendingHost?.runId
      ?? (typeof (waitingTasks[0]?.checkpoint as { runId?: unknown } | null)?.runId === 'string'
        ? String((waitingTasks[0]!.checkpoint as { runId: string }).runId)
        : 'daemon');

    let mayRemember = source === 'human';
    if (waitingTasks.length > 0) {
      const settled = settleInteraction({
        engine: durable,
        sessionId,
        runId: targetRunId,
        requestId,
        source,
        response,
        requestedPermissionProfile,
      });
      if (settled.deniedCode !== undefined) {
        return { settled: false, duplicate: false, deniedCode: settled.deniedCode, mayRemember: false };
      }
      if (!settled.settled) {
        return { settled: false, duplicate: true, mayRemember: false };
      }
      mayRemember = settled.mayRemember;
      for (const taskId of settled.taskIds) {
        const current = durable.get(taskId);
        if (current !== undefined && current.status !== 'completed' && current.status !== 'failed' && current.status !== 'aborted') {
          durable.complete(taskId, { code: 'settled' });
        }
      }
    }

    if (pendingHost !== undefined) {
      pendingHostInteractions.delete(requestId);
      pendingHost.resolve({ ...response, source });
    }

    publishSessionFrame(sessionId, kind === 'approval' ? 'approval.settled' : 'question.settled', {
      requestId,
      source,
      mayRemember,
      response,
    });
    refreshIdleTimer();
    return { settled: true, duplicate: false, mayRemember };
  };

  const status = (): DaemonStatus => ({
    pid: process.pid,
    instanceId,
    endpoint,
    protocolVersion: DAEMON_PROTOCOL_VERSION,
    startedAt,
    uptimeMs: Math.max(0, Date.now() - startedAtMs),
    connectedClients: clients.size,
    workspaceCount: managedWorkspaces.size,
    activeRuns: totalActiveRuns(),
  });

  const handleRequest = async (client: ConnectedClient, frame: Record<string, unknown>): Promise<void> => {
    const id = frame.id;
    const method = typeof frame.method === 'string' ? frame.method : '';
    const params = (typeof frame.params === 'object' && frame.params !== null && !Array.isArray(frame.params)
      ? frame.params
      : {}) as Record<string, unknown>;

    const replyOk = (result: unknown): void => {
      sendFrame(client.socket, { id, ok: true, result });
    };
    const replyErr = (code: string, detail: string): void => {
      sendFrame(client.socket, { id, ok: false, error: { code, detail } });
    };

    try {
      switch (method) {
        case 'ping':
          replyOk({ pong: true, ts: Date.now() });
          return;
        case 'daemon.status':
          replyOk(status());
          return;
        case 'im.status':
          replyOk(imService.status());
          return;
        case 'automation.reconcile':
          replyOk({ ok: true, scheduled: cronScheduler.reconcile() });
          return;
        case 'daemon.stop':
          if (client.tokenKind !== 'ui') {
            replyErr('daemon_permission_denied', 'stopping the daemon requires the privileged UI credential');
            return;
          }
          replyOk({ stopping: true });
          setImmediate(() => { void stop(); });
          return;
        case 'workspace.register': {
          if (client.tokenKind !== 'ui') {
            replyErr('daemon_permission_denied', 'registering workspaces requires the privileged UI credential');
            return;
          }
          const ws = typeof params.workspace === 'string' ? params.workspace.trim() : '';
          if (ws === '') {
            replyErr('workspace_invalid', 'workspace identifier is required');
            return;
          }
          const workspace = await ensureWorkspace(ws);
          if (!client.registeredWorkspaces.includes(workspace.root)) client.registeredWorkspaces.push(workspace.root);
          replyOk({ workspace: ws, workspaceCount: managedWorkspaces.size });
          return;
        }
        case 'session.attach': {
          const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
          if (sessionId === '') {
            replyErr('session_id_required', 'sessionId is required');
            return;
          }
          const afterCursor = typeof params.afterCursor === 'number' ? params.afterCursor : 0;
          const explicitAfterEventSeq = typeof params.afterEventSeq === 'number' ? params.afterEventSeq : undefined;
          const projectRoot = typeof params.projectRoot === 'string' ? params.projectRoot : undefined;
          const wasAttached = client.attachedSessions.has(sessionId);

          const persistedCursor = sessionBridge.currentCursor(sessionId);
          replayBuffer.seedCursor(sessionId, persistedCursor);
          const memoryReplay = replayBuffer.replay(sessionId, afterCursor);
          const targetWs = findHostForSession(sessionId, projectRoot);
          const needsDiskFallback = explicitAfterEventSeq !== undefined
            || memoryReplay.truncated
            || (memoryReplay.frames.length === 0 && (afterCursor === 0 || afterCursor < persistedCursor));
          const diskAfterEventSeq = needsDiskFallback
            ? resolveDiskAfterEventSeq(client, sessionId, afterCursor, explicitAfterEventSeq)
            : undefined;
          let hostAttach: Record<string, unknown> | undefined;
          if (targetWs?.host !== undefined) {
            hostAttach = await targetWs.host.handle(
              {
                method: 'session.attach',
                params: {
                  sessionId,
                  afterCursor,
                  ...(diskAfterEventSeq === undefined ? {} : { afterEventSeq: diskAfterEventSeq }),
                  ...(projectRoot === undefined ? {} : { projectRoot }),
                },
              },
              { notify() {}, request: async () => ({ decision: 'unavailable', code: 'daemon_attach_readonly' }) },
            ) as Record<string, unknown>;
          }

          const latestMemoryReplay = replayBuffer.replay(sessionId, afterCursor);
          // Disk pages use JSONL sequence numbers. Deliver notifications that arrived
          // during the Host read on the live channel, never as part of a disk page.
          const useHostFallback = needsDiskFallback && hostAttach !== undefined;
          const duringAttach = !wasAttached && useHostFallback
            ? replayBuffer.replay(sessionId, memoryReplay.latestCursor, Number.MAX_SAFE_INTEGER)
            : undefined;
          if (duringAttach?.truncated) throw new KernelError('daemon_attach_replay_gap');
          if (!wasAttached) {
            client.attachedSessions.add(sessionId);
          }

          const rawPendingInteractions = durable.store.listByStatus(['waiting_signal'])
            .filter((task) => task.ownerSessionId === sessionId)
            .map((task) => {
              const checkpoint = task.checkpoint;
              return isPlainRecord(checkpoint) && checkpoint.kind === 'approval'
                ? { ...checkpoint, incomplete: true, detailsAvailable: true }
                : checkpoint;
            });
          const budgetedEnvelope = budgetAttachEnvelope({
            pendingInteractions: rawPendingInteractions,
            provisionalOutput: hostAttach?.provisionalOutput ?? null,
            maxEnvelopeBytes: Math.floor(MAX_DAEMON_FRAME_BYTES / 2),
          });
          const pendingInteractions = budgetedEnvelope.pendingInteractions;
          const provisionalOutput = budgetedEnvelope.provisionalOutput;
          const envelopeBytes = Buffer.byteLength(JSON.stringify({
            id: '00000000-0000-0000-0000-000000000000',
            ok: true,
            result: {
              sessionId,
              latestCursor: persistedCursor,
              frames: [],
              truncated: true,
              hasMore: true,
              recoveredFromDisk: true,
              nextEventSeq: 0,
              nextCursor: persistedCursor,
              activeRunId: hostAttach?.activeRunId ?? null,
              provisionalOutput,
              ...(budgetedEnvelope.provisionalOutputTruncated ? { provisionalOutputTruncated: true } : {}),
              pendingInteractions,
              persistedCursor,
            },
          }), 'utf8');
          const frameByteBudget = Math.max(
            2048,
            Math.min(REPLAY_RESPONSE_BYTE_BUDGET, MAX_DAEMON_FRAME_BYTES - envelopeBytes - 2048),
          );

          const hostFrames = Array.isArray(hostAttach?.frames)
            ? (hostAttach!.frames as { cursor: number; kind: string; payload: Record<string, unknown> }[])
            : [];
          const packed = fitReplayFramesToByteBudget(useHostFallback ? hostFrames : latestMemoryReplay.frames, frameByteBudget);
          let outFrames = packed.frames;
          let hasMore = packed.truncated || (useHostFallback ? hostAttach?.truncated === true : latestMemoryReplay.hasMore);
          const buildAttachResult = () => {
            const nextCursor = outFrames.length > 0 ? outFrames[outFrames.length - 1]!.cursor : afterCursor;
            const nextEventSeq = useHostFallback
              ? (lastEventSeqOf(outFrames) ?? (diskAfterEventSeq ?? null))
              : null;
            return {
              sessionId,
              latestCursor: useHostFallback ? memoryReplay.latestCursor : latestMemoryReplay.latestCursor,
              frames: outFrames,
              truncated: hasMore,
              hasMore,
              nextCursor,
              ...((!useHostFallback && latestMemoryReplay.truncated) ? { evicted: true } : {}),
              recoveredFromDisk: useHostFallback,
              ...(nextEventSeq === null ? {} : { nextEventSeq }),
              activeRunId: hostAttach?.activeRunId ?? null,
              provisionalOutput,
              ...(budgetedEnvelope.provisionalOutputTruncated ? { provisionalOutputTruncated: true } : {}),
              pendingInteractions,
              persistedCursor,
            };
          };
          let resultPayload = buildAttachResult();
          while (outFrames.length > 1 && Buffer.byteLength(JSON.stringify({ id: '00000000-0000-0000-0000-000000000000', ok: true, result: resultPayload }), 'utf8') >= MAX_DAEMON_FRAME_BYTES - 512) {
            outFrames = outFrames.slice(0, outFrames.length - 1);
            hasMore = true;
            resultPayload = buildAttachResult();
          }
          const nextEventSeq = resultPayload.nextEventSeq;
          if (useHostFallback && hasMore && outFrames.length > 0 && typeof nextEventSeq === 'number') {
            client.diskReplayCursors.set(sessionId, { cursor: outFrames[outFrames.length - 1]!.cursor, eventSeq: nextEventSeq });
          } else {
            client.diskReplayCursors.delete(sessionId);
          }
          replyOk(resultPayload);
          for (const frame of duringAttach?.frames ?? []) {
            sendFrame(client.socket, { notify: frame.kind, sessionId, cursor: frame.cursor, payload: frame.payload });
          }
          return;
        }
        case 'session.replay': {
          const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
          if (sessionId === '') {
            replyErr('session_id_required', 'sessionId is required');
            return;
          }
          const afterCursor = typeof params.afterCursor === 'number' ? params.afterCursor : 0;
          const explicitAfterEventSeq = typeof params.afterEventSeq === 'number' ? params.afterEventSeq : undefined;
          const limit = typeof params.limit === 'number' ? params.limit : 100;
          const projectRoot = typeof params.projectRoot === 'string' ? params.projectRoot : undefined;
          if (projectRoot !== undefined && projectRoot !== '') {
            const indexedOwner = sessionBridge.getIndexedSession(sessionId);
            if (indexedOwner !== undefined && indexedOwner.projectRoot !== '' && workspaceIdentity(projectRoot) !== workspaceIdentity(indexedOwner.projectRoot)) {
              replyErr('workspace_mismatch', `session ${sessionId} belongs to a different workspace`);
              return;
            }
          }
          const persistedCursor = sessionBridge.currentCursor(sessionId);
          replayBuffer.seedCursor(sessionId, persistedCursor);
          const memoryReplay = replayBuffer.replay(sessionId, afterCursor, limit);
          const needsDiskFallback = explicitAfterEventSeq !== undefined
            || client.diskReplayCursors.get(sessionId)?.cursor === afterCursor
            || memoryReplay.truncated
            || (memoryReplay.frames.length === 0 && (afterCursor === 0 || afterCursor < persistedCursor));

          if (needsDiskFallback) {
            const diskAfterEventSeq = resolveDiskAfterEventSeq(client, sessionId, afterCursor, explicitAfterEventSeq);
            const targetWs = findHostForSession(sessionId, projectRoot);
            if (targetWs?.host !== undefined) {
              const hostReplay = await targetWs.host.handle(
                {
                  method: 'session.replay',
                  params: {
                    sessionId,
                    afterCursor,
                    afterEventSeq: diskAfterEventSeq,
                    limit,
                    ...(projectRoot === undefined ? {} : { projectRoot }),
                  },
                },
                { notify() {}, request: async () => ({ decision: 'unavailable', code: 'daemon_replay_readonly' }) },
              ) as { latestCursor: number; frames: { cursor: number; kind: string; payload: Record<string, unknown> }[]; truncated: boolean };
              if (hostReplay.frames.length > 0 || explicitAfterEventSeq !== undefined) {
                const packedHost = fitReplayFramesToByteBudget(hostReplay.frames);
                const truncated = packedHost.truncated || hostReplay.truncated;
                const nextCursor = packedHost.frames.length > 0
                  ? packedHost.frames[packedHost.frames.length - 1]!.cursor
                  : afterCursor;
                const nextEventSeq = lastEventSeqOf(packedHost.frames) ?? diskAfterEventSeq;
                if (truncated && packedHost.frames.length > 0 && typeof nextEventSeq === 'number') {
                  client.diskReplayCursors.set(sessionId, { cursor: packedHost.frames[packedHost.frames.length - 1]!.cursor, eventSeq: nextEventSeq });
                } else if (!truncated) {
                  client.diskReplayCursors.delete(sessionId);
                }
                replyOk({
                  latestCursor: memoryReplay.latestCursor,
                  frames: packedHost.frames,
                  truncated,
                  hasMore: truncated,
                  nextCursor,
                  recoveredFromDisk: true,
                  nextEventSeq,
                  persistedCursor,
                });
                return;
              }
            }
          }

          const packedMem = fitReplayFramesToByteBudget(memoryReplay.frames);
          const memHasMore = packedMem.truncated || memoryReplay.hasMore;
          const memNextCursor = packedMem.frames.length > 0
            ? packedMem.frames[packedMem.frames.length - 1]!.cursor
            : afterCursor;
          replyOk({
            latestCursor: memoryReplay.latestCursor,
            frames: packedMem.frames,
            truncated: memHasMore,
            hasMore: memHasMore,
            nextCursor: memNextCursor,
            ...(memoryReplay.truncated ? { evicted: true } : {}),
            recoveredFromDisk: false,
            persistedCursor,
          });
          return;
        }
        case 'session.detach': {
          const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
          client.attachedSessions.delete(sessionId);
          client.diskReplayCursors.delete(sessionId);
          replyOk({ detached: true, sessionId });
          return;
        }
        case 'approval.respond':
        case 'question.respond': {
          const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
          const requestId = typeof params.requestId === 'string' ? params.requestId : '';
          const source: 'human' | 'controller' = client.role;
          const response = (typeof params.response === 'object' && params.response !== null && !Array.isArray(params.response)
            ? params.response
            : {}) as Record<string, unknown>;
          if (sessionId === '' || requestId === '') {
            replyErr('interaction_params_invalid', 'sessionId and requestId are required');
            return;
          }
          if (method === 'approval.respond' && response.decision === 'allow' && params.incomplete === true) {
            replyErr('approval_details_required', 'incomplete approval cannot be allowed without loading full details');
            return;
          }
          const result = settleInteractionOnce({
            sessionId,
            requestId,
            kind: method === 'approval.respond' ? 'approval' : 'question',
            source,
            response,
            requestedPermissionProfile: typeof params.permissionProfile === 'string'
              ? params.permissionProfile
              : undefined,
          });
          replyOk(result);
          return;
        }
        default: {
          if (client.role !== 'human' && ENTRY_TRUSTED_UI.has(method)) {
            replyErr('daemon_trusted_ui_required', `${method} requires a trusted local UI connection`);
            return;
          }
          const explicitRoot = typeof params.projectRoot === 'string' && params.projectRoot.trim() !== ''
            ? params.projectRoot
            : undefined;
          const sidParam = typeof params.sessionId === 'string' && params.sessionId !== ''
            ? params.sessionId
            : undefined;
          const indexedSession = sidParam !== undefined ? sessionBridge.getIndexedSession(sidParam) : undefined;
          const ownerRoot = indexedSession?.projectRoot && indexedSession.projectRoot !== ''
            ? indexedSession.projectRoot
            : undefined;
          if (explicitRoot !== undefined && ownerRoot !== undefined && workspaceIdentity(explicitRoot) !== workspaceIdentity(ownerRoot)) {
            replyErr('workspace_mismatch', `projectRoot conflicts with indexed session owner for ${sidParam}`);
            return;
          }
          let targetWs: ManagedWorkspace | undefined;
          if (explicitRoot !== undefined) {
            targetWs = await ensureWorkspace(explicitRoot);
          } else if (ownerRoot !== undefined) {
            targetWs = await ensureWorkspace(ownerRoot);
          } else if (client.registeredWorkspaces.length === 1) {
            const clientRoot = client.registeredWorkspaces[0]!;
            targetWs = managedWorkspaces.get(workspaceIdentity(clientRoot)) ?? await ensureWorkspace(clientRoot);
          } else if (client.registeredWorkspaces.length > 1) {
            replyErr('workspace_ambiguous', `projectRoot is required when multiple workspaces are registered for ${method}`);
            return;
          } else if (managedWorkspaces.size === 1) {
            targetWs = managedWorkspaces.values().next().value;
          } else if (managedWorkspaces.size > 1) {
            replyErr('workspace_ambiguous', `projectRoot is required when multiple workspaces are open for ${method}`);
            return;
          }
          if (targetWs?.host !== undefined) {
            const methodDef = (HOST_METHODS as Record<string, { parameters?: { properties?: Record<string, unknown> } }>)[method];
            const declaresProjectRoot = methodDef?.parameters?.properties !== undefined
              && Object.prototype.hasOwnProperty.call(methodDef.parameters.properties, 'projectRoot');
            const forwardedParams = !declaresProjectRoot && Object.prototype.hasOwnProperty.call(params, 'projectRoot')
              ? (() => {
                const copy = { ...params };
                delete copy.projectRoot;
                return copy;
              })()
              : params;
            const tracksRun = RUN_TRACKING_METHODS.has(method);
            if (tracksRun) {
              targetWs.activeRuns += 1;
              refreshIdleTimer();
            }
            try {
              const response = await targetWs.host.handle(
                { method, params: forwardedParams },
                {
                  [HOST_CONNECTION_TRUST]: { permissionControl: client.role === 'human' },
                  notify: (payload) => {
                    const sid = typeof payload.sessionId === 'string' ? payload.sessionId : '';
                    if (payload.notify === 'interaction.cancelled' && typeof payload.requestId === 'string') {
                      const cancelled = pendingHostInteractions.get(payload.requestId);
                      if (cancelled !== undefined && (sid === '' || cancelled.sessionId === sid)) {
                        pendingHostInteractions.delete(payload.requestId);
                        cancelled.resolve({ decision: 'cancelled', code: 'interaction_cancelled' });
                        refreshIdleTimer();
                      }
                    }
                    if (payload.notify === 'progress' && sid !== '') {
                      if (payload.progress === null) targetWs.activeRunSessions.delete(sid);
                      else targetWs.activeRunSessions.add(sid);
                      refreshIdleTimer();
                    }
                    if (sid !== '') {
                      const frameKind = payload.notify === 'delta' ? 'delta' : 'event';
                      publishSessionFrame(sid, frameKind, payload);
                    }
                  },
                  request: async (reqMethod, reqParams) => {
                    const payload = (typeof reqParams === 'object' && reqParams !== null && !Array.isArray(reqParams)
                      ? reqParams
                      : {}) as Record<string, unknown>;
                    const sid = typeof payload.sessionId === 'string' ? payload.sessionId : '';
                    const reqId = typeof payload.requestId === 'string' ? payload.requestId : randomUUID();
                    const reqKind: 'approval' | 'question' = reqMethod === 'question.request' ? 'question' : 'approval';
                    if (sid === '') {
                      return { decision: 'unavailable', code: 'daemon_interaction_session_missing' };
                    }
                    const runId = typeof payload.runId === 'string' ? payload.runId : 'daemon';
                    return await new Promise<Record<string, unknown>>((resolve) => {
                      pendingHostInteractions.set(reqId, {
                        sessionId: sid,
                        runId,
                        requestId: reqId,
                        kind: reqKind,
                        resolve,
                      });
                      publishSessionFrame(sid, 'event', {
                        notify: reqMethod,
                        ...payload,
                        requestId: reqId,
                      });
                      refreshIdleTimer();
                    });
                  },
                },
              );
              replyOk(response);
              return;
            } finally {
              if (tracksRun) {
                targetWs.activeRuns = Math.max(0, targetWs.activeRuns - 1);
                refreshIdleTimer();
              }
            }
          }
          replyErr('daemon_method_unknown', `unknown method: ${method}`);
        }
      }
    } catch (error) {
      const code = error instanceof KernelError ? error.code : 'daemon_request_failed';
      const detail = error instanceof Error ? error.message : String(error);
      replyErr(code, detail);
    }
  };

  const handleSocket = (socket: Socket): void => {
    let authenticated: ConnectedClient | undefined;
    let buffer = Buffer.alloc(0);
    let closed = false;
    const handshakeTimer = setTimeout(() => {
      if (!authenticated && !closed) {
        cleanup();
        sendFrame(socket, { ok: false, error: { code: 'daemon_handshake_timeout', detail: 'handshake timeout' } }, true);
      }
    }, DAEMON_HANDSHAKE_TIMEOUT_MS);
    handshakeTimer.unref();

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      clearTimeout(handshakeTimer);
      buffer = Buffer.alloc(0);
      if (authenticated) {
        clients.delete(authenticated.id);
        refreshIdleTimer();
      }
    };

    const handleLine = (line: string): void => {
      if (closed) return;
      const trimmed = line.trim();
      if (trimmed === '') return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        cleanup();
        sendFrame(socket, { ok: false, error: { code: 'daemon_frame_invalid', detail: 'invalid JSON frame' } }, true);
        return;
      }

      if (!authenticated) {
        const ack = validateDaemonHandshake(parsed, {
          protocolVersion: DAEMON_PROTOCOL_VERSION,
          instanceId,
          token,
          controlToken,
        });
        if (!ack.ok) {
          cleanup();
          sendFrame(socket, ack as unknown as Record<string, unknown>, true);
          return;
        }
        sendFrame(socket, ack as unknown as Record<string, unknown>);
        clearTimeout(handshakeTimer);
        const kind = (parsed as { client: DaemonClientKind }).client;
        authenticated = {
          id: randomUUID(),
          kind,
          role: ack.role ?? 'controller',
          tokenKind: ack.tokenKind ?? 'control',
          socket,
          attachedSessions: new Set(),
          registeredWorkspaces: [],
          diskReplayCursors: new Map(),
          lastActivityAt: Date.now(),
        };
        clients.set(authenticated.id, authenticated);
        refreshIdleTimer();
        return;
      }

      authenticated.lastActivityAt = Date.now();
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        void handleRequest(authenticated, parsed as Record<string, unknown>);
      }
    };

    socket.on('data', (chunk: Buffer) => {
      if (closed) return;
      buffer = Buffer.concat([buffer, chunk]);
      while (!closed) {
        const newline = buffer.indexOf(0x0a);
        if (newline < 0) {
          if (buffer.length > MAX_DAEMON_FRAME_BYTES) {
            cleanup();
            sendFrame(socket, { ok: false, error: { code: 'daemon_frame_too_large', detail: `frame exceeds ${MAX_DAEMON_FRAME_BYTES} bytes` } }, true);
          }
          return;
        }
        if (newline > MAX_DAEMON_FRAME_BYTES) {
          cleanup();
          sendFrame(socket, { ok: false, error: { code: 'daemon_frame_too_large', detail: `frame exceeds ${MAX_DAEMON_FRAME_BYTES} bytes` } }, true);
          return;
        }
        const line = buffer.subarray(0, newline).toString('utf8');
        buffer = buffer.subarray(newline + 1);
        handleLine(line);
      }
    });

    socket.on('close', cleanup);
    socket.on('error', cleanup);
  };

  const startHeartbeatLoop = (): void => {
    const intervalMs = options.heartbeatIntervalMs;
    const idleLimitMs = options.clientIdleTimeoutMs;
    if (intervalMs === undefined && idleLimitMs === undefined) return;
    const tickMs = intervalMs ?? Math.max(50, Math.floor((idleLimitMs ?? 30_000) / 2));
    heartbeatTimer = setInterval(() => {
      const now = Date.now();
      for (const client of [...clients.values()]) {
        if (client.socket.destroyed || !client.socket.writable) {
          clients.delete(client.id);
          continue;
        }
        if (idleLimitMs !== undefined && now - client.lastActivityAt > idleLimitMs) {
          clients.delete(client.id);
          sendFrame(client.socket, { notify: 'daemon.zombie_timeout', sessionId: '', cursor: 0, payload: {} }, true);
          continue;
        }
        sendFrame(client.socket, { notify: 'daemon.heartbeat', sessionId: '', cursor: 0, payload: { ts: now } });
      }
      refreshIdleTimer();
    }, tickMs);
    heartbeatTimer.unref();
  };

  const wakeMemoryWorkspaces = (tasks: readonly DurableTaskRecord[]): void => {
    if (stopping !== undefined) return;
    const dueMemory = tasks.filter((task) => task.kind === MEMORY_EXTRACT_TASK_KIND);
    if (dueMemory.length === 0) return;
    const roots = new Set<string>();
    for (const task of dueMemory) {
      const indexed = sessionBridge.getIndexedSession(task.ownerSessionId);
      if (indexed !== undefined && indexed.projectRoot !== '') {
        roots.add(indexed.projectRoot);
        continue;
      }
      const row = sqlite.prepare('SELECT project_root FROM sessions WHERE id = ?;').get(task.ownerSessionId) as { project_root?: string } | undefined;
      if (typeof row?.project_root === 'string' && row.project_root !== '') roots.add(row.project_root);
    }
    for (const root of roots) {
      if (stopping !== undefined) return;
      const wsId = workspaceIdentity(root);
      const existing = managedWorkspaces.get(wsId);
      if (existing?.host !== undefined) continue;
      void ensureWorkspace(root).catch((error) => {
        process.stderr.write(`daemon memory workspace wake failed (${wsId}): ${error instanceof Error ? error.message : String(error)}\n`);
        if (stopping === undefined && memoryWakeRetryTimer === undefined) {
          memoryWakeRetryTimer = setTimeout(() => {
            memoryWakeRetryTimer = undefined;
            if (stopping !== undefined) return;
            const pending = durable.store.listByStatus(['pending'])
              .filter((task) => task.kind === MEMORY_EXTRACT_TASK_KIND && (task.wakeAt === null || task.wakeAt <= durable.clock.now()));
            if (pending.length > 0) wakeMemoryWorkspaces(pending);
          }, 5_000);
          memoryWakeRetryTimer.unref();
        }
      });
    }
  };
  const unregisterDaemonMemoryWake = durable.registerWakeHandler(wakeMemoryWorkspaces);
  const validateAutomationGrant = async (automation: AutomationRecord): Promise<void> => {
    await requireDelegationGrant(delegationPathOf(), automation.grantId, automation.workspaceIdentity);
  };
  const cronScheduler = createCronScheduler({
    db: sqlite,
    durable,
    validateGrant: validateAutomationGrant,
    onTrigger: async ({ automation }) => {
      if (options.onAutomationTrigger !== undefined) {
        return await options.onAutomationTrigger(automation, { kind: 'cron' });
      }
      return await dispatchToHost({
        workspaceIdentity: automation.workspaceIdentity,
        grantId: automation.grantId,
        prompt: automation.promptTemplate,
      });
    },
  });
  let webhookServer: WebhookServer | undefined;
  let cronReconcileTimer: NodeJS.Timeout | undefined;

  const start = async (): Promise<DaemonDescriptor> => {
    if (server !== undefined) return descriptor;
    await claimDaemonDescriptor(descriptor, descriptorPath);
    prepareSocketEndpoint(endpoint);
    server = createServer(handleSocket);
    try {
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(endpoint, () => {
          server!.off('error', reject);
          resolve();
        });
      });
      secureSocketEndpoint(endpoint);
    } catch (error) {
      server = undefined;
      cleanupSocketEndpoint(endpoint);
      const cleanupErrors: unknown[] = [];
      try {
        await releaseDaemonDescriptor(instanceId, descriptorPath);
      } catch (releaseError) {
        cleanupErrors.push(releaseError);
      }
      if (cleanupErrors.length > 0) {
        throw new AggregateError([error, ...cleanupErrors], `daemon listen failed and descriptor cleanup failed: ${endpoint}`);
      }
      throw new KernelError('daemon_listen_failed', { cause: error, detail: endpoint });
    }
    const resolveReconcileDir = (sid: string): string | undefined => {
      const indexed = sessionBridge.getIndexedSession(sid);
      if (indexed !== undefined && indexed.projectRoot !== '') {
        return sessionDirectory({ workspaceRoot: indexed.projectRoot, boundary: indexed.projectRoot });
      }
      return undefined;
    };
    const runReconcilePass = async (resumeReport: Parameters<typeof reconcileUnknownOutcomesToSessionLogs>[0]['resumeReport']) => {
      if (inFlightReconcile !== undefined) {
        await inFlightReconcile.catch(() => undefined);
      }
      const task = reconcileUnknownOutcomesToSessionLogs({
        engine: durable,
        resumeReport,
        resolveSessionDirectory: resolveReconcileDir,
        onTaskError: ({ taskId, sessionId, error }) => {
          process.stderr.write(`daemon reconcile deferred (${taskId}/${sessionId}): ${error instanceof Error ? error.message : String(error)}\n`);
        },
      });
      inFlightReconcile = task;
      try {
        return await task;
      } finally {
        if (inFlightReconcile === task) inFlightReconcile = undefined;
      }
    };
    const scheduleReconcileRetry = (): void => {
      if (stopping !== undefined || reconcileRetryTimer !== undefined) return;
      reconcileRetryTimer = setTimeout(() => {
        reconcileRetryTimer = undefined;
        if (stopping !== undefined) return;
        void runReconcilePass({
          requeuedTaskIds: [],
          unknownOutcomeTaskIds: [],
          failedMaxAttemptTaskIds: [],
          timedOutSignalTaskIds: [],
          wokenTaskIds: [],
        }).then((outcomes) => {
          if (outcomes.some((item) => item.deferred === true)) scheduleReconcileRetry();
        }).catch(() => {
          scheduleReconcileRetry();
        });
      }, 5_000);
      reconcileRetryTimer.unref();
    };
    try {
      imService.open();
      cronScheduler.start();
      cronReconcileTimer = setInterval(() => {
        try { cronScheduler.reconcile(); } catch { /* logged inside reconcile */ }
      }, 10_000);
      cronReconcileTimer.unref();
      const resumeReport = durable.resume();
      const reconciled = await runReconcilePass(resumeReport);
      if (reconciled.some((item) => item.deferred === true)) {
        scheduleReconcileRetry();
      }
      const dueMemoryTasks = durable.store.listByStatus(['pending'])
        .filter((task) => task.kind === MEMORY_EXTRACT_TASK_KIND && (task.wakeAt === null || task.wakeAt <= durable.clock.now()));
      if (dueMemoryTasks.length > 0) {
        wakeMemoryWorkspaces(dueMemoryTasks);
      }
      if (options.webhook?.enabled === true) {
        webhookServer = await createWebhookServer({
          db: sqlite,
          secretEnv: options.webhook.secretEnv,
          host: options.webhook.host,
          port: options.webhook.port,
          maxSkewMs: options.webhook.maxSkewMs,
          maxBodyBytes: options.webhook.maxBodyBytes,
          now: () => durable.clock.now(),
          validateGrant: validateAutomationGrant,
          onTrigger: async ({ automation, eventId, payload }) => {
            if (options.onAutomationTrigger !== undefined) {
              return await options.onAutomationTrigger(automation, { kind: 'webhook', eventId, payload });
            }
            const prompt = payload === null ? automation.promptTemplate : `${automation.promptTemplate}\n${JSON.stringify(payload)}`;
            return await dispatchToHost({
              workspaceIdentity: automation.workspaceIdentity,
              grantId: automation.grantId,
              prompt,
            });
          },
        });
      }
      if (options.im?.telegramPolling?.enabled === true && telegramAdapter !== undefined) {
        const tg = telegramAdapter;
        const tgGrantId = options.im.telegramPolling.grantId;
        const pollIntervalMs = Math.max(50, options.im.telegramPolling.intervalMs ?? 2_000);
        const runTelegramPoll = async (): Promise<void> => {
          if (stopping !== undefined || telegramPollInFlight) return;
          telegramPollInFlight = true;
          const work = (async () => {
            try {
              const updates = await tg.pollUpdates(telegramOffset);
              for (const update of updates) {
                const rec = update as { update_id?: unknown };
                const updateId = typeof rec?.update_id === 'number' && Number.isSafeInteger(rec.update_id)
                  ? rec.update_id
                  : undefined;
                const callback = parseTelegramApprovalCallback(update);
                if (callback !== undefined) {
                  const allowChat = options.im?.allowlist?.allowedChatIds.includes(callback.chatKey) === true;
                  const allowSender = options.im?.allowlist?.allowedSenderIds.includes(callback.senderId) === true;
                  if (!allowChat || !allowSender) {
                    await tg.answerCallbackQuery(callback.callbackQueryId, 'forbidden').catch(() => {});
                  } else {
                    imService.assertApprovalBoundary({ source: 'im' });
                    const found = [...pendingHostInteractions.values()].find((item) => item.requestId === callback.requestId);
                    if (found === undefined) {
                      await tg.answerCallbackQuery(callback.callbackQueryId, 'not_found').catch(() => {});
                    } else {
                      const settled = settleInteractionOnce({
                        sessionId: found.sessionId,
                        requestId: found.requestId,
                        kind: found.kind,
                        source: 'controller',
                        response: { decision: callback.decision },
                      });
                      await tg.answerCallbackQuery(callback.callbackQueryId, settled.settled ? callback.decision : 'already_settled').catch(() => {});
                    }
                  }
                  if (updateId !== undefined) telegramOffset = Math.max(telegramOffset ?? 0, updateId + 1);
                  continue;
                }
                const inbound = parseTelegramInboundMessage(update);
                if (inbound !== undefined) {
                  await imService.ingestInbound({
                    messageKey: inbound.messageKey,
                    chatKey: inbound.chatKey,
                    seq: inbound.updateId,
                    sourceId: tg.id,
                    senderId: inbound.senderId,
                    addressed: inbound.addressed,
                    grantId: tgGrantId,
                    text: inbound.text,
                  });
                }
                if (updateId !== undefined) telegramOffset = Math.max(telegramOffset ?? 0, updateId + 1);
              }
              lastTelegramPollError = undefined;
            } catch (error) {
              // Do NOT advance telegramOffset past a failed update; retain diagnostic state and retry on the next tick.
              lastTelegramPollError = error instanceof Error ? error.message : String(error);
              void lastTelegramPollError;
            } finally {
              telegramPollInFlight = false;
            }
          })();
          telegramPollPromise = work;
          await work;
          if (telegramPollPromise === work) telegramPollPromise = undefined;
        };
        telegramPollTimer = setInterval(() => { void runTelegramPoll(); }, pollIntervalMs);
        telegramPollTimer.unref();
        void runTelegramPoll();
      }
      if (options.im?.feishuWebhook?.enabled === true) {
        const encryptKeyEnv = options.im.feishuEncryptKeyEnv;
        if (!encryptKeyEnv || !process.env[encryptKeyEnv]?.trim()) {
          throw new KernelError('daemon_im_config_invalid', { detail: 'Feishu webhook requires an Encrypt Key' });
        }
        const fsAdapter = feishuAdapter ?? createFeishuAdapter({ encryptKeyEnv });
        const fsGrantId = options.im.feishuWebhook.grantId;
        const host = options.im.feishuWebhook.host ?? '127.0.0.1';
        const port = options.im.feishuWebhook.port ?? 0;
        const maxBodyBytes = options.im.feishuWebhook.maxBodyBytes ?? 256 * 1024;
        feishuWebhookServer = createHttpServer((req, res) => {
          if (req.method !== 'POST') {
            res.writeHead(405, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'method_not_allowed' }));
            return;
          }
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          let aborted = false;
          req.on('data', (chunk: Buffer) => {
            totalBytes += chunk.length;
            if (totalBytes > maxBodyBytes) {
              aborted = true;
              res.writeHead(413, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: 'payload_too_large' }));
              req.destroy();
              return;
            }
            chunks.push(chunk);
          });
          req.on('end', () => {
            if (aborted) return;
            const rawBody = Buffer.concat(chunks).toString('utf8');
            const timestamp = typeof req.headers['x-lark-request-timestamp'] === 'string' ? req.headers['x-lark-request-timestamp'] : '';
            const nonce = typeof req.headers['x-lark-request-nonce'] === 'string' ? req.headers['x-lark-request-nonce'] : '';
            const signature = typeof req.headers['x-lark-signature'] === 'string' ? req.headers['x-lark-signature'] : '';
            const verified = fsAdapter.verifyEventSignature(timestamp, nonce, rawBody, signature);
            const unauthorized = () => {
              res.writeHead(401, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: 'invalid_signature' }));
            };
            let parsedBody: unknown;
            try { parsedBody = fsAdapter.decodeEvent(rawBody); }
            catch {
              if (!verified) return unauthorized();
              res.writeHead(400, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: 'invalid_json' }));
              return;
            }
            if (!verified && !(isPlainRecord(parsedBody) && parsedBody.type === 'url_verification' && typeof parsedBody.challenge === 'string')) {
              return unauthorized();
            }
            const parsed = parseFeishuInboundEvent(parsedBody);
            if (parsed === undefined) {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ ok: true, ignored: true }));
              return;
            }
            if (parsed.kind === 'challenge') {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ challenge: parsed.challenge }));
              return;
            }
            void imService.ingestInbound({
              messageKey: parsed.messageKey,
              chatKey: parsed.chatKey,
              seq: Date.now(),
              sourceId: fsAdapter.id,
              senderId: parsed.senderId,
              addressed: parsed.addressed,
              grantId: fsGrantId,
              text: parsed.text,
            }).then((result) => {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify(result));
            }, (err: unknown) => {
              res.writeHead(500, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'im_ingest_failed' }));
            });
          });
        });
        await new Promise<void>((resolve, reject) => {
          feishuWebhookServer!.once('error', reject);
          feishuWebhookServer!.listen(port, host, () => resolve());
        });
      }
      startHeartbeatLoop();
      refreshIdleTimer();
    } catch (error) {
      if (idleTimer !== undefined) { clearTimeout(idleTimer); idleTimer = undefined; }
      if (heartbeatTimer !== undefined) { clearInterval(heartbeatTimer); heartbeatTimer = undefined; }
      if (memoryWakeRetryTimer !== undefined) { clearTimeout(memoryWakeRetryTimer); memoryWakeRetryTimer = undefined; }
      if (reconcileRetryTimer !== undefined) { clearTimeout(reconcileRetryTimer); reconcileRetryTimer = undefined; }
      if (cronReconcileTimer !== undefined) { clearInterval(cronReconcileTimer); cronReconcileTimer = undefined; }
      await cronScheduler.close();
      await closeImInbound();
      if (webhookServer !== undefined) {
        const activeWebhook = webhookServer;
        webhookServer = undefined;
        await activeWebhook.close();
      }
      await imService.close();
      const activeServer = server;
      server = undefined;
      if (activeServer !== undefined) {
        await new Promise<void>((resolve) => activeServer.close(() => resolve()));
      }
      cleanupSocketEndpoint(endpoint);
      const cleanupErrors: unknown[] = [];
      try {
        await releaseDaemonDescriptor(instanceId, descriptorPath);
      } catch (releaseError) {
        cleanupErrors.push(releaseError);
      }
      if (cleanupErrors.length > 0) {
        throw new AggregateError([error, ...cleanupErrors], `daemon recovery failed and cleanup failed: ${endpoint}`);
      }
      throw error;
    }
    return descriptor;
  };

  const stop = (): Promise<void> => {
    if (stopping !== undefined) return stopping;
    stopping = (async () => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
      if (memoryWakeRetryTimer !== undefined) {
        clearTimeout(memoryWakeRetryTimer);
        memoryWakeRetryTimer = undefined;
      }
      if (reconcileRetryTimer !== undefined) {
        clearTimeout(reconcileRetryTimer);
        reconcileRetryTimer = undefined;
      }
      if (cronReconcileTimer !== undefined) {
        clearInterval(cronReconcileTimer);
        cronReconcileTimer = undefined;
      }
      unregisterDaemonMemoryWake();
      await cronScheduler.close();
      await closeImInbound();
      if (webhookServer !== undefined) {
        const activeWebhook = webhookServer;
        webhookServer = undefined;
        await activeWebhook.close();
      }
      await imService.close();
      if (inFlightWorkspaces.size > 0) {
        await Promise.allSettled([...inFlightWorkspaces.values()]);
      }
      if (inFlightReconcile !== undefined) {
        await inFlightReconcile.catch(() => undefined);
      }
      for (const pending of pendingHostInteractions.values()) {
        pending.resolve({ decision: 'cancelled', code: 'daemon_stopping' });
      }
      pendingHostInteractions.clear();
      const errors: unknown[] = [];
      for (const client of clients.values()) {
        client.socket.end();
        client.socket.destroy();
      }
      clients.clear();
      if (server !== undefined) {
        const srv = server;
        server = undefined;
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
      for (const ws of managedWorkspaces.values()) {
        if (ws.host !== undefined) {
          try { await ws.host.release(); } catch (error) { errors.push(error); }
        }
        try { ws.container.dispose(); } catch (error) { errors.push(error); }
      }
      managedWorkspaces.clear();
      if (options.onCheckpoint !== undefined) {
        try {
          await options.onCheckpoint();
        } catch (error) {
          errors.push(error);
        }
      }
      try {
        if (!sqlite.readOnly && sqlite.path !== ':memory:') sqlite.checkpoint('TRUNCATE');
      } catch (error) {
        errors.push(error);
      }
      if (ownsDurable) durable.close();
      if (ownsSqlite) sqlite.close();
      try { runtime.dispose(); } catch (error) { errors.push(error); }
      cleanupSocketEndpoint(endpoint);
      try {
        await releaseDaemonDescriptor(instanceId, descriptorPath);
      } catch (error) {
        errors.push(error);
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, 'daemon stop cleanup failed');
    })();
    return stopping;
  };

  return {
    descriptor,
    runtime,
    sqlite,
    durable,
    replayBuffer,
    imService,
    registerWorkspace(identity) {
      if (!managedWorkspaces.has(workspaceIdentity(identity))) {
        managedWorkspaces.set(workspaceIdentity(identity), {
          identity: workspaceIdentity(identity),
          root: identity,
          container: runtime.createChild('workspace'),
          activeRuns: 0,
          activeRunSessions: new Set(),
        });
      }
    },
    parkPendingInteraction,
    publishSessionFrame,
    settleInteractionOnce,
    status,
    start,
    stop,
  };
}
