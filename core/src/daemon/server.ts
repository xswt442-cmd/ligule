import { randomUUID } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { KernelError } from '../errors.js';
import { createDurableEngine, type DurableEngine } from '../durable/engine.js';
import { parkInteraction, settleInteraction } from '../durable/interaction-signal.js';
import { createRuntimeContainer, type RuntimeContainer } from '../runtime/container.js';
import { openSqliteDatabase, type SqliteDatabase } from '../storage/sqlite.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../storage/migrations.js';
import { createSqliteSessionBridge } from '../session/sqlite-bridge.js';
import { workspaceIdentity } from '../workspace-identity.js';
import type { Host } from '../host/types.js';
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
  readonly idleExitMs?: number;
  readonly onCheckpoint?: () => void | Promise<void>;
}

interface ConnectedClient {
  readonly id: string;
  readonly kind: DaemonClientKind;
  readonly role: 'human' | 'controller';
  readonly socket: Socket;
  readonly attachedSessions: Set<string>;
}

interface ManagedWorkspace {
  readonly identity: string;
  readonly root: string;
  readonly container: RuntimeContainer;
  readonly host?: Host;
  activeRuns: number;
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
  registerWorkspace(identity: string): void;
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
  }): { readonly settled: boolean; readonly duplicate: boolean; readonly deniedCode?: string; readonly mayRemember: boolean };
  status(): DaemonStatus;
  start(): Promise<DaemonDescriptor>;
  stop(): Promise<void>;
}

function sendFrame(socket: Socket, frame: Record<string, unknown>): void {
  if (socket.destroyed || !socket.writable) return;
  socket.write(`${JSON.stringify(frame)}\n`, (err) => {
    if (err) socket.destroy();
  });
}

