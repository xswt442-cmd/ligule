import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  modelRouting,
  modelServices,
  resolveModel,
  resolveRoleSelection,
} from '../dist/kernel/model-services.js';
import { createDefaultModelService } from '../dist/runtime/default-providers.js';
import { summarizeUsage } from '../dist/session/usage-summary.js';
import { createSessionLog } from '../dist/session/session.js';
import { createSessionCompaction } from '../dist/host/session-compaction.js';
import { createSessionReview } from '../dist/host/session-review.js';
import { createConfig } from '../dist/kernel/config.js';
import { createSubagentPlugin } from '../dist/tools/subagent.js';
import { createKernel } from '../dist/kernel/kernel.js';
import { createDecisionChain } from '../dist/kernel/policy.js';
import { createPermissionContext, DEFAULT_PERMISSION_CONTEXT } from '../dist/kernel/permission.js';
import { hasCode } from './helpers/assertions.ts';

const TEST_KEY_ENV = 'LIGULE_TEST_ROUTING_KEY';

interface RecordedRequest {
  readonly model?: string;
  readonly max_tokens?: number;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

async function startChatServer(replyText: string, usage: { prompt: number; completion: number }) {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const body = JSON.parse(await readBody(req)) as RecordedRequest;
    requests.push({ model: body.model, max_tokens: body.max_tokens });
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: replyText }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: usage.prompt, completion_tokens: usage.completion } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, baseURL: `http://127.0.0.1:${port}/v1`, requests };
}

test('modelRouting validates roles, fails closed on missing service/model, and rejects unsafe keys', () => {
  const services = modelServices([
    { id: 'svc-a', name: 'A', api: 'chat-completions', baseURL: 'https://a.example.test/v1', apiKeyEnv: TEST_KEY_ENV, models: ['m-a', 'm-a2'] },
    { id: 'svc-b', name: 'B', api: 'chat-completions', baseURL: 'https://b.example.test/v1', apiKeyEnv: TEST_KEY_ENV, models: ['m-b'] },
  ]);
  const routing = modelRouting({ primary: { provider: 'svc-a', model: 'm-a' }, compaction: { provider: 'svc-b', model: 'm-b' } }, services);
  assert.deepEqual(routing.compaction, { provider: 'svc-b', model: 'm-b' });
  assert.deepEqual(resolveRoleSelection({ services, routing: { primary: { provider: 'svc-a', model: 'm-a' } } }, 'reviewer'), { provider: 'svc-a', model: 'm-a' });
  assert.throws(() => modelRouting({ compaction: { provider: 'missing', model: 'm-b' } }, services), (err) => hasCode(err, 'model_service_not_found'));
  assert.throws(() => modelRouting({ reviewer: { provider: 'svc-b', model: 'unknown' } }, services), (err) => hasCode(err, 'model_not_available'));
  assert.throws(() => modelRouting({ unknownRole: { provider: 'svc-a', model: 'm-a' } }, services), (err) => hasCode(err, 'model_service_invalid'));
  assert.throws(() => modelRouting(JSON.parse('{"__proto__":{"polluted":true}}'), services), (err) => hasCode(err, 'model_service_invalid'));
  assert.throws(() => resolveModel({ services, routing: { memory: { provider: 'nope', model: 'x' } } }), (err) => hasCode(err, 'model_service_not_found'));
});

