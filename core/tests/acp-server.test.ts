import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTrusted } from '../dist/kernel/workspace-trust.js';
import { createDelegationGrant, delegationPathOf, listDelegationGrants } from '../dist/host/agent-control.js';
import { ACP_MAX_FRAME_BYTES, ACP_PROTOCOL_VERSION, startAcpServer } from '../dist/acp.js';
import { permissionFields } from '../dist/acp/server.js';

test('ACP permission options require no answer payload and approvals reference the reported tool call', () => {
  const question = permissionFields('question-request', 'question');
  assert.deepEqual(question.options.map((option) => option.optionId), ['cancel']);
  assert.equal(question.toolCall.toolCallId, 'question-request');
  const approval = permissionFields('approval-request', 'approval', { callId: 'model-call' });
  assert.equal(approval.toolCall.toolCallId, 'model-call');
  assert.deepEqual(approval.options.map((option) => option.optionId), ['allow_once', 'reject_once']);
});

interface RpcMessage {
  jsonrpc: '2.0';
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

function createLineReader(stream: PassThrough): {
  next(): Promise<RpcMessage>;
  drain(): RpcMessage[];
} {
  let buffer = '';
  const queue: RpcMessage[] = [];
  const waiters: ((msg: RpcMessage) => void)[] = [];

  stream.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    while (true) {
      const idx = buffer.indexOf('\n');
      if (idx === -1) break;
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const parsed = JSON.parse(line) as RpcMessage;
      const waiter = waiters.shift();
      if (waiter) waiter(parsed);
      else queue.push(parsed);
    }
  });

  return {
    next() {
      const existing = queue.shift();
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise<RpcMessage>((resolve) => { waiters.push(resolve); });
    },
    drain() {
      const out = [...queue];
      queue.length = 0;
      return out;
    },
  };
}

async function waitForResponse(reader: ReturnType<typeof createLineReader>, id: string | number): Promise<{
  response: RpcMessage;
  notifications: RpcMessage[];
}> {
  const notifications: RpcMessage[] = [];
  while (true) {
    const msg = await reader.next();
    if (msg.id === id && msg.method === undefined) {
      return { response: msg, notifications };
    }
    notifications.push(msg);
  }
}

