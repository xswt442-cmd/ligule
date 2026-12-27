import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import {
  createLspFrameDecoder,
  createLspStdioClient,
  encodeLspFrame,
  MAX_LSP_FRAME_BYTES,
} from '../dist/lsp/index.js';

const MOCK_SERVER = fileURLToPath(new URL('./helpers/fake-lsp-server.mjs', import.meta.url));

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('LSP frame decoder', () => {
  it('decodes split chunks and multiple frames in one buffer', () => {
    const decoder = createLspFrameDecoder();
    const f1 = encodeLspFrame({ jsonrpc: '2.0', id: 1, result: { ok: true } });
    const f2 = encodeLspFrame({ jsonrpc: '2.0', method: 'notify', params: { x: '你好' } });
    const combined = Buffer.concat([f1, f2]);
    const out = [
      ...decoder.push(combined.subarray(0, 10)),
      ...decoder.push(combined.subarray(10, f1.length + 5)),
      ...decoder.push(combined.subarray(f1.length + 5)),
    ];
    assert.deepEqual(out, [
      { jsonrpc: '2.0', id: 1, result: { ok: true } },
      { jsonrpc: '2.0', method: 'notify', params: { x: '你好' } },
    ]);
  });

  it('rejects oversized Content-Length frames without allocating buffers', () => {
    const decoder = createLspFrameDecoder();
    assert.throws(
      () => decoder.push(Buffer.from(`Content-Length: ${MAX_LSP_FRAME_BYTES + 1}\r\n\r\n`, 'ascii')),
      /lsp_frame_too_large/,
    );
    assert.throws(
      () => decoder.push(Buffer.from('Content-Length: abc\r\n\r\n', 'ascii')),
      /lsp_frame_invalid/,
    );
  });
});

describe('LSP stdio client', () => {
  it('communicates with a real stdio child process and terminates cleanly on close', async () => {
    const client = await createLspStdioClient({
      command: process.execPath,
      args: [MOCK_SERVER, 'normal'],
      cwd: process.cwd(),
      requestTimeoutMs: 5000,
    });
    const pid = client.pid;
    assert.ok(typeof pid === 'number' && pid > 0);

    const init = await client.request<{ capabilities: { hoverProvider: boolean } }>('initialize', {
      processId: process.pid,
      rootUri: null,
      capabilities: {},
    });
    assert.equal(init.capabilities.hoverProvider, true);
    client.notify('initialized', {});

    await client.close();
    assert.equal(client.alive, false);
    assert.equal(isPidAlive(pid), false, `expected child pid ${pid} to be terminated`);
  });

  it('terminates child process on oversized frame error and enforces request timeout', async () => {
    let fatalError: Error | undefined;
    const badClient = await createLspStdioClient({
      command: process.execPath,
      args: [MOCK_SERVER, 'oversized-frame'],
      cwd: process.cwd(),
      requestTimeoutMs: 5000,
      onFatalError: (err) => {
        fatalError = err;
      },
    });
    const badPid = badClient.pid!;
    await badClient.request('initialize', { processId: process.pid, rootUri: null, capabilities: {} });
    await assert.rejects(
      () => badClient.request('textDocument/definition', {
        textDocument: { uri: 'file:///test.ts' },
        position: { line: 0, character: 0 },
      }),
      /lsp_frame_too_large/,
    );
    await badClient.close();
    assert.match(fatalError?.message ?? '', /lsp_frame_too_large/);
    assert.equal(isPidAlive(badPid), false);

    const hangClient = await createLspStdioClient({
      command: process.execPath,
      args: [MOCK_SERVER, 'hang'],
      cwd: process.cwd(),
      requestTimeoutMs: 150,
    });
    const hangPid = hangClient.pid!;
    await hangClient.request('initialize', { processId: process.pid, rootUri: null, capabilities: {} }, { timeoutMs: 3000 });
    await assert.rejects(
      () => hangClient.request('textDocument/definition', {
        textDocument: { uri: 'file:///test.ts' },
        position: { line: 0, character: 0 },
      }),
      /lsp_request_timeout/,
    );
    await hangClient.close();
    assert.equal(isPidAlive(hangPid), false);
  });
});
