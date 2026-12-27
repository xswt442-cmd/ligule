import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  asExecHostHandle,
  createExecHostRegistry,
  createLocalExecHost,
  encodeExecHostFrame,
  EXEC_HOST_PROTOCOL_VERSION,
  ExecHostFrameDecoder,
  ExecHostRpcClient,
  verifyExecHostHandshake,
  type ExecHostAuthRequest,
  type ExecHostAuthResponse,
  type ExecHostRpcTransport,
  type SandboxExecutionPolicy,
} from '../dist/exec-host/index.js';
import {
  createDefaultExecHostService,
  createRuntimeContainer,
  EXEC_HOST_SERVICE,
  registerDefaultRuntimeServices,
} from '../dist/runtime/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('ExecHost protocol handshake and anti-replay', () => {
  it('accepts matching protocol major version and required capabilities', () => {
    const request: ExecHostAuthRequest = {
      protocol: { major: 1, minor: 0 },
      requiredCapabilities: ['fs', 'exec'],
      packageVersion: '0.1.8',
    };
    const response: ExecHostAuthResponse = {
      protocol: { major: 1, minor: 2 },
      capabilities: ['fs', 'exec', 'ripgrep', 'copy'],
      platform: process.platform,
      cwd: process.cwd(),
      home: process.cwd(),
      sandbox: { runners: [], enforcement: 'none' },
    };
    assert.deepEqual(verifyExecHostHandshake(request, response), response);
  });

  it('rejects mismatched protocol major version fail-closed', () => {
    const request: ExecHostAuthRequest = {
      protocol: EXEC_HOST_PROTOCOL_VERSION,
      requiredCapabilities: ['fs'],
      packageVersion: '0.1.8',
    };
    const response: ExecHostAuthResponse = {
      protocol: { major: 2, minor: 0 },
      capabilities: ['fs'],
      platform: process.platform,
      cwd: process.cwd(),
      home: process.cwd(),
      sandbox: { runners: [], enforcement: 'none' },
    };
    assert.throws(
      () => verifyExecHostHandshake(request, response),
      (error: { code?: string }) => error.code === 'exec_host_protocol_unsupported',
    );
  });

  it('rejects missing required capabilities fail-closed', () => {
    const request: ExecHostAuthRequest = {
      protocol: EXEC_HOST_PROTOCOL_VERSION,
      requiredCapabilities: ['fs', 'pty'],
      packageVersion: '0.1.8',
    };
    const response: ExecHostAuthResponse = {
      protocol: EXEC_HOST_PROTOCOL_VERSION,
      capabilities: ['fs', 'exec'],
      platform: process.platform,
      cwd: process.cwd(),
      home: process.cwd(),
      sandbox: { runners: [], enforcement: 'none' },
    };
    assert.throws(
      () => verifyExecHostHandshake(request, response),
      (error: { code?: string }) => error.code === 'exec_host_protocol_unsupported',
    );
  });

  it('encodes and decodes framed RPC payloads across chunk boundaries', () => {
    const frame = encodeExecHostFrame({
      jsonrpc: '2.0',
      id: 7,
      method: 'exec',
      params: { command: 'echo hello' },
    });
    const decoder = new ExecHostFrameDecoder();
    const part1 = decoder.push(frame.subarray(0, 3));
    assert.equal(part1.length, 0);
    const part2 = decoder.push(frame.subarray(3));
    assert.equal(part2.length, 1);
    assert.deepEqual(part2[0], {
      jsonrpc: '2.0',
      id: 7,
      method: 'exec',
      params: { command: 'echo hello' },
    });
  });

  it('never replays an already-dispatched exec call when transport disconnects', async () => {
    let sendCount = 0;
    let reconnectCount = 0;
    const messageHandlers = new Set<(frame: Buffer) => void>();
    const closeHandlers = new Set<(reason?: unknown) => void>();
    let open = true;

    const transport: ExecHostRpcTransport = {
      get isOpen() {
        return open;
      },
      async send() {
        sendCount += 1;
        open = false;
        for (const handler of closeHandlers) {
          handler(new Error('socket dropped mid-flight'));
        }
      },
      onMessage(handler) {
        messageHandlers.add(handler);
        return () => messageHandlers.delete(handler);
      },
      onClose(handler) {
        closeHandlers.add(handler);
        return () => closeHandlers.delete(handler);
      },
      close() {
        open = false;
      },
    };

    const client = new ExecHostRpcClient({
      transport,
      reconnect: async () => {
        reconnectCount += 1;
        return transport;
      },
    });

    await assert.rejects(
      () => client.call('exec', { command: 'touch marker' }),
      (error: { code?: string }) => error.code === 'exec_host_outcome_unknown',
    );
    assert.equal(sendCount, 1);
    assert.equal(reconnectCount, 0);
  });

  it('decodes 4-byte length-prefixed frames in ExecHostRpcClient.handleFrame across split chunks', async () => {
    const messageHandlers = new Set<(frame: Buffer) => void>();
    const closeHandlers = new Set<(reason?: unknown) => void>();
    const transport: ExecHostRpcTransport = {
      get isOpen() { return true; },
      async send(frame) {
        const decoder = new ExecHostFrameDecoder();
        const [req] = decoder.push(frame) as Array<{ id?: number; method?: string }>;
        assert.equal(typeof req.id, 'number');
        const responseFrame = encodeExecHostFrame({
          jsonrpc: '2.0',
          id: req.id!,
          result: { echoed: req.method },
        });
        // Deliver split across chunk boundary
        for (const h of messageHandlers) {
          h(responseFrame.subarray(0, 3));
          h(responseFrame.subarray(3));
        }
      },
      onMessage(handler) {
        messageHandlers.add(handler);
        return () => messageHandlers.delete(handler);
      },
      onClose(handler) {
        closeHandlers.add(handler);
        return () => closeHandlers.delete(handler);
      },
      close() {},
    };
    const client = new ExecHostRpcClient({ transport });
    const res = await client.call<{ echoed: string }>('ping', {});
    assert.deepEqual(res, { echoed: 'ping' });

    // Malformed oversized frame header fails pending call closed
    const badPromise = client.call('exec', { command: 'true' });
    const badTransport: ExecHostRpcTransport = {
      get isOpen() { return true; },
      async send() {
        const badHeader = Buffer.alloc(4);
        badHeader.writeUInt32BE(0x7fffffff, 0);
        for (const h of messageHandlers) h(badHeader);
      },
      onMessage(handler) {
        messageHandlers.add(handler);
        return () => messageHandlers.delete(handler);
      },
      onClose(handler) {
        closeHandlers.add(handler);
        return () => closeHandlers.delete(handler);
      },
      close() {},
    };
    const badClient = new ExecHostRpcClient({ transport: badTransport });
    await assert.rejects(() => badClient.call('exec', { command: 'true' }));
    badClient.close();
    client.close();
    await badPromise.catch(() => undefined);
  });
});

