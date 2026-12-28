import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createDelegationGrant, delegationPathOf, listDelegationGrants } from '../../core/dist/host/agent-control.js';
import { setTrusted } from '@ligule/core/kernel/workspace-trust.js';

const cliEntry = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');

interface RpcMsg {
  jsonrpc: '2.0';
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

function attachLineReader(stream: NodeJS.ReadableStream) {
  let buffer = '';
  let closedError: Error | undefined;
  const queue: RpcMsg[] = [];
  const waiters: { resolve(msg: RpcMsg): void; reject(err: Error): void }[] = [];

  const failAll = (err: Error) => {
    if (closedError !== undefined) return;
    closedError = err;
    while (waiters.length > 0) {
      waiters.shift()!.reject(err);
    }
  };

  stream.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    while (true) {
      const idx = buffer.indexOf('\n');
      if (idx === -1) break;
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const parsed = JSON.parse(line) as RpcMsg;
      const w = waiters.shift();
      if (w) w.resolve(parsed);
      else queue.push(parsed);
    }
  });
  stream.once('end', () => failAll(new Error('ACP stdout ended before expected RPC response')));
  stream.once('close', () => failAll(new Error('ACP stdout closed before expected RPC response')));
  stream.once('error', (err: Error) => failAll(err));

  return {
    next(): Promise<RpcMsg> {
      const existing = queue.shift();
      if (existing !== undefined) return Promise.resolve(existing);
      if (closedError !== undefined) return Promise.reject(closedError);
      return new Promise<RpcMsg>((resolve, reject) => { waiters.push({ resolve, reject }); });
    },
    async waitFor(id: number | string, timeoutMs = 15_000): Promise<{ response: RpcMsg; notifications: RpcMsg[] }> {
      const notifications: RpcMsg[] = [];
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for ACP RPC response id=${id}`)), timeoutMs);
      });
      try {
        while (true) {
          const msg = await Promise.race([this.next(), timeoutPromise]);
          if (msg.id === id && msg.method === undefined) return { response: msg, notifications };
          notifications.push(msg);
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  };
}

test('ligule acp CLI spawns over stdio, enforces grant ceiling, denies approvals without --operator, and exits cleanly on EOF', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ligule-cli-acp-root-'));
  const home = await mkdtemp(join(tmpdir(), 'ligule-cli-acp-home-'));
  const prevHome = process.env.LIGULE_HOME;
  process.env.LIGULE_HOME = home;

  const modelServer = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({
        id: 'chatcmpl-cli-1',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'test-model',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'CLI_ACP_DONE' }, finish_reason: null }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        id: 'chatcmpl-cli-1',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'test-model',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise<void>((resolve) => modelServer.listen(0, '127.0.0.1', resolve));
  const addr = modelServer.address();
  assert.ok(addr && typeof addr === 'object');
  const baseURL = `http://127.0.0.1:${addr.port}/v1`;

  await setTrusted(root, true);
  await writeFile(
    join(home, 'config.toml'),
    `[model]\napi = "chat-completions"\nbaseURL = "${baseURL}"\nmodel = "test-model"\napiKeyEnv = "LIGULE_CLI_ACP_KEY"\n`,
    'utf8',
  );

  // Create a read-only grant without allowOperator to verify grant ceiling enforcement.
  const grantsPath = delegationPathOf();
  const grantSnapshot = await createDelegationGrant(grantsPath, {
    name: 'acp-cli-test',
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
  const grant = grantSnapshot.grants[grantSnapshot.grants.length - 1]!;

  const child = spawn(
    process.execPath,
    [cliEntry, 'acp', '--project', root, '--grant', grant.id],
    {
      env: { ...process.env, LIGULE_HOME: home, LIGULE_CLI_ACP_KEY: 'dummy-key' },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const reader = attachLineReader(child.stdout);

  try {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    const init = await reader.waitFor(1);
    assert.equal(init.response.error, undefined);
    assert.equal((init.response.result?.agentCapabilities as Record<string, unknown>)?.approvals, 'deny');

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { projectRoot: root } })}\n`);
    const created = await reader.waitFor(2);
    assert.equal(created.response.error, undefined);
    const sessionId = created.response.result?.sessionId as string;
    assert.equal(typeof sessionId, 'string');

    // Attempt to elevate model/settings without --operator -> must fail with control_operator_required.
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/set_model',
      params: { sessionId, provider: 'chat-completions', model: 'other-model' },
    })}\n`);
    const denied = await reader.waitFor(3);
    assert.ok(denied.response.error !== undefined);
    assert.equal(denied.response.error?.data?.code, 'control_operator_required');

    // Normal prompt works and streams session/update notifications.
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'hi' }] },
    })}\n`);
    const prompted = await reader.waitFor(4);
    assert.equal(prompted.response.error, undefined);
    assert.equal(prompted.response.result?.state, 'done');
    assert.ok(prompted.notifications.some((n) => n.method === 'session/update'));

    // Close stdin -> child exits cleanly with code 0.
    child.stdin.end();
    const exitCode = await new Promise<number | null>((resolve) => {
      child.once('exit', (code) => resolve(code));
    });
    assert.equal(exitCode, 0, `stderr was: ${stderr}`);
  } finally {
    if (child.exitCode === null) child.kill();
    modelServer.close();
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});
