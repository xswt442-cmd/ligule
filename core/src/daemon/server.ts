/**
 * Multi-client, multi-workspace resident Daemon server with token authentication,
 * heartbeat ping/pong, session attach/replay/detach, and graceful shutdown.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import { randomUUID } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { KernelError } from '../errors.js';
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
  readonly replayBuffer?: SessionReplayBuffer;
  readonly onCheckpoint?: () => void | Promise<void>;
}

interface ConnectedClient {
  readonly id: string;
  readonly kind: DaemonClientKind;
  readonly socket: Socket;
  readonly attachedSessions: Set<string>;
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
  readonly replayBuffer: SessionReplayBuffer;
  registerWorkspace(identity: string): void;
  setActiveRuns(count: number): void;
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
  }): { readonly settled: boolean; readonly duplicate: boolean; readonly mayRemember: boolean };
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
 *
 * @experimental
 */
export function createDaemonServer(options: DaemonServerOptions = {}): DaemonServer {
  const instanceId = options.instanceId ?? `d-${randomUUID().slice(0, 8)}`;
  const endpoint = options.endpoint ?? resolveDaemonEndpoint(instanceId);
  const descriptorPath = options.descriptorPath ?? daemonDescriptorPath();
  const token = options.token ?? generateDaemonToken();
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const replayBuffer = options.replayBuffer ?? createSessionReplayBuffer();

  const descriptor: DaemonDescriptor = Object.freeze({
    pid: process.pid,
    endpoint,
    instanceId,
    token,
    protocolVersion: DAEMON_PROTOCOL_VERSION,
    startedAt,
  });

  const clients = new Map<string, ConnectedClient>();
  const workspaces = new Set<string>();
  const settledInteractions = new Set<string>();
  let activeRuns = 0;
  let server: Server | undefined;
  let stopping: Promise<void> | undefined;

  const broadcastToSession = (sessionId: string, frame: Record<string, unknown>): void => {
    for (const client of clients.values()) {
      if (client.attachedSessions.has(sessionId)) {
        sendFrame(client.socket, frame);
      }
    }
  };

  const publishSessionFrame: DaemonServer['publishSessionFrame'] = (sessionId, kind, payload) => {
    const entry = replayBuffer.append(sessionId, kind, payload);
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
  }) => {
    const key = `${sessionId}:${kind}:${requestId}`;
    if (settledInteractions.has(key)) {
      return { settled: false, duplicate: true, mayRemember: false };
    }
    settledInteractions.add(key);
    const mayRemember = source === 'human';
    publishSessionFrame(sessionId, kind === 'approval' ? 'approval.settled' : 'question.settled', {
      requestId,
      source,
      mayRemember,
      response,
    });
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
    workspaceCount: workspaces.size,
    activeRuns,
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
          workspaces.add(ws);
          replyOk({ workspace: ws, workspaceCount: workspaces.size });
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
          replyOk({
            sessionId,
            latestCursor: replay.latestCursor,
            frames: replay.frames,
            truncated: replay.truncated,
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
          replyOk(replayBuffer.replay(sessionId, afterCursor, limit));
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
          // Derive identity strictly from the authenticated handshake client kind.
          // Request payload fields (`params.source`) cannot escalate to `human`.
          const source: 'human' | 'controller' = client.kind === 'tui' || client.kind === 'desktop'
            ? 'human'
            : 'controller';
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
          });
          replyOk(result);
          return;
        }
        default:
          replyErr('daemon_method_unknown', `unknown method: ${method}`);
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
        // Disconnect only drops client subscriptions; background runs continue unaffected.
        clients.delete(authenticated.id);
      }
    };

    const handleLine = (line: string): void => {
      const trimmed = line.trim();
      if (trimmed === '') return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        sendFrame(socket, { ok: false, error: { code: 'daemon_frame_invalid', detail: 'invalid JSON frame' } });
        if (!authenticated) socket.destroy();
        return;
      }

      if (!authenticated) {
        const ack = validateDaemonHandshake(parsed, {
          protocolVersion: DAEMON_PROTOCOL_VERSION,
          instanceId,
          token,
        });
        sendFrame(socket, ack as unknown as Record<string, unknown>);
        if (!ack.ok) {
          socket.end();
          return;
        }
        clearTimeout(handshakeTimer);
        const kind = (parsed as { client: DaemonClientKind }).client;
        authenticated = {
          id: randomUUID(),
          kind,
          socket,
          attachedSessions: new Set(),
        };
        clients.set(authenticated.id, authenticated);
        return;
      }

      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        void handleRequest(authenticated, parsed as Record<string, unknown>);
      }
    };

    socket.on('data', (chunk: Buffer) => {
      if (closed) return;
      buffer = Buffer.concat([buffer, chunk]);
      while (true) {
        const newline = buffer.indexOf(0x0a);
        if (newline < 0) {
          if (buffer.length > MAX_DAEMON_FRAME_BYTES) {
            sendFrame(socket, { ok: false, error: { code: 'daemon_frame_too_large', detail: `frame exceeds ${MAX_DAEMON_FRAME_BYTES} bytes` } });
            socket.destroy();
          }
          return;
        }
        if (newline > MAX_DAEMON_FRAME_BYTES) {
          sendFrame(socket, { ok: false, error: { code: 'daemon_frame_too_large', detail: `frame exceeds ${MAX_DAEMON_FRAME_BYTES} bytes` } });
          socket.destroy();
          return;
        }
        const line = buffer.subarray(0, newline).toString('utf8');
        buffer = buffer.subarray(newline + 1);
        handleLine(line);
        if (closed) return;
      }
    });

    socket.on('close', cleanup);
    socket.on('error', cleanup);
  };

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
    return descriptor;
  };

  const stop = (): Promise<void> => {
    if (stopping !== undefined) return stopping;
    stopping = (async () => {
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
      if (options.onCheckpoint !== undefined) {
        try {
          await options.onCheckpoint();
        } catch (error) {
          errors.push(error);
        }
      }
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
    replayBuffer,
    registerWorkspace(identity) { workspaces.add(identity); },
    setActiveRuns(count) { activeRuns = count; },
    publishSessionFrame,
    settleInteractionOnce,
    status,
    start,
    stop,
  };
}