describe('Local ExecHost provider', () => {
  it('supports fs operations, rejects out-of-boundary writes, and enforces read-only policy', async () => {
    const workspaceRoot = await makeTempDir('ligule-exechost-ws-');
    const outsideDir = await makeTempDir('ligule-exechost-out-');
    const host = await createLocalExecHost({
      cwd: workspaceRoot,
      sandbox: { runners: ['test-runner'], enforcement: 'full' },
    });

    const writePolicy: SandboxExecutionPolicy = {
      mode: 'workspace-write',
      workspaceRoot,
    };
    const readOnlyPolicy: SandboxExecutionPolicy = {
      mode: 'read-only',
      workspaceRoot,
    };

    try {
      await host.fs.create('notes/hello.txt', 'hello world', writePolicy);
      assert.equal(await host.fs.read('notes/hello.txt', readOnlyPolicy), 'hello world');

      await host.fs.edit('notes/hello.txt', { oldText: 'world', newText: 'ligule' }, writePolicy);
      assert.equal(await host.fs.read('notes/hello.txt', readOnlyPolicy), 'hello ligule');

      const entries = await host.fs.list('notes', readOnlyPolicy);
      assert.equal(entries.some((entry) => entry.name === 'hello.txt' && entry.isFile), true);

      const info = await host.fs.stat('notes/hello.txt', readOnlyPolicy);
      assert.equal(info.isFile, true);
      assert.equal(info.size, Buffer.byteLength('hello ligule', 'utf8'));

      await assert.rejects(
        () => host.fs.write('notes/blocked.txt', 'no', readOnlyPolicy),
        (error: { code?: string }) => error.code === 'exec_host_write_forbidden',
      );

      await assert.rejects(
        () => host.fs.write(join(outsideDir, 'escape.txt'), 'nope', writePolicy),
        (error: { code?: string }) => error.code === 'path_escapes_boundary',
      );

      await host.fs.delete('notes/hello.txt', writePolicy);
      await assert.rejects(() => host.fs.read('notes/hello.txt', readOnlyPolicy));
    } finally {
      await host.dispose();
    }
  });

  it('copies files via stream and refuses overwriting existing targets', async () => {
    const workspaceRoot = await makeTempDir('ligule-exechost-copy-');
    const host = await createLocalExecHost({
      cwd: workspaceRoot,
      sandbox: { runners: ['test-runner'], enforcement: 'full' },
    });
    const policy: SandboxExecutionPolicy = {
      mode: 'workspace-write',
      workspaceRoot,
    };

    try {
      await writeFile(join(workspaceRoot, 'src.txt'), 'stream payload', 'utf8');
      const result = await host.copy({
        sourcePath: 'src.txt',
        destinationPath: 'dst.txt',
        policy,
      });
      assert.equal(result.bytesTransferred, Buffer.byteLength('stream payload', 'utf8'));
      assert.equal(await readFile(join(workspaceRoot, 'dst.txt'), 'utf8'), 'stream payload');

      await assert.rejects(
        () => host.copy({ sourcePath: 'src.txt', destinationPath: 'dst.txt', policy }),
        (error: { code?: string }) => error.code === 'exec_host_copy_exists',
      );
    } finally {
      await host.dispose();
    }
  });

  it('runs and cancels commands, and rejects restricted exec when enforcement is none', async () => {
    const workspaceRoot = await makeTempDir('ligule-exechost-exec-');
    const unenforcedHost = await createLocalExecHost({
      cwd: workspaceRoot,
      sandbox: { runners: [], enforcement: 'none' },
    });

    try {
      await assert.rejects(
        () => unenforcedHost.exec({
          command: process.execPath,
          args: ['-e', 'console.log("hi")'],
          policy: { mode: 'workspace-write', workspaceRoot },
        }),
        (error: { code?: string }) => error.code === 'sandbox_unavailable',
      );

      const fullPolicy: SandboxExecutionPolicy = { mode: 'full-access', workspaceRoot };
      const ok = await unenforcedHost.exec({
        command: process.execPath,
        args: ['-e', 'console.log("exechost-ok")'],
        policy: fullPolicy,
      });
      assert.equal(ok.outcome, 'exited');
      assert.equal(ok.exitCode, 0);
      assert.match(ok.stdout, /exechost-ok/);

      const controller = new AbortController();
      const cancelPromise = unenforcedHost.exec({
        command: process.execPath,
        args: ['-e', 'setTimeout(() => {}, 10000)'],
        policy: fullPolicy,
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 120);
      const cancelled = await cancelPromise;
      assert.equal(cancelled.outcome, 'cancelled');
    } finally {
      await unenforcedHost.dispose();
    }
  });

  it('registers ExecHostService inside RuntimeContainer and resolves local host', async () => {
    const container = createRuntimeContainer('root');
    const disposeServices = registerDefaultRuntimeServices(container, {
      execHost: createDefaultExecHostService(),
    });
    const service = container.resolve(EXEC_HOST_SERVICE);
    try {
      const host = await service.getDefault();
      assert.equal(host.info.kind, 'local');
      assert.equal(service.registry.list().length, 1);
      assert.equal(service.registry.capabilities(host.info.handle).protocol.major, 1);
    } finally {
      await service.dispose();
      disposeServices();
    }
  });

  it('supports cross-host copy through ExecHostRegistry', async () => {
    const sharedDir = await makeTempDir('ligule-exechost-reg-');
    const hostA = await createLocalExecHost({
      handle: asExecHostHandle('host-a'),
      cwd: sharedDir,
      sandbox: { runners: ['test-runner'], enforcement: 'full' },
    });
    const hostB = await createLocalExecHost({
      handle: asExecHostHandle('host-b'),
      cwd: sharedDir,
      sandbox: { runners: ['test-runner'], enforcement: 'full' },
    });
    const registry = createExecHostRegistry([hostA, hostB]);
    try {
      const policy: SandboxExecutionPolicy = { mode: 'workspace-write', workspaceRoot: sharedDir };
      await hostA.fs.create('source.txt', 'cross-host', policy);
      const copied = await registry.copy(hostA.info.handle, 'source.txt', hostB.info.handle, 'copied.txt', {
        policy,
      });
      assert.equal(copied.bytesTransferred, Buffer.byteLength('cross-host', 'utf8'));
      assert.equal(await hostB.fs.read('copied.txt', policy), 'cross-host');
    } finally {
      await registry.dispose();
    }
  });

  it('supports live probe() returning protocol and capabilities', async () => {
    const workspaceRoot = await makeTempDir('ligule-exechost-probe-');
    const host = await createLocalExecHost({
      cwd: workspaceRoot,
      sandbox: { runners: ['test-runner'], enforcement: 'full' },
    });
    try {
      const probed = await host.probe();
      assert.equal(probed.protocol.major, 1);
      assert.ok(probed.capabilities.includes('fs'));
      assert.ok(probed.capabilities.includes('exec'));
      assert.ok(probed.capabilities.includes('lsp'));
      assert.equal(probed.platform, process.platform);
    } finally {
      await host.dispose();
    }
  });
});