test('ACP server handles initialize, session lifecycle, prompt streaming, cancel, and close', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ligule-acp-test-'));
  const prevHome = process.env.LIGULE_HOME;
  const home = await mkdtemp(join(tmpdir(), 'ligule-acp-home-'));
  process.env.LIGULE_HOME = home;
  process.env.LIGULE_TEST_ACP_KEY = 'test-key-value';

  let modelRequests = 0;
  let releaseDelayed: (() => void) | undefined;
  const server = createServer((req, res) => {
    modelRequests += 1;
    let body = '';
    req.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    req.on('end', () => {
      const isDelayed = body.includes('WAIT_FOR_CANCEL');
      const sendCompletion = () => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunk1 = {
          id: `chatcmpl-${modelRequests}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'test-model',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'ACP_OK' }, finish_reason: null }],
        };
        const chunk2 = {
          id: `chatcmpl-${modelRequests}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'test-model',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        };
        res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
        res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      };
      if (isDelayed) {
        const timer = setTimeout(sendCompletion, 10_000);
        releaseDelayed = () => {
          clearTimeout(timer);
          if (!res.writableEnded && !res.destroyed) res.end();
        };
        req.on('close', () => clearTimeout(timer));
      } else {
        sendCompletion();
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseURL = `http://127.0.0.1:${address.port}/v1`;

  await setTrusted(root, true);
  await writeFile(
    join(home, 'config.toml'),
    `[model]\napi = "chat-completions"\nbaseURL = "${baseURL}"\nmodel = "test-model"\napiKeyEnv = "LIGULE_TEST_ACP_KEY"\n`,
    'utf8',
  );

  const input = new PassThrough();
  const output = new PassThrough();
  const reader = createLineReader(output);

  const serverPromise = startAcpServer({
    projectRoot: root,
    version: '0.1.10-test',
    input,
    output,
  });

  try {
    // 1. initialize
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    const init = await waitForResponse(reader, 1);
    assert.equal(init.response.error, undefined);
    assert.equal(init.response.result?.protocolVersion, ACP_PROTOCOL_VERSION);
    assert.equal((init.response.result?.agentCapabilities as Record<string, unknown>)?.approvals, 'deny');

    // 2. session/new
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { projectRoot: root } })}\n`);
    const created = await waitForResponse(reader, 2);
    assert.equal(created.response.error, undefined);
    const sessionId = created.response.result?.sessionId;
    assert.equal(typeof sessionId, 'string');

    // 3. session/prompt with streaming update notifications
    input.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'hello acp' }] },
    })}\n`);
    const prompted = await waitForResponse(reader, 3);
    assert.equal(prompted.response.error, undefined);
    assert.equal(prompted.response.result?.state, 'done');
    assert.equal(prompted.response.result?.stopReason, 'end_turn');
    const textChunk = prompted.notifications.find((n) => {
      if (n.method !== 'session/update') return false;
      const update = n.params?.update as Record<string, unknown> | undefined;
      const content = update?.content as Record<string, unknown> | undefined;
      return update?.sessionUpdate === 'agent_message_chunk' && content?.type === 'text' && typeof content?.text === 'string' && content.text.length > 0;
    });
    assert.ok(textChunk, 'expected real agent_message_chunk with text content from Control model.delta');

    // 4. session/list
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'session/list', params: { projectRoot: root } })}\n`);
    const listed = await waitForResponse(reader, 4);
    assert.equal(listed.response.error, undefined);
    assert.ok(Array.isArray(listed.response.result?.sessions));

    // 5. session/prompt + session/cancel
    input.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 5,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'WAIT_FOR_CANCEL' }] },
    })}\n`);
    // Wait briefly until the delayed request starts so cancel hits an active run
    await new Promise((resolve) => setTimeout(resolve, 150));
    input.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 6,
      method: 'session/cancel',
      params: { sessionId },
    })}\n`);
    const cancelled = await waitForResponse(reader, 6);
    assert.equal(cancelled.response.error, undefined);
    releaseDelayed?.();
    const waitCancelDone = await waitForResponse(reader, 5);
    assert.equal(waitCancelDone.response.result?.stopReason, 'cancelled');

    // 6. unknown method returns -32601
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'session/nope', params: {} })}\n`);
    const unknown = await waitForResponse(reader, 7);
    assert.equal(unknown.response.error?.code, -32601);

    // 7. session/close
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'session/close', params: { sessionId } })}\n`);
    const closed = await waitForResponse(reader, 8);
    assert.equal(closed.response.error, undefined);

    input.end();
    await serverPromise;
  } finally {
    releaseDelayed?.();
    input.end();
    await serverPromise;
    server.close();
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    delete process.env.LIGULE_TEST_ACP_KEY;
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test('ACP server disconnects on malformed JSON and oversized frame', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ligule-acp-err-'));
  const prevHome = process.env.LIGULE_HOME;
  const home = await mkdtemp(join(tmpdir(), 'ligule-acp-err-home-'));
  process.env.LIGULE_HOME = home;
  await setTrusted(root, true);

  try {
    // Malformed JSON
    {
      const input = new PassThrough();
      const output = new PassThrough();
      const reader = createLineReader(output);
      const serverPromise = startAcpServer({ projectRoot: root, version: '0.1.10-test', input, output });
      input.write('{not-json\n');
      const err = await reader.next();
      assert.equal(err.error?.code, -32700);
      await serverPromise;
    }

    // Oversized frame > 1 MiB
    {
      const input = new PassThrough();
      const output = new PassThrough();
      const reader = createLineReader(output);
      const serverPromise = startAcpServer({ projectRoot: root, version: '0.1.10-test', input, output });
      const huge = 'x'.repeat(ACP_MAX_FRAME_BYTES + 16);
      input.write(`${huge}\n`);
      const err = await reader.next();
      assert.equal(err.error?.code, -32600);
      assert.equal(err.error?.message, 'acp_frame_too_large');
      await serverPromise;
    }
  } finally {
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test('ACP server rejects operator=true when grant forbids operator and advertises bidirectional approvals when allowed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ligule-acp-grant-'));
  const home = await mkdtemp(join(tmpdir(), 'ligule-acp-grant-home-'));
  const prevHome = process.env.LIGULE_HOME;
  process.env.LIGULE_HOME = home;
  await setTrusted(root, true);

  try {
    const grantsPath = delegationPathOf();
    const deniedSnap = await createDelegationGrant(grantsPath, {
      name: 'acp-no-op',
      projectRoot: root,
      maxPermissionProfile: 'read-only',
      defaultPermissionProfile: 'read-only',
      maxNetwork: 'disabled',
      defaultNetwork: 'disabled',
      defaultPolicy: 'ask',
      allowedPolicies: ['ask', 'never'],
      allowOperator: false,
      confirmFullAccess: false,
      confirmUnrestrictedNetwork: false,
      expiresAt: null,
    }, (await listDelegationGrants(grantsPath)).version);
    const deniedGrant = deniedSnap.grants[deniedSnap.grants.length - 1]!;

    await assert.rejects(
      () => startAcpServer({ projectRoot: root, version: '0.1.10-test', operator: true, grantId: deniedGrant.id }),
      (err: unknown) => (err as { code?: string }).code === 'agent_control_operator_not_allowed',
    );

    const allowedSnap = await createDelegationGrant(grantsPath, {
      name: 'acp-op',
      projectRoot: root,
      maxPermissionProfile: 'read-only',
      defaultPermissionProfile: 'read-only',
      maxNetwork: 'disabled',
      defaultNetwork: 'disabled',
      defaultPolicy: 'ask',
      allowedPolicies: ['ask', 'never'],
      allowOperator: true,
      confirmFullAccess: false,
      confirmUnrestrictedNetwork: false,
      expiresAt: null,
    }, (await listDelegationGrants(grantsPath)).version);
    const allowedGrant = allowedSnap.grants[allowedSnap.grants.length - 1]!;

    const input = new PassThrough();
    const output = new PassThrough();
    const reader = createLineReader(output);
    const serverPromise = startAcpServer({
      projectRoot: root,
      version: '0.1.10-test',
      operator: true,
      grantId: allowedGrant.id,
      input,
      output,
    });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    const init = await waitForResponse(reader, 1);
    assert.equal((init.response.result?.agentCapabilities as Record<string, unknown>)?.approvals, 'bidirectional');
    input.end();
    await serverPromise;
  } finally {
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});
