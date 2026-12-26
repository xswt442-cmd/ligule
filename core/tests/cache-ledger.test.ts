import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { createMessagesProvider, MESSAGES_CAPABILITIES } from '../dist/model/messages.js';
import { PROMPT_BOUNDARY, prefixDigestOf, staticSystemPrefixOf } from '../dist/kernel/prompt.js';
import {
  queryCacheLedger,
  recordCacheLedgerEntry,
  summarizeCacheHealth,
} from '../dist/session/cache-ledger.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';
import { createSessionCompaction } from '../dist/host/session-compaction.js';
import { createSessionLog } from '../dist/session/session.js';
import { createConfig } from '../dist/kernel/config.js';

const TEST_KEY_ENV = 'LIGULE_TEST_CACHE_KEY';

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

test('Messages adapter attaches cache_control breakpoints to static system prefix and last tool only', async () => {
  const prevKey = process.env[TEST_KEY_ENV];
  process.env[TEST_KEY_ENV] = 'sk-anth-cache';
  const bodies: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    bodies.push(JSON.parse(await readBody(req)) as Record<string, unknown>);
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write(`data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 20, cache_read_input_tokens: 180, cache_creation_input_tokens: 0 } } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'ok' } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    assert.equal(MESSAGES_CAPABILITIES.cacheControl, true);
    const port = (server.address() as AddressInfo).port;
    const provider = createMessagesProvider({
      baseUrl: `http://127.0.0.1:${port}`,
      model: 'claude-sonnet-4-5',
      apiKeyEnv: TEST_KEY_ENV,
    });
    const system = `STATIC RULES\n\n${PROMPT_BOUNDARY}\n\nDYNAMIC TAIL 123`;
    const events = [];
    for await (const event of provider.stream({
      system,
      tools: [
        { name: 'read_file', description: 'Read', parameters: { type: 'object' } },
        { name: 'write_file', description: 'Write', parameters: { type: 'object' } },
      ],
      messages: [{ role: 'user', text: 'hello' }],
    })) events.push(event);

    const systemBlocks = bodies[0].system as { type: string; text: string; cache_control?: { type: string } }[];
    assert.equal(systemBlocks.length, 2);
    assert.deepEqual(systemBlocks[0], { type: 'text', text: 'STATIC RULES', cache_control: { type: 'ephemeral' } });
    assert.equal(systemBlocks[1].cache_control, undefined);
    assert.equal(systemBlocks[1].text.includes('DYNAMIC TAIL 123'), true);

    const tools = bodies[0].tools as { name: string; cache_control?: { type: string } }[];
    assert.equal(tools[0].cache_control, undefined);
    assert.deepEqual(tools[1].cache_control, { type: 'ephemeral' });
  } finally {
    if (prevKey === undefined) delete process.env[TEST_KEY_ENV];
    else process.env[TEST_KEY_ENV] = prevKey;
    server.close();
  }
});

