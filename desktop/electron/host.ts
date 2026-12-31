import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createConnection as createNetConnection, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { TextDecoder } from 'node:util';
import { MAX_FRAME_BYTES, parseFrameObject, type RendererFrame } from './security.ts';

const MAX_WRITE_QUEUE_BYTES = 32 * 1024 * 1024;
const SHUTDOWN_GRACE_MS = 3_000;

export type HostFault = 'spawn-failed' | 'stdout-invalid-utf8' | 'stdout-frame-too-large' | 'stdout-invalid-json' | 'stdout-truncated-frame' | 'stderr-read-failed' | 'process-error' | 'process-exit' | 'write-failed' | 'write-queue-full';

export interface HostControllerOptions {
  node: string;
  hostEntry: string;
  entry?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  onFrame(frame: string): void;
  onFault(fault: HostFault): void;
}

export class HostController {
  private readonly options: HostControllerOptions;
  private generation = 0;
  private child: ChildProcessWithoutNullStreams | undefined;
  private daemonSocket: Socket | undefined;
  private pendingWrites = 0;
  private readonly nativeRequests = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private readonly pendingDaemonInteractions = new Map<string, { sessionId: string; kind: 'approval' | 'question' }>();
  private stopped = true;
  private cleanup: Promise<void> | undefined;
  private lifecycleOperation: 'start' | 'stop' | 'restart' | undefined;

  constructor(options: HostControllerOptions) {
    this.options = options;
  }

  // 供主进程诊断和窗口验收定位当前 Host；不要向 Renderer 暴露进程信息。
  get pid(): number | undefined {
    return this.child?.pid;
  }

  start(): Promise<void> {
    return this.withLifecycle('start', () => this.startInternal());
  }

  private async startInternal(): Promise<void> {
    if (this.child !== undefined || this.daemonSocket !== undefined) throw new Error('Host is already running');
    await this.cleanup;
    this.cleanup = undefined;
    this.stopped = false;
    const generation = ++this.generation;
    if (this.options.env.LIGULE_DAEMON === '1') {
      await this.startDaemonConnection(generation);
      return;
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      const arguments_ = this.options.entry === undefined
        ? [this.options.hostEntry, 'host']
        : [this.options.entry, this.options.hostEntry];
      const stdio: ('pipe' | 'ipc')[] = this.options.entry === undefined
        ? ['pipe', 'pipe', 'pipe']
        : ['pipe', 'pipe', 'pipe', 'ipc'];
      child = spawn(this.options.node, arguments_, {
        cwd: this.options.cwd,
        env: this.options.env,
        stdio,
        windowsHide: true,
        detached: process.platform !== 'win32',
      }) as unknown as ChildProcessWithoutNullStreams;
    } catch {
      this.stopped = true;
      this.options.onFault('spawn-failed');
      throw new Error('Host could not be started');
    }
    this.child = child;
    this.pendingWrites = 0;
    this.readFrames(child, generation);
    child.stderr.on('data', () => {
      // 只读取并丢弃 stderr，避免把原始诊断内容传到界面。
    });
    child.stderr.on('error', () => this.fault(generation, 'stderr-read-failed'));
    child.stdin.on('error', () => this.fault(generation, 'write-failed'));
    child.on('error', () => this.fault(generation, 'process-error'));
    child.on('disconnect', () => this.fault(generation, 'process-exit'));
    child.on('exit', () => this.fault(generation, 'process-exit'));
  }

  send(frame: string): Promise<void> {
    if (frame.includes('\n') || frame.includes('\r') || parseFrameObject(frame) === undefined) {
      return Promise.reject(new Error('Host frame must be one valid JSON object on one line'));
    }
    return this.writeFrame(frame);
  }

  sendRendererFrame(frame: RendererFrame): Promise<void> {
    return this.writeFrame(frame);
  }