test('role routing dispatches primary/compaction/subagent/reviewer to 4 real HTTP servers and respects Grant ceiling', async () => {
  const prevKey = process.env[TEST_KEY_ENV];
  process.env[TEST_KEY_ENV] = 'sk-routing-test';
  const scratch = join(process.cwd(), 'testplace', 'tmp');
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, 'model-routing-'));
  const srvA = await startChatServer('primary-reply', { prompt: 100, completion: 10 });
  const srvB = await startChatServer('summary-reply', { prompt: 50, completion: 8 });
  const srvC = await startChatServer('subagent-reply', { prompt: 30, completion: 6 });
  const srvD = await startChatServer('{"decision":"allow","reasonCode":"safe_action","reason":"safe"}', { prompt: 20, completion: 4 });
  try {
    const modelConfig = {
      services: [
        { id: 'svc-primary', name: 'Primary', api: 'chat-completions', baseURL: srvA.baseURL, apiKeyEnv: TEST_KEY_ENV, models: ['model-a'], modelSettings: [{ id: 'model-a', outputTokens: 2048, contextTokens: 8000 }] },
        { id: 'svc-compact', name: 'Compact', api: 'chat-completions', baseURL: srvB.baseURL, apiKeyEnv: TEST_KEY_ENV, models: ['model-b'], modelSettings: [{ id: 'model-b', outputTokens: 4096, contextTokens: 8000 }] },
        { id: 'svc-subagent', name: 'Subagent', api: 'chat-completions', baseURL: srvC.baseURL, apiKeyEnv: TEST_KEY_ENV, models: ['model-c'], modelSettings: [{ id: 'model-c', outputTokens: 4096, contextTokens: 8000 }] },
        { id: 'svc-reviewer', name: 'Reviewer', api: 'chat-completions', baseURL: srvD.baseURL, apiKeyEnv: TEST_KEY_ENV, models: ['model-d'], modelSettings: [{ id: 'model-d', outputTokens: 4096, contextTokens: 8000 }] },
      ],
      routing: {
        primary: { provider: 'svc-primary', model: 'model-a' },
        compaction: { provider: 'svc-compact', model: 'model-b' },
        subagent: { provider: 'svc-subagent', model: 'model-c' },
        reviewer: { provider: 'svc-reviewer', model: 'model-d' },
      },
    };
    const config = createConfig({
      user: {
        boundary: dir,
        model: modelConfig,
        limits: { contextTokens: 4000, compactThresholdRatio: 0.7, compactRetainRatio: 0.2 },
        reviewer: { enabled: true, maxOutputTokens: 300, maxInputTokens: 16000, timeoutMs: 5000, maxPerRun: 4, maxTotalTokens: 40000 },
      },
    });
    const modelService = createDefaultModelService();
    const resolveRole = (role: 'primary' | 'compaction' | 'memory' | 'subagent' | 'reviewer', gen?: { outputTokensCeiling?: number }) =>
      modelService.resolveRoleProvider(config, role, gen);

    // 1. Primary role + Grant ceiling enforcement.
    const primaryProvider = resolveRole('primary', { outputTokensCeiling: 256 });
    assert.equal(primaryProvider.outputTokens, 256, 'Grant ceiling must cap routed primary outputTokens');
    for await (const _ of primaryProvider.stream({ system: '', messages: [{ role: 'user', text: 'hi' }], tools: [] })) { /* drain */ }
    assert.equal(srvA.requests.length, 1);
    assert.equal(srvA.requests[0].max_tokens, 256);

    // 2. Compaction role routes to server B and logs purpose='compaction', source='summary'.
    const session = createSessionLog({ directory: dir, id: 's-route' });
    await session.append({ kind: 'user', text: 'first '.repeat(1500) });
    await session.append({ kind: 'assistant', text: 'second '.repeat(1500) });
    await session.append({ kind: 'user', text: 'latest question' });
    const sessionCompaction = createSessionCompaction({
      config,
      provider: primaryProvider,
      state: { compaction: null, generation: { provider: primaryProvider, model: modelConfig, options: { outputTokensCeiling: 256 } } },
      session,
      directory: dir,
      id: 's-route',
      resolveRoleProvider: (role, gen) => resolveRole(role, gen),
      reportProgress() {},
    });
    const compactor = sessionCompaction.rebuild(modelConfig, { outputTokensCeiling: 256 });
    assert.ok(compactor !== null);
    await compactor.compactNow();
    assert.equal(srvB.requests.length, 1);
    assert.equal(srvB.requests[0].model, 'model-b');
    assert.equal(srvB.requests[0].max_tokens, 256, 'Grant ceiling must cap routed compaction outputTokens');

    // 3. Reviewer role routes to server D and logs purpose='reviewer'.
    const review = createSessionReview({
      id: 's-route',
      projectRoot: dir,
      config,
      session,
      state: {
        reviewEvidence: undefined,
        generation: { provider: primaryProvider, model: modelConfig, options: {} },
        permission: createPermissionContext('workspace-write', 'policy', DEFAULT_PERMISSION_CONTEXT.capabilities),
        sessionPolicyRules: [],
      },
      workspaceTrusted: true,
      resolveRoleProvider: (role, gen) => resolveRole(role, gen),
    });
    assert.ok(review !== undefined);
    const verdict = await review.recordReview({ tool: 'bash', input: { command: 'ls' }, command: 'ls', policy: 'auto', reason: 'needs review' });
    assert.equal(verdict.decision, 'allow');
    assert.equal(srvD.requests.length, 1);
    assert.equal(srvD.requests[0].model, 'model-d');

    // 4. Subagent role routes to server C and logs purpose='subagent' in child session.
    const kernel = createKernel({ config, policy: createDecisionChain({ mode: 'never' }), session });
    const subagents = createSubagentPlugin({
      config,
      provider: primaryProvider,
      resolveRoleProvider: (role, gen) => resolveRole(role, gen),
      chain: createDecisionChain({ mode: 'never' }),
      prompt: { staticPrefix: 'test' },
      directory: dir,
      sessionId: 's-route',
      plugins: [],
      parentSession: session,
    });
    const disposeSubagents = subagents.setup(kernel);
    const parentRunId = randomUUID();
    const ref = await subagents.start(
      { task: 'check subagent route' },
      { signal: new AbortController().signal, permission: createPermissionContext('read-only', 'disabled', DEFAULT_PERMISSION_CONTEXT.capabilities), runId: parentRunId, executionId: randomUUID(), callId: 'call_1' },
      'human',
    );
    await subagents.waitForResult(ref.subrunId, parentRunId);
    await subagents.close();
    disposeSubagents();
    assert.equal(srvC.requests.length, 1);
    assert.equal(srvC.requests[0].model, 'model-c');
    assert.equal(srvC.requests[0].max_tokens, 256, 'Subagent routed provider must not exceed parent outputTokens ceiling');

    // Verify usage accounting across parent + child session logs.
    const parentEvents = await session.read();
    const childEvents = await createSessionLog({ directory: dir, id: ref.subrunId }).read();
    const parentSummary = summarizeUsage(parentEvents);
    const childSummary = summarizeUsage(childEvents);
    assert.equal(parentSummary.compaction.requests, 1);
    assert.equal(parentSummary.compaction.input, 50);
    assert.equal(parentSummary.reviewer.requests, 1);
    assert.equal(parentSummary.reviewer.input, 20);
    assert.equal(childSummary.subagent.requests, 1);
    assert.equal(childSummary.subagent.input, 30);
    assert.equal(parentEvents.some((e) => e.kind === 'usage' && e.purpose === 'compaction' && e.source === 'summary'), true);
    void kernel;
  } finally {
    if (prevKey === undefined) delete process.env[TEST_KEY_ENV];
    else process.env[TEST_KEY_ENV] = prevKey;
    srvA.server.close();
    srvB.server.close();
    srvC.server.close();
    srvD.server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