/**
 * Create a resident Daemon server over Unix Domain Socket or Windows Named Pipe.
 * Hosts a root `RuntimeContainer`, shared SQLite WAL database, `DurableEngine`,
 * and lazily instantiated per-workspace `Host` instances.
 *
 * @experimental
 */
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
  const sqlite = options.sqlite ?? openSqliteDatabase({ path: options.sqlitePath ?? ':memory:' });
  applyMigrations(sqlite, CORE_SCHEMA_MIGRATIONS);
  const ownsDurable = options.durable === undefined;
  const durable = options.durable ?? createDurableEngine({ db: sqlite, migrate: false });
  const sessionBridge = createSqliteSessionBridge({ db: sqlite, migrate: false });
  const replayBuffer = options.replayBuffer ?? createSessionReplayBuffer();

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
  let server: Server | undefined;
  let stopping: Promise<void> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const totalActiveRuns = (): number => {
    let total = 0;
    for (const ws of managedWorkspaces.values()) total += ws.activeRuns;
    return total;
  };

  const pendingInteractionCount = (): number =>
    durable.store.listByStatus(['waiting_signal']).length;

  const refreshIdleTimer = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    const ms = options.idleExitMs;
    if (ms === undefined || ms <= 0 || stopping !== undefined) return;
    if (clients.size > 0 || totalActiveRuns() > 0 || pendingInteractionCount() > 0) return;
    idleTimer = setTimeout(() => {
      if (clients.size === 0 && totalActiveRuns() === 0 && pendingInteractionCount() === 0) {
        void stop();
      }
    }, ms);
    idleTimer.unref();
  };

  const ensureWorkspace = async (rootOrId: string): Promise<ManagedWorkspace> => {
    const id = workspaceIdentity(rootOrId);
    const existing = managedWorkspaces.get(id);
    if (existing !== undefined) return existing;
    const container = runtime.createChild('workspace');
    const host = options.hostFactory !== undefined
      ? await options.hostFactory(rootOrId, container, { sqlite, durable })
      : undefined;
    const entry: ManagedWorkspace = {
      identity: id,
      root: rootOrId,
      container,
      host,
      activeRuns: 0,
    };
    managedWorkspaces.set(id, entry);
    return entry;
  };

  const broadcastToSession = (sessionId: string, frame: Record<string, unknown>): void => {
    for (const client of clients.values()) {
      if (client.attachedSessions.has(sessionId)) {
        sendFrame(client.socket, frame);
      }
    }
  };

  const publishSessionFrame: DaemonServer['publishSessionFrame'] = (sessionId, kind, payload) => {
    const entry = replayBuffer.append(sessionId, kind, payload);
    if (!sqlite.readOnly) {
      sessionBridge.advanceCursor(sessionId, typeof payload.seq === 'number' ? payload.seq : -1);
    }
    broadcastToSession(sessionId, {
      notify: kind,
      sessionId,
      cursor: entry.cursor,
      payload,
    });
    return entry.cursor;
  };

  const settleInteractionOnce: DaemonServer['settleInteractionOnce'] = ({
    sessionId,
    requestId,
    kind,
    source,
    response,
    requestedPermissionProfile,
  }) => {
    const runId = 'daemon';
    const submissionId = `daemon:interaction:${sessionId}:${kind}:${requestId}`;
    const existingTaskId = durable.store.getSubmissionTaskId(submissionId);
    if (existingTaskId !== undefined) {
      const existingTask = durable.get(existingTaskId);
      if (existingTask !== undefined && existingTask.status !== 'waiting_signal') {
        return { settled: false, duplicate: true, mayRemember: false };
      }
    } else {
      const submitted = durable.submit({
        requestId: submissionId,
        sessionId,
        kind: 'interaction',
        phase: `awaiting_${kind}`,
        sideEffectClass: 'pure',
        checkpoint: { requestId, kind },
      });
      parkInteraction({
        engine: durable,
        taskId: submitted.taskId,
        metadata: {
          kind,
          sessionId,
          runId,
          requestId,
          requestedAt: durable.clock.now(),
        },
      });
    }
    const settled = settleInteraction({
      engine: durable,
      sessionId,
      runId,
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
    for (const taskId of settled.taskIds) {
      durable.complete(taskId, { code: 'settled' });
    }
    publishSessionFrame(sessionId, kind === 'approval' ? 'approval.settled' : 'question.settled', {
      requestId,
      source,
      mayRemember: settled.mayRemember,
      response,
    });
    refreshIdleTimer();
    return { settled: true, duplicate: false, mayRemember: settled.mayRemember };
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
        case 'daemon.stop':
          replyOk({ stopping: true });
          setImmediate(() => { void stop(); });
          return;
        case 'workspace.register': {
          const ws = typeof params.workspace === 'string' ? params.workspace.trim() : '';
          if (ws === '') {
            replyErr('workspace_invalid', 'workspace identifier is required');
            return;
          }
          await ensureWorkspace(ws);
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
          client.attachedSessions.add(sessionId);
          const replay = replayBuffer.replay(sessionId, afterCursor);
          const pendingApprovals = durable.store.listByStatus(['waiting_signal'])
            .filter((task) => task.ownerSessionId === sessionId)
            .map((task) => task.checkpoint);
          replyOk({
            sessionId,
            latestCursor: replay.latestCursor,
            frames: replay.frames,
            truncated: replay.truncated,
            pendingInteractions: pendingApprovals,
            persistedCursor: sessionBridge.currentCursor(sessionId),
          });
          return;
        }
        case 'session.replay': {
          const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
          if (sessionId === '') {
            replyErr('session_id_required', 'sessionId is required');
            return;
          }
          const afterCursor = typeof params.afterCursor === 'number' ? params.afterCursor : 0;
          const limit = typeof params.limit === 'number' ? params.limit : 100;
          replyOk({
            ...replayBuffer.replay(sessionId, afterCursor, limit),
            persistedCursor: sessionBridge.currentCursor(sessionId),
          });
          return;
        }
        case 'session.detach': {
          const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
          client.attachedSessions.delete(sessionId);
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
          const projectRoot = typeof params.projectRoot === 'string' ? params.projectRoot : undefined;
          const targetWs = projectRoot !== undefined
            ? await ensureWorkspace(projectRoot)
            : managedWorkspaces.values().next().value;
          if (targetWs?.host !== undefined) {
            const response = await targetWs.host.handle(
              { method, params },
              {
                notify: (payload) => {
                  const sid = typeof payload.sessionId === 'string' ? payload.sessionId : '';
                  if (sid !== '') publishSessionFrame(sid, 'event', payload);
                },
                request: async () => ({ decision: 'unavailable', code: 'daemon_client_request_unsupported' }),
              },
            );
            replyOk(response);
            return;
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
        sendFrame(socket, { ok: false, error: { code: 'daemon_handshake_timeout', detail: 'handshake timeout' } });
        cleanup();
        socket.destroy();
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
        sendFrame(socket, { ok: false, error: { code: 'daemon_frame_invalid', detail: 'invalid JSON frame' } });
        if (!authenticated) {
          cleanup();
          socket.destroy();
        }
        return;
      }

      if (!authenticated) {
        const ack = validateDaemonHandshake(parsed, {
          protocolVersion: DAEMON_PROTOCOL_VERSION,
          instanceId,
          token,
          controlToken,
        });
        sendFrame(socket, ack as unknown as Record<string, unknown>);
        if (!ack.ok) {
          cleanup();
          socket.end();
          socket.destroy();
          return;
        }
        clearTimeout(handshakeTimer);
        const kind = (parsed as { client: DaemonClientKind }).client;
        authenticated = {
          id: randomUUID(),
          kind,
          role: ack.role ?? 'controller',
          socket,
          attachedSessions: new Set(),
        };
        clients.set(authenticated.id, authenticated);
        refreshIdleTimer();
        return;
      }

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
            sendFrame(socket, { ok: false, error: { code: 'daemon_frame_too_large', detail: `frame exceeds ${MAX_DAEMON_FRAME_BYTES} bytes` } });
            cleanup();
            socket.destroy();
          }
          return;
        }
        if (newline > MAX_DAEMON_FRAME_BYTES) {
          sendFrame(socket, { ok: false, error: { code: 'daemon_frame_too_large', detail: `frame exceeds ${MAX_DAEMON_FRAME_BYTES} bytes` } });
          cleanup();
          socket.destroy();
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

  const start = async (): Promise<DaemonDescriptor> => {
    if (server !== undefined) return descriptor;
    durable.resume();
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
    refreshIdleTimer();
    return descriptor;
  };

  const stop = (): Promise<void> => {
    if (stopping !== undefined) return stopping;
    stopping = (async () => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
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
        try { await options.onCheckpoint(); } catch (error) { errors.push(error); }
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
    registerWorkspace(identity) {
      if (!managedWorkspaces.has(workspaceIdentity(identity))) {
        managedWorkspaces.set(workspaceIdentity(identity), {
          identity: workspaceIdentity(identity),
          root: identity,
          container: runtime.createChild('workspace'),
          activeRuns: 0,
        });
      }
    },
    publishSessionFrame,
    settleInteractionOnce,
    status,
    start,
    stop,
  };
}