test('cache_ledger attributes initial, healthy, model_changed, tools_changed, prefix_changed, history_rewritten, upstream_miss, and unreported', async () => {
  const scratch = join(process.cwd(), 'testplace', 'tmp');
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, 'cache-ledger-'));
  const db = openSqliteDatabase({ path: join(dir, 'state.sqlite') });
  try {
    applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
    const base = {
      sessionId: 's-cache',
      purpose: 'agent',
      provider: 'messages',
      model: 'claude-sonnet',
      prefixHash: 'ph-1',
      toolsHash: 'th-1',
      historyHeadHash: 'hh-1',
      inputTokens: 1000,
      hitInputTokens: 900,
      missInputTokens: 100,
      creationInputTokens: 0,
      outputTokens: 50,
    };
    const r1 = recordCacheLedgerEntry(db, { ...base, createdAt: 1 });
    assert.equal(r1.attribution, 'initial');

    const r2 = recordCacheLedgerEntry(db, { ...base, hitInputTokens: 950, createdAt: 2 });
    assert.equal(r2.attribution, 'healthy');

    const r3 = recordCacheLedgerEntry(db, { ...base, model: 'claude-opus', createdAt: 3 });
    assert.equal(r3.attribution, 'model_changed');

    const r4 = recordCacheLedgerEntry(db, { ...base, model: 'claude-opus', toolsHash: 'th-2', createdAt: 4 });
    assert.equal(r4.attribution, 'tools_changed');

    const r5 = recordCacheLedgerEntry(db, { ...base, model: 'claude-opus', toolsHash: 'th-2', prefixHash: 'ph-2', createdAt: 5 });
    assert.equal(r5.attribution, 'prefix_changed');

    const r6 = recordCacheLedgerEntry(db, { ...base, model: 'claude-opus', toolsHash: 'th-2', prefixHash: 'ph-2', historyHeadHash: 'hh-2', createdAt: 6 });
    assert.equal(r6.attribution, 'history_rewritten');

    const r7 = recordCacheLedgerEntry(db, { ...base, model: 'claude-opus', toolsHash: 'th-2', prefixHash: 'ph-2', historyHeadHash: 'hh-2', hitInputTokens: 100, createdAt: 7 });
    assert.equal(r7.attribution, 'upstream_miss');

    const r8 = recordCacheLedgerEntry(db, { ...base, model: 'claude-opus', toolsHash: 'th-2', prefixHash: 'ph-2', historyHeadHash: 'hh-2', inputTokens: null, hitInputTokens: null, createdAt: 8 });
    assert.equal(r8.attribution, 'unreported');

    const rows = queryCacheLedger(db, 's-cache', 10);
    assert.equal(rows.length, 8);
    assert.equal(rows[0].attribution, 'unreported');
    assert.equal(rows[7].attribution, 'initial');

    const health = summarizeCacheHealth(db, 's-cache');
    assert.equal(health.totalRequests, 8);
    assert.equal(health.attributions.initial, 1);
    assert.equal(health.attributions.healthy, 1);
    assert.equal(health.attributions.model_changed, 1);
    assert.equal(health.attributions.tools_changed, 1);
    assert.equal(health.attributions.prefix_changed, 1);
    assert.equal(health.attributions.history_rewritten, 1);
    assert.equal(health.attributions.upstream_miss, 1);
    assert.equal(health.attributions.unreported, 1);

    // Verify session-compaction observe() keeps static prefix digest stable across dynamic tail changes.
    const session = createSessionLog({ directory: dir, id: 's-live' });
    const dummyProvider = {
      name: 'messages',
      model: 'claude-sonnet',
      withModel: () => dummyProvider,
      withGeneration: () => dummyProvider,
      async *stream() { yield { type: 'finish' as const, reason: 'stop' as const }; },
    };
    const compaction = createSessionCompaction({
      config: createConfig({ user: {} }),
      provider: dummyProvider,
      state: { compaction: null, generation: { provider: dummyProvider, model: {}, options: {} } },
      session,
      directory: dir,
      id: 's-live',
      sqlite: db,
      telemetryModel: () => ({ provider: 'messages', model: 'claude-sonnet' }),
      reportProgress() {},
    });
    const tools = [{ name: 'read_file', description: 'r', parameters: {} }];
    const d1 = prefixDigestOf(staticSystemPrefixOf(`STATIC\n\n${PROMPT_BOUNDARY}\n\nDYNAMIC 1`), tools);
    const d2 = prefixDigestOf(staticSystemPrefixOf(`STATIC\n\n${PROMPT_BOUNDARY}\n\nDYNAMIC 2`), tools);
    assert.equal(d1.prefixHash, d2.prefixHash);
    assert.equal(d1.toolsHash, d2.toolsHash);

    await compaction.loop.observe(
      { system: `STATIC\n\n${PROMPT_BOUNDARY}\n\nDYNAMIC 1`, tools, messages: [{ role: 'user', text: 'turn 1' }] },
      [{ type: 'usage', input: 1000, output: 10, cache: { source: 'anthropic-messages', sourceFields: [], hitInputTokens: 900, missInputTokens: null, creationInputTokens: 0, uncachedInputTokens: 100, providerInputIncludesCache: false, consistent: true } }],
    );
    await compaction.loop.observe(
      { system: `STATIC\n\n${PROMPT_BOUNDARY}\n\nDYNAMIC 2`, tools, messages: [{ role: 'user', text: 'turn 1' }, { role: 'assistant', text: 'ok' }, { role: 'user', text: 'turn 2' }] },
      [{ type: 'usage', input: 1000, output: 10, cache: { source: 'anthropic-messages', sourceFields: [], hitInputTokens: 950, missInputTokens: null, creationInputTokens: 0, uncachedInputTokens: 50, providerInputIncludesCache: false, consistent: true } }],
    );
    const liveHealth = compaction.cacheHealth();
    assert.equal(liveHealth.totalRequests, 2);
    assert.equal(liveHealth.attributions.initial, 1);
    assert.equal(liveHealth.attributions.healthy, 1);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
