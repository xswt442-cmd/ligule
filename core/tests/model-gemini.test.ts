import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createGeminiProvider, GEMINI_CAPABILITIES } from '../dist/model/gemini.js';
import { providerFromConfig } from '../dist/host/provider.js';
import { hasCode } from './helpers/assertions.ts';

const TEST_KEY_ENV = 'LIGULE_TEST_GEMINI_KEY';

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
  for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
  res.end();
}

test('gemini SSE uses x-goog-api-key header, maps thought/tool/usage, and omits key from URL', async () => {
  const seen: { url?: string; key?: string | string[]; body?: Record<string, unknown> }[] = [];
  const server = createServer(async (req, res) => {
    const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
    seen.push({ url: req.url, key: req.headers['x-goog-api-key'], body });
    sendSse(res, [
      {
        candidates: [{ content: { role: 'model', parts: [{ thought: true, text: 'plan step' }] } }],
      },
      {
        candidates: [{
          content: {
            role: 'model',
            parts: [
              { text: 'Checking file.' },
              { functionCall: { id: 'fc_1', name: 'read_file', args: { path: 'README.md' } } },
            ],
          },
          finishReason: 'STOP',
        }],
        usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 40, cachedContentTokenCount: 150 },
      },
    ]);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    await withEnv('AIza-super-secret-value', async () => {
      const provider = providerFromConfig({
        model: {
          services: [{
            id: 'google',
            name: 'Gemini',
            api: 'gemini',
            baseURL: `http://127.0.0.1:${port}`,
            apiKeyEnv: TEST_KEY_ENV,
            models: ['gemini-2.5-pro'],
          }],
          selection: { provider: 'google', model: 'gemini-2.5-pro' },
        },
      });
      assert.equal(provider.name, 'gemini');
      assert.equal(GEMINI_CAPABILITIES.streaming, true);
      const events = [];
      for await (const event of provider.stream({
        system: 'Be exact.',
        messages: [
          { role: 'user', text: 'Read README' },
          { role: 'assistant', text: '', toolCalls: [{ id: 'prev_1', name: 'list_files', args: {} }] },
          { role: 'tool', id: 'prev_1', tool: 'list_files', content: { files: ['README.md'] } },
        ],
        tools: [{ name: 'read_file', description: 'Read file', parameters: { type: 'object' } }],
      })) events.push(event);

      assert.equal(seen.length, 1);
      assert.equal(seen[0].url, '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse');
      assert.equal(seen[0].url?.includes('AIza'), false);
      assert.equal(seen[0].key, 'AIza-super-secret-value');
      assert.deepEqual(seen[0].body?.systemInstruction, { parts: [{ text: 'Be exact.' }] });
      assert.deepEqual(events.filter((e) => e.type === 'reasoning'), [{ type: 'reasoning', text: 'plan step' }]);
      assert.deepEqual(events.filter((e) => e.type === 'text'), [{ type: 'text', text: 'Checking file.' }]);
      assert.deepEqual(events.filter((e) => e.type === 'tool-call'), [{ type: 'tool-call', id: 'fc_1', name: 'read_file', args: { path: 'README.md' } }]);
      assert.deepEqual(events.find((e) => e.type === 'usage'), {
        type: 'usage',
        input: 200,
        output: 40,
        cache: {
          source: 'gemini',
          sourceFields: [
            { field: 'promptTokenCount', tokens: 200 },
            { field: 'candidatesTokenCount', tokens: 40 },
            { field: 'cachedContentTokenCount', tokens: 150 },
          ],
          hitInputTokens: 150,
          missInputTokens: 50,
          creationInputTokens: null,
          uncachedInputTokens: null,
          providerInputIncludesCache: true,
          consistent: true,
        },
      });
      assert.deepEqual(events.at(-1), { type: 'finish', reason: 'tool_calls' });
    });
  } finally {
    server.close();
  }
});

test('gemini non-streaming JSON handles MAX_TOKENS and rejects SAFETY finishReason', async () => {
  let reason = 'MAX_TOKENS';
  const server = createServer(async (req, res) => {
    await readBody(req);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ text: 'cut off' }] }, finishReason: reason }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 8 },
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    await withEnv('AIza-nonstream', async () => {
      const provider = createGeminiProvider({
        baseUrl: `http://127.0.0.1:${port}/v1beta`,
        model: 'gemini-2.5-flash',
        apiKeyEnv: TEST_KEY_ENV,
        capabilities: { streaming: false },
      });
      const events = [];
      for await (const event of provider.stream({ system: '', messages: [{ role: 'user', text: 'hi' }], tools: [] })) events.push(event);
      assert.deepEqual(events.at(-1), { type: 'finish', reason: 'max_tokens' });

      reason = 'SAFETY';
      await assert.rejects(async () => {
        for await (const _ of provider.stream({ system: '', messages: [{ role: 'user', text: 'hi' }], tools: [] })) { /* drain */ }
      }, (err) => hasCode(err, 'provider_finish_reason_invalid'));
    });
  } finally {
    server.close();
  }
});
