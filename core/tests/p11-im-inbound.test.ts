import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDaemonServer } from '../dist/daemon/index.js';
import { createDelegationGrant, delegationPathOf, listDelegationGrants } from '../dist/host/agent-control.js';
import { createHost } from '../dist/host/host.js';
import { setTrusted } from '../dist/kernel/workspace-trust.js';

test('P11 B7: daemon polls Telegram updates and routes allowed messages into imService with dedup and allowlist enforcement', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ligule-p11-tg-'));
  const ws = join(dir, 'ws');
  await mkdir(ws, { recursive: true });
  const prevToken = process.env.LIGULE_TEST_TG_TOKEN;
  const prevHome = process.env.LIGULE_HOME;
  process.env.LIGULE_TEST_TG_TOKEN = 'test-tg-token';
  process.env.LIGULE_HOME = join(dir, 'home');
  await mkdir(process.env.LIGULE_HOME, { recursive: true });

  await setTrusted(ws, true);
  const grantStore = delegationPathOf();
  const created = await createDelegationGrant(grantStore, {
    name: 'tg-test',
    projectRoot: ws,
    defaultPermissionProfile: 'read-only',
    maxPermissionProfile: 'read-only',
    defaultNetwork: 'unrestricted',
    maxNetwork: 'unrestricted',
    defaultPolicy: 'auto',
    allowedPolicies: ['auto'],
    allowOperator: false,
    confirmFullAccess: false,
    confirmUnrestrictedNetwork: true,
    expiresAt: null,
  }, (await listDelegationGrants(grantStore)).version);
  const grantId = created.grants[0]!.id;

  let pollCount = 0;
  let offset: string | null = null;
  let resolveRelease!: () => void;
  const release = { promise: new Promise<void>(resolve => { resolveRelease = resolve; }), resolve: () => resolveRelease() };
  let runs = 0;
  const tgServer = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url?.includes('/getUpdates')) {
      pollCount += 1;
      offset = new URL(req.url, 'http://localhost').searchParams.get('offset');
      const result = pollCount === 1
        ? [
          { update_id: 10, message: { message_id: 101, chat: { id: 'chat-ok' }, from: { id: 'user-ok' }, text: 'hello tg' } },
          { update_id: 11, message: { message_id: 102, chat: { id: 'chat-ok' }, from: { id: 'user-denied' }, text: 'blocked' } },
        ]
        : [];
      res.end(JSON.stringify({ ok: true, result }));
      return;
    }
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => tgServer.listen(0, '127.0.0.1', resolve));
  const tgPort = (tgServer.address() as { port: number }).port;

  const provider = {
    name: 'mock',
    model: 'mock',
    withModel() { return this; },
    withGeneration() { return this; },
    async *stream() {
      runs++;
      await release.promise;
      yield { type: 'text' as const, text: 'ok' };
      yield { type: 'finish' as const, reason: 'stop' as const };
    },
  };
  const server = createDaemonServer({
    instanceId: `p11-tg-${process.pid}-${Date.now()}`,
    descriptorPath: join(dir, 'runtime.json'),
    sqlitePath: join(dir, 'state.sqlite'),
    endpoint: process.platform === 'win32' ? undefined : join(dir, 'daemon.sock'),
    im: {
      allowlist: { allowedChatIds: ['chat-ok'], allowedSenderIds: ['user-ok'] },
      telegramTokenEnv: 'LIGULE_TEST_TG_TOKEN',
      telegramPolling: {
        enabled: true,
        grantId,
        intervalMs: 50,
        apiBaseUrl: `http://127.0.0.1:${tgPort}`,
        allowInsecureLoopback: true,
      },
    },
    grantHostFactory: (workspaceRoot, container, shared) => createHost({
      config: Object.freeze({
        boundary: workspaceRoot,
        workspaceRoot,
        model: { api: 'messages', baseURL: 'http://127.0.0.1:1', model: 'mock' },
      }),
      provider,
      runtime: container,
      sqlite: shared.sqlite,
      durable: shared.durable,
      permission: shared.permission,
      agentControl: shared.agentControl,
    }),
    hostFactory: (workspaceRoot, container, shared) => createHost({
      config: Object.freeze({
        boundary: workspaceRoot,
        workspaceRoot,
        model: { api: 'messages', baseURL: 'http://127.0.0.1:1', model: 'mock' },
      }),
      provider,
      runtime: container,
      sqlite: shared.sqlite,
      durable: shared.durable,
    }),
  });
  await server.start();
  try {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && (offset !== '12' || runs === 0)) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(offset, '12');
    assert.equal(runs, 1);
    release.resolve();
    while (Date.now() < deadline && server.imService.status().pendingMessages > 0) {
      await new Promise((r) => setTimeout(r, 30));
    }
    const rows = server.sqlite.prepare('SELECT message_key, sender_id, dispatch_state FROM im_messages;').all() as { message_key: string; sender_id: string; dispatch_state: string }[];
    assert.ok(rows.some((r) => r.message_key === 'tg:chat-ok:101' && r.sender_id === 'user-ok' && r.dispatch_state === 'dispatched'));
    assert.ok(server.sqlite.prepare("SELECT 1 FROM im_messages WHERE body = 'hello tg' AND session_id IS NOT NULL AND run_id IS NOT NULL").get());
    assert.equal(rows.some((r) => r.sender_id === 'user-denied'), false, 'non-allowlisted sender must be rejected');
  } finally {
    release.resolve();
    await server.stop();
    await new Promise<void>((resolve) => tgServer.close(() => resolve()));
    if (prevToken === undefined) delete process.env.LIGULE_TEST_TG_TOKEN;
    else process.env.LIGULE_TEST_TG_TOKEN = prevToken;
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
  }
});