  private writeFrame(frame: string): Promise<void> {
    if (this.lifecycleOperation !== undefined) return Promise.reject(new Error('Host lifecycle operation is in progress'));
    const daemonSocket = this.daemonSocket;
    if (daemonSocket !== undefined) {
      const parsedFrame = parseFrameObject(frame);
      if (parsedFrame !== undefined && typeof parsedFrame.id === 'string' && parsedFrame.method === undefined && 'result' in parsedFrame) {
        const interaction = this.pendingDaemonInteractions.get(parsedFrame.id);
        if (interaction !== undefined) {
          this.pendingDaemonInteractions.delete(parsedFrame.id);
          const responseObj = typeof parsedFrame.result === 'object' && parsedFrame.result !== null && !Array.isArray(parsedFrame.result)
            ? parsedFrame.result
            : { value: parsedFrame.result };
          const translated = JSON.stringify({
            id: `desktop-main:interaction:${randomUUID()}`,
            method: interaction.kind === 'question' ? 'question.respond' : 'approval.respond',
            params: { sessionId: interaction.sessionId, requestId: parsedFrame.id, response: responseObj },
          });
          return this.writeFrame(translated);
        }
      }
      if (this.stopped || daemonSocket.destroyed || daemonSocket.writableEnded) {
        return Promise.reject(new Error('Host transport is closed'));
      }
      const payload = `${frame}\n`;
      const size = Buffer.byteLength(payload, 'utf8');
      const generation = this.generation;
      if (this.pendingWrites + size > MAX_WRITE_QUEUE_BYTES) {
        if (generation === this.generation && daemonSocket === this.daemonSocket) this.options.onFault('write-queue-full');
        return Promise.reject(new Error('Host write queue is full'));
      }
      this.pendingWrites += size;
      return new Promise((resolve, reject) => {
        daemonSocket.write(payload, 'utf8', (error) => {
          if (generation === this.generation && daemonSocket === this.daemonSocket) {
            this.pendingWrites = Math.max(0, this.pendingWrites - size);
          }
          if (error !== null && error !== undefined) {
            this.fault(generation, 'write-failed');
            reject(new Error('Host frame could not be written'));
            return;
          }
          resolve();
        });
      });
    }
    const child = this.child;
    if (this.stopped || child === undefined || child.stdin.destroyed || child.stdin.writableEnded) {
      return Promise.reject(new Error('Host transport is closed'));
    }
    const payload = `${frame}\n`;
    const size = Buffer.byteLength(payload, 'utf8');
    const generation = this.generation;
    if (this.pendingWrites + size > MAX_WRITE_QUEUE_BYTES) {
      if (generation === this.generation && child === this.child) this.options.onFault('write-queue-full');
      return Promise.reject(new Error('Host write queue is full'));
    }
    this.pendingWrites += size;
    return new Promise((resolve, reject) => {
      child.stdin.write(payload, 'utf8', (error) => {
        if (generation === this.generation && child === this.child) {
          this.pendingWrites = Math.max(0, this.pendingWrites - size);
        }
        if (error !== null && error !== undefined) {
          this.fault(generation, 'write-failed');
          reject(new Error('Host frame could not be written'));
          return;
        }
        resolve();
      });
    });
  }

