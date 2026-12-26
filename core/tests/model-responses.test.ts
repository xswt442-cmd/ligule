import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { createResponsesProvider, RESPONSES_CAPABILITIES } from '../dist/model/responses.js';
import { providerFromConfig } from '../dist/host/provider.js';
import { hasCode } from './helpers/assertions.ts';

const TEST_KEY_ENV = 'LIGULE_TEST_RESPONSES_KEY';

function withEnv(value: string, fn: () => Promise<void>): Promise<void> {
  const prev = process.env[TEST_KEY_ENV];
  process.env[TEST_KEY_ENV] = value;
  return fn().finally(() => {
    if (prev === undefined) delete process.env[TEST_KEY_ENV];
    else process.env[TEST_KEY_ENV] = prev;
  });
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function sendSse(res: ServerResponse, events: readonly unknown[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  for (const event of events) {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  res.end();
}

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  if (payload.length < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([header, payload]);
}

function decodeWsFrames(buffer: Buffer): { messages: string[]; rest: Buffer } {
  const messages: string[] = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const opcode = buffer[offset] & 0x0f;
    const masked = (buffer[offset + 1] & 0x80) !== 0;
    let len = buffer[offset + 1] & 0x7f;
    let headerLen = 2;
    if (len === 126) {
      if (offset + 4 > buffer.length) break;
      len = buffer.readUInt16BE(offset + 2);
      headerLen = 4;
    } else if (len === 127) {
      if (offset + 10 > buffer.length) break;
      len = Number(buffer.readBigUInt64BE(offset + 2));
      headerLen = 10;
    }
    const maskLen = masked ? 4 : 0;
    if (offset + headerLen + maskLen + len > buffer.length) break;
    const mask = masked ? buffer.subarray(offset + headerLen, offset + headerLen + 4) : undefined;
    const payload = Buffer.from(buffer.subarray(offset + headerLen + maskLen, offset + headerLen + maskLen + len));
    if (mask !== undefined) {
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
    }
    offset += headerLen + maskLen + len;
    if (opcode === 0x01) messages.push(payload.toString('utf8'));
  }
  return { messages, rest: buffer.subarray(offset) };
}

test('responses HTTP SSE parses text, reasoning, tool call args, cached usage, and previous_response_id', async () => {
  const received: { url?: string; auth?: string; body?: Record<string, unknown> }[] = [];
  const server = createServer(async (req, res) => {
    const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
    received.push({ url: req.url, auth: req.headers.authorization, body });
    sendSse(res, [
      { type: 'response.created', response: { id: 'resp_001' } },
      { type: 'response.reasoning_summary_text.delta', delta: 'thinking...' },
      { type: 'response.output_text.delta', delta: 'Hello ' },
      { type: 'response.output_text.delta', delta: 'world' },
      { type: 'response.output_item.added', output_index: 1, item: { id: 'fc_1', type: 'function_call', call_id: 'call_abc', name: 'read_file' } },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: '{"path":' },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: '"a.txt"}' },
      { type: 'response.function_call_arguments.done', item_id: 'fc_1', output_index: 1, name: 'read_file', arguments: '{"path":"a.txt"}' },
      {
        type: 'response.completed',
        response: {
          id: 'resp_001',
          usage: { input_tokens: 120, output_tokens: 30, input_tokens_details: { cached_tokens: 80 } },
        },
      },
    ]);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    await withEnv('sk-resp-secret', async () => {
      const provider = createResponsesProvider({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: 'gpt-5-codex',
        apiKeyEnv: TEST_KEY_ENV,
      });
      assert.equal(RESPONSES_CAPABILITIES.webSocket, true);
      const events = [];
      for await (const event of provider.stream({
        system: 'You are concise.',
        messages: [{ role: 'user', text: 'Inspect a.txt' }],
        tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object' } }],
        previousResponseId: 'resp_000',
        previousResponseScope: { baseUrl: `http://127.0.0.1:${port}/v1`, model: 'gpt-5-codex' },
      })) {
        events.push(event);
      }
      assert.equal(received.length, 1);
      assert.equal(received[0].url, '/v1/responses');
      assert.equal(received[0].auth, 'Bearer sk-resp-secret');
      assert.equal(received[0].body?.instructions, 'You are concise.');
      assert.equal(received[0].body?.previous_response_id, 'resp_000');
      assert.equal(provider.lastResponseId, 'resp_001');
      assert.deepEqual(events.filter((e) => e.type === 'reasoning'), [{ type: 'reasoning', text: 'thinking...' }]);
      assert.deepEqual(events.filter((e) => e.type === 'text'), [{ type: 'text', text: 'Hello ' }, { type: 'text', text: 'world' }]);
      assert.deepEqual(events.filter((e) => e.type === 'tool-call'), [{ type: 'tool-call', id: 'call_abc', name: 'read_file', args: { path: 'a.txt' } }]);
      assert.deepEqual(events.find((e) => e.type === 'usage'), {
        type: 'usage',
        input: 120,
        output: 30,
        cache: {
          source: 'openai-responses',
          sourceFields: [
            { field: 'input_tokens', tokens: 120 },
            { field: 'output_tokens', tokens: 30 },
            { field: 'input_tokens_details.cached_tokens', tokens: 80 },
          ],
          hitInputTokens: 80,
          missInputTokens: 40,
          creationInputTokens: null,
          uncachedInputTokens: null,
          providerInputIncludesCache: true,
          consistent: true,
        },
      });
      assert.deepEqual(events.at(-1), { type: 'finish', reason: 'tool_calls', responseId: 'resp_001' });

      // Cross-model previous_response_id must not be forwarded.
      for await (const _ of provider.stream({
        system: '',
        messages: [{ role: 'user', text: 'Next' }],
        tools: [],
        previousResponseId: 'resp_other_model',
        previousResponseScope: { baseUrl: `http://127.0.0.1:${port}/v1`, model: 'other-model' },
      })) { /* drain */ }
      assert.equal(received[1].body?.previous_response_id, undefined);
    });
  } finally {
    server.close();
  }
});

test('responses HTTP SSE reports incomplete exhaustion, missing terminator, and failed events', async () => {
  let mode: 'exhausted' | 'truncated' | 'failed' = 'exhausted';
  const server = createServer(async (req, res) => {
    await readBody(req);
    if (mode === 'exhausted') {
      sendSse(res, [
        { type: 'response.output_text.delta', delta: 'partial' },
        { type: 'response.incomplete', response: { id: 'resp_inc', incomplete_details: { reason: 'max_output_tokens' } } },
      ]);
    } else if (mode === 'truncated') {
      sendSse(res, [{ type: 'response.output_text.delta', delta: 'no end' }]);
    } else {
      sendSse(res, [{ type: 'response.failed', response: { id: 'resp_fail', error: { code: 'rate_limit_exceeded' } } }]);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    await withEnv('sk-resp-err', async () => {
      const provider = createResponsesProvider({ baseUrl: `http://127.0.0.1:${port}`, model: 'gpt-5', apiKeyEnv: TEST_KEY_ENV, retry: { maxAttempts: 1, baseDelayMs: 1, retry429: false, retry5xx: false, retryTransport: false } });
      const incEvents = [];
      for await (const e of provider.stream({ system: '', messages: [{ role: 'user', text: 'hi' }], tools: [] })) incEvents.push(e);
      assert.deepEqual(incEvents.at(-1), { type: 'finish', reason: 'length', responseId: 'resp_inc' });

      mode = 'truncated';
      await assert.rejects(async () => {
        for await (const _ of provider.stream({ system: '', messages: [{ role: 'user', text: 'hi' }], tools: [] })) { /* drain */ }
      }, (err) => hasCode(err, 'provider_stream_incomplete'));

      mode = 'failed';
      await assert.rejects(async () => {
        for await (const _ of provider.stream({ system: '', messages: [{ role: 'user', text: 'hi' }], tools: [] })) { /* drain */ }
      }, (err) => hasCode(err, 'provider_stream_invalid'));
    });
  } finally {
    server.close();
  }
});

test('responses WebSocket reuses RFC 6455 connection, verifies auth header, and exposes close errors', async () => {
  let upgrades = 0;
  let receivedAuth: string | undefined;
  let requestCount = 0;
  let sockets: Duplex[] = [];
  const server = createServer();
  server.on('upgrade', (req, socket) => {
    upgrades += 1;
    receivedAuth = req.headers.authorization;
    sockets.push(socket);
    const key = req.headers['sec-websocket-key'];
    assert.equal(typeof key, 'string');
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    let buf: Buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const { messages, rest } = decodeWsFrames(buf);
      buf = rest;
      for (const raw of messages) {
        const msg = JSON.parse(raw) as { type: string; previous_response_id?: string };
        assert.equal(msg.type, 'response.create');
        requestCount += 1;
        if (requestCount === 3) {
          socket.write(encodeWsTextFrame(JSON.stringify({ type: 'response.output_text.delta', delta: 'cut' })));
          socket.destroy();
          return;
        }
        const id = `ws_resp_${requestCount}`;
        socket.write(encodeWsTextFrame(JSON.stringify({ type: 'response.created', response: { id } })));
        socket.write(encodeWsTextFrame(JSON.stringify({ type: 'response.output_text.delta', delta: `reply-${requestCount}` })));
        socket.write(encodeWsTextFrame(JSON.stringify({
          type: 'response.completed',
          response: { id, usage: { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 4 } } },
        })));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    await withEnv('sk-ws-secret', async () => {
      const provider = providerFromConfig({
        model: {
          services: [{
            id: 'openai-ws',
            name: 'OpenAI WS',
            api: 'responses',
            baseURL: `http://127.0.0.1:${port}/v1`,
            apiKeyEnv: TEST_KEY_ENV,
            models: ['gpt-5'],
            responsesWebSocket: true,
          }],
          selection: { provider: 'openai-ws', model: 'gpt-5' },
        },
      });
      assert.equal(provider.name, 'responses');
      assert.equal(provider.responsesWebSocket, true);
      const runOnce = async (text: string) => {
        const out = [];
        for await (const event of provider.stream({ system: '', messages: [{ role: 'user', text }], tools: [] })) out.push(event);
        return out;
      };
      try {
        const first = await runOnce('one');
        const second = await runOnce('two');
        assert.equal(upgrades, 1, 'second request must reuse the open WebSocket');
        assert.equal(receivedAuth, 'Bearer sk-ws-secret');
        assert.deepEqual(first.find((e) => e.type === 'text'), { type: 'text', text: 'reply-1' });
        assert.deepEqual(second.find((e) => e.type === 'text'), { type: 'text', text: 'reply-2' });
        assert.equal(provider.lastResponseId, 'ws_resp_2');

        await assert.rejects(() => runOnce('three'), (err) => hasCode(err, 'provider_stream_interrupted'));
      } finally {
        provider.close?.();
      }
    });
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
  }
});