test('P11 B7: daemon Feishu webhook enforces signature verification and handles url_verification and inbound messages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ligule-p11-fs-'));
  const ws = join(dir, 'ws');
  await mkdir(ws, { recursive: true });
  const prevEnc = process.env.LIGULE_TEST_FS_ENCRYPT;
  const prevHome = process.env.LIGULE_HOME;
  process.env.LIGULE_TEST_FS_ENCRYPT = 'secret-enc-key';
  process.env.LIGULE_HOME = join(dir, 'home');
  await mkdir(process.env.LIGULE_HOME, { recursive: true });
  await setTrusted(ws, true);
  const grantStore = delegationPathOf();
  const created = await createDelegationGrant(grantStore, {
    name: 'fs-test',
    projectRoot: ws,
    defaultPermissionProfile: 'read-only',
    maxPermissionProfile: 'read-only',
    defaultNetwork: 'unrestricted',
    maxNetwork: 'unrestricted',
    defaultPolicy: 'auto',
    allowedPolicies: ['auto'],
    allowOperator: false,
    confirmFullAccess: false,
    confirmUnrestrictedNetwork: true,
    expiresAt: null,
  }, (await listDelegationGrants(grantStore)).version);
  const fsGrantId = created.grants[0]!.id;

  const sign = (timestamp: string, nonce: string, rawBody: string): string =>
    createHash('sha256').update(timestamp).update(nonce).update('secret-enc-key').update(rawBody).digest('hex');

  const provider = {
    name: 'mock',
    model: 'mock',
    withModel() { return this; },
    withGeneration() { return this; },
    async *stream() { yield { type: 'text' as const, text: 'ok' }; yield { type: 'finish' as const, reason: 'stop' as const }; },
  };
  const port = 0;
  // Find an ephemeral port first so test knows where to POST.
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(port, '127.0.0.1', resolve));
  const fsPort = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  const server = createDaemonServer({
    instanceId: `p11-fs-${process.pid}-${Date.now()}`,
    descriptorPath: join(dir, 'runtime.json'),
    sqlitePath: join(dir, 'state.sqlite'),
    endpoint: process.platform === 'win32' ? undefined : join(dir, 'daemon.sock'),
    im: {
      allowlist: { allowedChatIds: ['oc_ok'], allowedSenderIds: ['ou_ok'] },
      feishuEncryptKeyEnv: 'LIGULE_TEST_FS_ENCRYPT',
      feishuWebhook: {
        enabled: true,
        grantId: fsGrantId,
        host: '127.0.0.1',
        port: fsPort,
      },
    },
    grantHostFactory: (workspaceRoot, container, shared) => createHost({
      config: Object.freeze({
        boundary: workspaceRoot,
        workspaceRoot,
        model: { api: 'messages', baseURL: 'http://127.0.0.1:1', model: 'mock' },
      }),
      provider,
      runtime: container,
      sqlite: shared.sqlite,
      durable: shared.durable,
      permission: shared.permission,
      agentControl: shared.agentControl,
    }),
    hostFactory: (workspaceRoot, container, shared) => createHost({
      config: Object.freeze({
        boundary: workspaceRoot,
        workspaceRoot,
        model: { api: 'messages', baseURL: 'http://127.0.0.1:1', model: 'mock' },
      }),
      provider,
      runtime: container,
      sqlite: shared.sqlite,
      durable: shared.durable,
    }),
  });
  await server.start();
  try {
    const url = `http://127.0.0.1:${fsPort}/`;
    const challengeBody = JSON.stringify({ type: 'url_verification', challenge: 'abc-123' });

    const encrypt = (json: string) => {
      const iv = randomBytes(16);
      const cipher = createCipheriv('aes-256-cbc', createHash('sha256').update('secret-enc-key').digest(), iv);
      return JSON.stringify({ encrypt: Buffer.concat([iv, cipher.update(json), cipher.final()]).toString('base64') });
    };
    const post = (body: string, signed = false) => fetch(url, {
      method: 'POST', body,
      headers: signed ? {
        'x-lark-request-timestamp': '1700000000',
        'x-lark-request-nonce': 'n1',
        'x-lark-signature': sign('1700000000', 'n1', body),
      } : {},
    });
    for (const response of [await post(challengeBody), await post(encrypt(challengeBody)), await post(encrypt(challengeBody), true)]) {
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { challenge: 'abc-123' });
    }

    // Valid signed url_verification MUST return challenge
    const okRes = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-lark-request-timestamp': '1700000000',
        'x-lark-request-nonce': 'n1',
        'x-lark-signature': sign('1700000000', 'n1', challengeBody),
      },
      body: challengeBody,
    });
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), { challenge: 'abc-123' });

    // Valid signed im.message.receive_v1 from allowlisted sender is ingested into im_messages
    const msgBody = JSON.stringify({
      header: { event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_id: { open_id: 'ou_ok' } },
        message: { message_id: 'om_1', chat_id: 'oc_ok', message_type: 'text', content: JSON.stringify({ text: 'hi feishu' }) },
      },
    });
    const encrypted = encrypt(msgBody.replace('om_1', 'om_2'));
    assert.equal((await post(encrypted)).status, 401);
    assert.equal((await post(msgBody)).status, 401);
    assert.equal(server.sqlite.prepare('SELECT 1 FROM im_messages').get(), undefined);
    assert.equal((await post(encrypted, true)).status, 200);
    const msgRes = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-lark-request-timestamp': '1700000001',
        'x-lark-request-nonce': 'n2',
        'x-lark-signature': sign('1700000001', 'n2', msgBody),
      },
      body: msgBody,
    });
    assert.equal(msgRes.status, 200, await msgRes.clone().text());
    const rows = server.sqlite.prepare('SELECT message_key, sender_id FROM im_messages;').all() as { message_key: string; sender_id: string }[];
    assert.ok(rows.some((r) => r.message_key === 'feishu:om_1' && r.sender_id === 'ou_ok'), 'signed Feishu message must be ingested');
    assert.ok(rows.some((r) => r.message_key === 'feishu:om_2' && r.sender_id === 'ou_ok'));
  } finally {
    await server.stop();
    if (prevEnc === undefined) delete process.env.LIGULE_TEST_FS_ENCRYPT;
    else process.env.LIGULE_TEST_FS_ENCRYPT = prevEnc;
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
  }
});