  request(method: string, params: Record<string, unknown>, timeoutMs = 15_000): Promise<unknown> {
    if (this.nativeRequests.size >= 16) return Promise.reject(new Error('native_request_busy'));
    const id = 'desktop-main:' + randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.nativeRequests.delete(id);
        reject(new Error('native_request_timeout'));
      }, timeoutMs);
      this.nativeRequests.set(id, { resolve, reject, timer });
      void this.send(JSON.stringify({ id, method, params })).catch(cause => {
        const pending = this.nativeRequests.get(id);
        if (pending === undefined) return;
        this.nativeRequests.delete(id);
        clearTimeout(timer);
        reject(cause instanceof Error ? cause : new Error('native_request_failed'));
      });
    });
  }

  private dropNativeRequests(reason: string): void {
    for (const [id, pending] of this.nativeRequests) {
      this.nativeRequests.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
  }

  restart(): Promise<void> {
    return this.withLifecycle('restart', async () => {
      await this.stopInternal();
      await this.startInternal();
    });
  }

  stop(): Promise<void> {
    return this.withLifecycle('stop', () => this.stopInternal());
  }

  private async stopInternal(): Promise<void> {
    const child = this.child;
    const daemonSocket = this.daemonSocket;
    this.stopped = true;
    this.dropNativeRequests('host_stopped');
    this.pendingDaemonInteractions.clear();
    this.generation += 1;
    if (daemonSocket !== undefined) {
      this.daemonSocket = undefined;
      daemonSocket.end();
      daemonSocket.destroy();
    }
    if (child === undefined) {
      await this.cleanup;
      return;
    }
    await this.stopCurrent(child);
  }

  private async startDaemonConnection(generation: number): Promise<void> {
    const dataHome = this.options.env.LIGULE_HOME && this.options.env.LIGULE_HOME.trim() !== ''
      ? this.options.env.LIGULE_HOME
      : join(homedir(), '.ligule');
    const descriptorPath = join(dataHome, 'daemon', 'runtime.json');
    let descriptor: { endpoint: string; instanceId: string; token: string; protocolVersion: number };
    try {
      const parsed = JSON.parse(await readFile(descriptorPath, 'utf8')) as Record<string, unknown>;
      if (typeof parsed.endpoint !== 'string' || typeof parsed.instanceId !== 'string'
        || typeof parsed.token !== 'string' || typeof parsed.protocolVersion !== 'number') {
        throw new Error('daemon_descriptor_invalid');
      }
      descriptor = {
        endpoint: parsed.endpoint,
        instanceId: parsed.instanceId,
        token: parsed.token,
        protocolVersion: parsed.protocolVersion,
      };
    } catch {
      this.stopped = true;
      this.options.onFault('spawn-failed');
      throw new Error('Local Ligule daemon descriptor is unavailable');
    }

    const socket = await new Promise<Socket>((resolve, reject) => {
      const s = createNetConnection(descriptor.endpoint);
      s.once('connect', () => {
        s.off('error', reject);
        resolve(s);
      });
      s.once('error', reject);
    }).catch(() => {
      this.stopped = true;
      this.options.onFault('spawn-failed');
      throw new Error('Could not connect to local Ligule daemon');
    });

    const { handshakeLine, trailing } = await new Promise<{ handshakeLine: string; trailing: Buffer }>((resolve, reject) => {
      let buf = Buffer.alloc(0);
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        socket.off('data', onData);
        socket.off('error', onError);
        socket.off('end', onEnd);
        socket.off('close', onClose);
      };
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const timer = setTimeout(() => fail(new Error('Daemon handshake timed out')), 5_000);
      const onData = (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (buf.length > MAX_FRAME_BYTES) {
          fail(new Error('Daemon handshake frame too large'));
          return;
        }
        const idx = buf.indexOf(0x0a);
        if (idx >= 0) {
          settled = true;
          cleanup();
          const lineBuf = idx > 0 && buf[idx - 1] === 0x0d ? buf.subarray(0, idx - 1) : buf.subarray(0, idx);
          resolve({ handshakeLine: lineBuf.toString('utf8'), trailing: buf.subarray(idx + 1) });
        }
      };
      const onError = (err: Error) => fail(err);
      const onEnd = () => fail(new Error('Daemon closed connection before handshake'));
      const onClose = () => fail(new Error('Daemon socket closed before handshake'));
      socket.on('data', onData);
      socket.once('error', onError);
      socket.once('end', onEnd);
      socket.once('close', onClose);
      socket.write(`${JSON.stringify({
        kind: 'handshake',
        protocolVersion: descriptor.protocolVersion,
        instanceId: descriptor.instanceId,
        token: descriptor.token,
        client: 'desktop',
      })}\n`, (err) => {
        if (err) fail(err);
      });
    }).catch(() => {
      socket.destroy();
      this.stopped = true;
      this.options.onFault('spawn-failed');
      throw new Error('Daemon handshake failed');
    });

    const ack = parseFrameObject(handshakeLine);
    if (ack === undefined || ack.ok !== true) {
      socket.destroy();
      this.stopped = true;
      this.options.onFault('spawn-failed');
      throw new Error('Daemon handshake rejected');
    }

    this.pendingWrites = 0;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let pending = '';
    let pendingBytes = 0;
    const handleChunk = (chunk: Buffer) => {
      if (generation !== this.generation) return;
      let decoded: string;
      try {
        decoded = decoder.decode(chunk, { stream: true });
      } catch {
        this.fault(generation, 'stdout-invalid-utf8');
        return;
      }
      let start = 0;
      while (start <= decoded.length) {
        const end = decoded.indexOf('\n', start);
        const segment = decoded.slice(start, end < 0 ? decoded.length : end);
        pendingBytes += Buffer.byteLength(segment, 'utf8');
        if (pendingBytes > MAX_FRAME_BYTES) {
          this.fault(generation, 'stdout-frame-too-large');
          return;
        }
        pending += segment;
        if (end < 0) return;
        const rawFrame = pending.endsWith('\r') ? pending.slice(0, -1) : pending;
        const message = parseFrameObject(rawFrame);
        if (message === undefined) {
          this.fault(generation, 'stdout-invalid-json');
          return;
        }
        pending = '';
        pendingBytes = 0;
        if (typeof message.id === 'string' && message.id.startsWith('desktop-main:')) {
          const waiting = this.nativeRequests.get(message.id);
          if (waiting !== undefined) {
            this.nativeRequests.delete(message.id);
            clearTimeout(waiting.timer);
            if (message.ok === false || message.error !== undefined) {
              const error = message.error as { code?: unknown } | null;
              waiting.reject(new Error(typeof error?.code === 'string' ? error.code : 'native_host_error'));
            } else waiting.resolve(message.result);
          }
          start = end + 1;
          continue;
        }
        if (message.ok === true && 'id' in message) {
          // Register pending interactions recovered via session.attach/replay so responses after reconnect map back.
          if (typeof message.result === 'object' && message.result !== null && !Array.isArray(message.result)) {
            const res = message.result as {
              sessionId?: unknown;
              frames?: unknown;
              pendingInteractions?: unknown;
            };
            const sid = typeof res.sessionId === 'string' ? res.sessionId : '';
            const settledIds = new Set<string>();
            if (Array.isArray(res.frames)) {
              for (const raw of res.frames) {
                if (typeof raw !== 'object' || raw === null) continue;
                const frame = raw as { kind?: unknown; payload?: Record<string, unknown> };
                const payload = frame.payload ?? {};
                const inner = typeof payload.notify === 'string' ? payload.notify : String(frame.kind ?? '');
                if ((inner === 'approval.settled' || inner === 'question.settled' || inner === 'interaction.cancelled') && typeof payload.requestId === 'string') {
                  settledIds.add(payload.requestId);
                  this.pendingDaemonInteractions.delete(payload.requestId);
                }
              }
              for (const raw of res.frames) {
                if (typeof raw !== 'object' || raw === null) continue;
                const frame = raw as { kind?: unknown; payload?: Record<string, unknown> };
                const payload = frame.payload ?? {};
                const inner = typeof payload.notify === 'string' ? payload.notify : String(frame.kind ?? '');
                if (inner !== 'approval.request' && inner !== 'question.request') continue;
                const reqId = typeof payload.requestId === 'string' ? payload.requestId : '';
                if (reqId === '' || settledIds.has(reqId)) continue;
                const owner = typeof payload.sessionId === 'string' && payload.sessionId !== '' ? payload.sessionId : sid;
                this.pendingDaemonInteractions.set(reqId, { sessionId: owner, kind: inner === 'question.request' ? 'question' : 'approval' });
              }
            }
            if (Array.isArray(res.pendingInteractions)) {
              for (const raw of res.pendingInteractions) {
                if (typeof raw !== 'object' || raw === null) continue;
                const item = raw as Record<string, unknown>;
                const reqId = typeof item.requestId === 'string' ? item.requestId : '';
                if (reqId === '' || settledIds.has(reqId)) continue;
                const owner = typeof item.sessionId === 'string' && item.sessionId !== '' ? item.sessionId : sid;
                this.pendingDaemonInteractions.set(reqId, { sessionId: owner, kind: item.kind === 'question' ? 'question' : 'approval' });
              }
            }
          }
          this.options.onFrame(JSON.stringify({ id: message.id, result: message.result }));
        } else if (message.ok === false && 'id' in message) {
          this.options.onFrame(JSON.stringify({ id: message.id, error: message.error }));
        } else if (typeof message.notify === 'string' && typeof message.payload === 'object' && message.payload !== null && !Array.isArray(message.payload)) {
          const payload = message.payload as Record<string, unknown>;
          const innerNotify = typeof payload.notify === 'string' ? payload.notify : message.notify;
          const sid = typeof message.sessionId === 'string' ? message.sessionId : '';
          if (innerNotify === 'approval.settled' || innerNotify === 'question.settled' || innerNotify === 'interaction.cancelled') {
            if (typeof payload.requestId === 'string') this.pendingDaemonInteractions.delete(payload.requestId);
          }
          if (innerNotify === 'approval.request' || innerNotify === 'question.request') {
            const reqId = typeof payload.requestId === 'string' ? payload.requestId : `daemon-req-${String(message.cursor ?? randomUUID())}`;
            this.pendingDaemonInteractions.set(reqId, { sessionId: sid, kind: innerNotify === 'question.request' ? 'question' : 'approval' });
            this.options.onFrame(JSON.stringify({ id: reqId, method: innerNotify, params: payload }));
          } else {
            this.options.onFrame(JSON.stringify({
              ...payload,
              notify: innerNotify,
              ...(sid === '' ? {} : { sessionId: sid }),
              ...(message.cursor === undefined ? {} : { cursor: message.cursor }),
            }));
          }
        } else {
          this.options.onFrame(rawFrame);
        }
        start = end + 1;
      }
    };
    socket.on('data', handleChunk);
    socket.on('error', () => this.fault(generation, 'process-error'));
    socket.on('close', () => this.fault(generation, 'process-exit'));
    if (trailing.length > 0) handleChunk(trailing);

    // Register default workspace before marking daemon connection ready so requests without projectRoot work.
    const regId = `desktop-main:register:${randomUUID()}`;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.nativeRequests.delete(regId);
        reject(new Error('Daemon default workspace registration timed out'));
      }, 5_000);
      this.nativeRequests.set(regId, { resolve: () => resolve(), reject, timer });
      socket.write(`${JSON.stringify({ id: regId, method: 'workspace.register', params: { workspace: this.options.cwd } })}\n`, (err) => {
        if (err) {
          this.nativeRequests.delete(regId);
          clearTimeout(timer);
          reject(err);
        }
      });
    }).catch((error) => {
      socket.destroy();
      this.stopped = true;
      this.options.onFault('spawn-failed');
      throw error;
    });

    this.daemonSocket = socket;
  }

  private withLifecycle(operation: 'start' | 'stop' | 'restart', action: () => Promise<void>): Promise<void> {
    if (this.lifecycleOperation !== undefined) {
      return Promise.reject(new Error('Host lifecycle operation is in progress'));
    }
    this.lifecycleOperation = operation;
    return action().finally(() => {
      if (this.lifecycleOperation === operation) this.lifecycleOperation = undefined;
    });
  }

  private async stopCurrent(child: ChildProcessWithoutNullStreams): Promise<void> {
    if (this.child === child) this.child = undefined;
    if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
    await waitForExit(child, SHUTDOWN_GRACE_MS);
    if (child.exitCode === null && child.signalCode === null) {
      this.killOwnedProcess(child);
      await waitForExit(child, SHUTDOWN_GRACE_MS);
    }
    if (child.exitCode === null && child.signalCode === null) throw new Error('Host process did not exit');
  }

  private readFrames(child: ChildProcessWithoutNullStreams, generation: number): void {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let pending = '';
    let pendingBytes = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      if (generation !== this.generation) return;
      let decoded: string;
      try {
        decoded = decoder.decode(chunk, { stream: true });
      } catch {
        this.fault(generation, 'stdout-invalid-utf8');
        return;
      }
      let start = 0;
      while (start <= decoded.length) {
        const end = decoded.indexOf('\n', start);
        const segment = decoded.slice(start, end < 0 ? decoded.length : end);
        pendingBytes += Buffer.byteLength(segment, 'utf8');
        if (pendingBytes > MAX_FRAME_BYTES) {
          this.fault(generation, 'stdout-frame-too-large');
          return;
        }
        pending += segment;
        if (end < 0) return;
        const frame = pending.endsWith('\r') ? pending.slice(0, -1) : pending;
        const message = parseFrameObject(frame);
        if (message === undefined) {
          this.fault(generation, 'stdout-invalid-json');
          return;
        }
        pending = '';
        pendingBytes = 0;
        try {
          if (typeof message.id === 'string' && message.id.startsWith('desktop-main:')) {
            const waiting = this.nativeRequests.get(message.id);
            if (waiting !== undefined) {
              this.nativeRequests.delete(message.id);
              clearTimeout(waiting.timer);
              if (message.error !== undefined) {
                const error = message.error as { code?: unknown } | null;
                waiting.reject(new Error(typeof error?.code === 'string' ? error.code : 'native_host_error'));
              } else waiting.resolve(message.result);
            }
          } else {
            this.options.onFrame(frame);
          }
        } catch {
          this.fault(generation, 'process-error');
          return;
        }
        start = end + 1;
      }
    });
    child.stdout.on('end', () => {
      try {
        pending += decoder.decode();
      } catch {
        this.fault(generation, 'stdout-invalid-utf8');
        return;
      }
      if (pending.length > 0) this.fault(generation, 'stdout-truncated-frame');
      else this.fault(generation, 'process-exit');
    });
    child.stdout.on('error', () => this.fault(generation, 'process-error'));
  }

  private fault(generation: number, fault: HostFault): void {
    if (generation !== this.generation || this.stopped) return;
    this.stopped = true;
    this.dropNativeRequests('host_closed');
    this.options.onFault(fault);
    const child = this.child;
    this.child = undefined;
    const daemonSocket = this.daemonSocket;
    this.daemonSocket = undefined;
    daemonSocket?.destroy();
    child?.stdin.destroy();
    if (child !== undefined) {
      this.killOwnedProcess(child);
      this.cleanup = waitForExit(child, SHUTDOWN_GRACE_MS);
    }
  }

  private killOwnedProcess(child: ChildProcessWithoutNullStreams): void {
    if (child.pid === undefined) return;
    if (process.platform === 'win32') {
      child.kill();
      return;
    }
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill();
    }
  }
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, timeoutMs);
    child.once('exit', done);
    function done(): void {
      clearTimeout(timer);
      child.removeListener('exit', done);
      resolve();
    }
  });
}
