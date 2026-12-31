import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDaemonServer, loadDaemonUserConfig } from '../dist/daemon/server.js';
import { createDelegationGrant, delegationPathOf, listDelegationGrants } from '../dist/host/agent-control.js';
import { createHost } from '../dist/host/host.js';
import { setTrusted } from '../dist/kernel/workspace-trust.js';

test('P12 B7: loadDaemonUserConfig parses telegramPolling and feishuWebhook from real user TOML and rejects missing required fields', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ligule-p12-im-cfg-'));
  const home = join(dir, 'home');
  await mkdir(join(home, '.ligule'), { recursive: true });
  try {
    await writeFile(
      join(home, '.ligule', 'config.toml'),
      [
        '[im]',
        'telegramTokenEnv = "TG_TOKEN"',
        'feishuEncryptKeyEnv = "FS_ENC"',
        'feishuTokenEnv = "FS_TOKEN"',
        '',
        '[im.allowlist]',
        'allowedChatIds = ["c1"]',
        'allowedSenderIds = ["u1"]',
        '',
        '[im.telegramPolling]',
        'enabled = true',
        'grantId = "g-tg"',
        'intervalMs = 500',
        'apiBaseUrl = "http://127.0.0.1:9999"',
        'allowInsecureLoopback = true',
        '',
        '[im.feishuWebhook]',
        'enabled = true',
        'grantId = "g-fs"',
        'host = "127.0.0.1"',
        'port = 4567',
        'maxBodyBytes = 65536',
        '',
      ].join('\n'),
      'utf8',
    );
    const valid = await loadDaemonUserConfig(home);
    assert.equal(valid.im?.telegramPolling?.enabled, true);
    assert.equal(valid.im?.telegramPolling?.grantId, 'g-tg');
    assert.equal(valid.im?.feishuWebhook?.enabled, true);
    assert.equal(valid.im?.feishuWebhook?.port, 4567);

    // Missing required grantId or tokenEnv must throw daemon_im_config_invalid
    await writeFile(
      join(home, '.ligule', 'config.toml'),
      '[im.telegramPolling]\nenabled = true\n',
      'utf8',
    );
    await assert.rejects(
      () => loadDaemonUserConfig(home),
      (err: unknown) => (err as { code?: string }).code === 'daemon_im_config_invalid',
    );
    await writeFile(
      join(home, '.ligule', 'config.toml'),
      '[im.feishuWebhook]\nenabled = true\ngrantId = "g-fs"\n',
      'utf8',
    );
    await assert.rejects(
      () => loadDaemonUserConfig(home),
      (err: unknown) => (err as { code?: string }).code === 'daemon_im_config_invalid',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P12 B7: Telegram full TOML-to-outbound-reply loop records confirmed im_receipts and retries without advancing offset on error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ligule-p12-tg-e2e-'));
  const ws = join(dir, 'ws');
  const home = join(dir, 'home');
  await Promise.all([mkdir(ws, { recursive: true }), mkdir(join(home, '.ligule'), { recursive: true })]);
  const prevToken = process.env.LIGULE_TEST_P12_TG_TOKEN;
  const prevHome = process.env.LIGULE_HOME;
  process.env.LIGULE_TEST_P12_TG_TOKEN = 'p12-tg-token';
  process.env.LIGULE_HOME = home;
  await setTrusted(ws, true);
  await writeFile(join(ws, 'README.md'), 'hello\n', 'utf8');

  const grantStore = delegationPathOf();
  const created = await createDelegationGrant(grantStore, {
    name: 'p12-tg-e2e',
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

  const sentMessages: { chat_id?: string; text?: string }[] = [];
  const pollOffsets: (string | null)[] = [];
  let pollCalls = 0;
  const tgServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname.endsWith('/getUpdates')) {
      pollCalls += 1;
      pollOffsets.push(url.searchParams.get('offset'));
      if (pollCalls === 1) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (pollCalls === 2) {
        res.end(JSON.stringify({
          ok: true,
          result: [{ update_id: 42, message: { message_id: 420, chat: { id: 'chat-p12' }, from: { id: 'user-p12' }, text: 'ping p12' } }],
        }));
        return;
      }
      res.end(JSON.stringify({ ok: true, result: [] }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (url.pathname.endsWith('/sendMessage')) {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { chat_id?: string; text?: string };
        sentMessages.push(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { message_id: 9001 } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => tgServer.listen(0, '127.0.0.1', resolve));
  const tgPort = (tgServer.address() as { port: number }).port;

  await writeFile(
    join(home, 'config.toml'),
    [
      '[im]',
      'telegramTokenEnv = "LIGULE_TEST_P12_TG_TOKEN"',
      '',
      '[im.allowlist]',
      'allowedChatIds = ["chat-p12"]',
      'allowedSenderIds = ["user-p12"]',
      '',
      '[im.telegramPolling]',
      'enabled = true',
      `grantId = ${JSON.stringify(grantId)}`,
      'intervalMs = 60',
      `apiBaseUrl = ${JSON.stringify(`http://127.0.0.1:${tgPort}`)}`,
      'allowInsecureLoopback = true',
      '',
    ].join('\n'),
    'utf8',
  );
  const cfg = await loadDaemonUserConfig();
  if (cfg.im?.telegramPolling?.apiBaseUrl !== `http://127.0.0.1:${tgPort}`) {
    await new Promise<void>((resolve) => tgServer.close(() => resolve()));
    if (prevToken === undefined) delete process.env.LIGULE_TEST_P12_TG_TOKEN;
    else process.env.LIGULE_TEST_P12_TG_TOKEN = prevToken;
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
    assert.fail(`unexpected apiBaseUrl in cfg: ${JSON.stringify(cfg)}`);
  }

  const provider = {
    name: 'mock',
    model: 'mock',
    withModel() { return this; },
    withGeneration() { return this; },
    async *stream() {
      yield { type: 'text' as const, text: 'P12_TG_REPLY_OK' };
      yield { type: 'finish' as const, reason: 'stop' as const };
    },
  };
  const server = createDaemonServer({
    instanceId: `p12-tg-${process.pid}-${Date.now()}`,
    descriptorPath: join(dir, 'runtime.json'),
    sqlitePath: join(dir, 'state.sqlite'),
    endpoint: process.platform === 'win32' ? undefined : join(dir, 'daemon.sock'),
    im: cfg.im,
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
    const isConfirmed = () => (
      server.sqlite.prepare('SELECT operation_id, status FROM im_receipts;').all() as { operation_id: string; status: string }[]
    ).some((r) => r.operation_id === 'im-reply:tg:chat-p12:420' && r.status === 'confirmed');
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && (sentMessages.length === 0 || !isConfirmed())) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(pollCalls >= 2, `pollCalls=${pollCalls} offsets=${JSON.stringify(pollOffsets)} sent=${JSON.stringify(sentMessages)}`);
    assert.equal(pollOffsets[0], null);
    assert.equal(pollOffsets[1], null, 'failed poll must not advance offset');
    assert.equal(sentMessages.length, 1, 'daemon must reply back to originating Telegram chat');
    assert.equal(sentMessages[0]?.chat_id, 'chat-p12');
    assert.equal(sentMessages[0]?.text, 'P12_TG_REPLY_OK');

    const receipts = server.sqlite.prepare('SELECT operation_id, status FROM im_receipts;').all() as { operation_id: string; status: string }[];
    assert.ok(receipts.some((r) => r.operation_id === 'im-reply:tg:chat-p12:420' && r.status === 'confirmed'));
  } finally {
    await server.stop();
    await new Promise<void>((resolve) => tgServer.close(() => resolve()));
    if (prevToken === undefined) delete process.env.LIGULE_TEST_P12_TG_TOKEN;
    else process.env.LIGULE_TEST_P12_TG_TOKEN = prevToken;
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
  }
});
