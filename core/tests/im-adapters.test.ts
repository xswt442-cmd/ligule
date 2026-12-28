import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';
import { createFeishuAdapter, createImService, createTelegramAdapter, parseTelegramApprovalCallback } from '../dist/im.js';

test('Telegram and Feishu adapters send over loopback HTTP and verify signatures; non-loopback HTTP rejected', async () => {
  assert.throws(
    () => createTelegramAdapter({ tokenEnv: 'TG_TOK', apiBaseUrl: 'http://api.telegram.org' }),
    (err: unknown) => (err as { code?: string }).code === 'im_adapter_insecure_url',
  );
  assert.throws(
    () => createFeishuAdapter({ tokenEnv: 'FS_TOK', apiBaseUrl: 'http://open.feishu.cn' }),
    (err: unknown) => (err as { code?: string }).code === 'im_adapter_insecure_url',
  );

  let telegramCalls = 0;
  let feishuCalls = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    req.on('end', () => {
      if (req.url?.includes('/sendMessage')) {
        telegramCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { message_id: 42 } }));
        return;
      }
      if (req.url?.includes('/getUpdates')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: [{ update_id: 1 }] }));
        return;
      }
      if (req.url?.includes('/answerCallbackQuery')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: true }));
        return;
      }
      if (req.url?.includes('/open-apis/im/v1/messages')) {
        feishuCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { message_id: 'om_123' } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  process.env.LIGULE_TEST_TG_TOKEN = 'tg-test-secret';
  process.env.LIGULE_TEST_FS_TOKEN = 'fs-test-secret';
  process.env.LIGULE_TEST_FS_ENC = 'fs-encrypt-key';

  const dir = mkdtempSync(join(tmpdir(), 'ligule-im-adapters-'));
  const db = openSqliteDatabase({ path: join(dir, 'state.sqlite') });
  applyMigrations(db, CORE_SCHEMA_MIGRATIONS);

  try {
    const tg = createTelegramAdapter({
      tokenEnv: 'LIGULE_TEST_TG_TOKEN',
      apiBaseUrl: baseUrl,
      allowInsecureLoopback: true,
    });
    const fsAdapter = createFeishuAdapter({
      tokenEnv: 'LIGULE_TEST_FS_TOKEN',
      encryptKeyEnv: 'LIGULE_TEST_FS_ENC',
      apiBaseUrl: baseUrl,
      allowInsecureLoopback: true,
    });

    const im = createImService({ db });
    im.registerAdapter(tg);
    im.registerAdapter(fsAdapter);

    const tgReceipt = await im.sendOutbound('telegram', { operationId: 'tg-op-1', chatKey: '100', text: 'hello tg' });
    assert.equal(tgReceipt.status, 'confirmed');
    assert.equal(tgReceipt.platformRef, '42');
    assert.equal(telegramCalls, 1);

    const updates = await tg.pollUpdates();
    assert.equal(updates.length, 1);
    const cb = parseTelegramApprovalCallback({
      callback_query: { id: 'cb-1', data: 'allow:req-9', from: { id: 77 }, message: { chat: { id: 100 } } },
    });
    assert.deepEqual(cb, { callbackQueryId: 'cb-1', chatKey: '100', senderId: '77', requestId: 'req-9', decision: 'allow', source: 'im' });
    await tg.answerCallbackQuery('cb-1', 'ok');

    const fsReceipt = await im.sendOutbound('feishu', { operationId: 'fs-op-1', chatKey: 'oc_1', text: 'hello fs' });
    assert.equal(fsReceipt.status, 'confirmed');
    assert.equal(fsReceipt.platformRef, 'om_123');
    assert.equal(feishuCalls, 1);
    const cardRes = await fsAdapter.sendCard({ operationId: 'fs-card-1', chatKey: 'oc_1' }, { header: { title: { content: 'Approval' } } });
    assert.equal(cardRes.platformRef, 'om_123');

    const rawBody = '{"event":"ok"}';
    const goodSig = createHash('sha256').update('1700000000').update('n1').update('fs-encrypt-key').update(rawBody).digest('hex');
    assert.equal(fsAdapter.verifyEventSignature('1700000000', 'n1', rawBody, goodSig), true);
    assert.equal(fsAdapter.verifyEventSignature('1700000000', 'n1', rawBody, '0'.repeat(64)), false);
  } finally {
    server.close();
    db.close();
    delete process.env.LIGULE_TEST_TG_TOKEN;
    delete process.env.LIGULE_TEST_FS_TOKEN;
    delete process.env.LIGULE_TEST_FS_ENC;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Telegram answerCallbackQuery rejects ok:false and Feishu exchanges and caches appId/appSecret token', async () => {
  let tokenExchanges = 0;
  let feishuSends = 0;
  const authHeaders: string[] = [];
  const requestedUrls: string[] = [];
  let failAuthOnce = false;

  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url?.includes('/answerCallbackQuery')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, description: 'query expired' }));
        return;
      }
      if (req.url?.includes('/open-apis/auth/v3/tenant_access_token/internal')) {
        tokenExchanges += 1;
        if (failAuthOnce) {
          failAuthOnce = false;
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 503 }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 0, tenant_access_token: `cached-tok-${tokenExchanges}`, expire: 3600 }));
        return;
      }
      if (req.url?.includes('/open-apis/im/v1/messages')) {
        feishuSends += 1;
        requestedUrls.push(req.url);
        authHeaders.push(String(req.headers.authorization ?? ''));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { message_id: `om_${feishuSends}` } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  process.env.LIGULE_TEST_TG_TOK2 = 'tg-tok';
  process.env.LIGULE_TEST_FS_APP_ID = 'cli_test';
  process.env.LIGULE_TEST_FS_APP_SECRET = 'sec_test';

  try {
    const tg = createTelegramAdapter({
      tokenEnv: 'LIGULE_TEST_TG_TOK2',
      apiBaseUrl: baseUrl,
      allowInsecureLoopback: true,
    });
    await assert.rejects(
      () => tg.answerCallbackQuery('cb-expired', 'too late'),
      (err: unknown) => (err as { code?: string }).code === 'im_telegram_callback_rejected',
    );

    const fsAdapter = createFeishuAdapter({
      appIdEnv: 'LIGULE_TEST_FS_APP_ID',
      appSecretEnv: 'LIGULE_TEST_FS_APP_SECRET',
      apiBaseUrl: baseUrl,
      allowInsecureLoopback: true,
    });
    const r1 = await fsAdapter.sendMessage({ operationId: 'op-a', chatKey: 'oc_1', text: 'first' });
    const r2 = await fsAdapter.sendMessage({ operationId: 'op-b', chatKey: 'oc_1', text: 'second', replyToMessageKey: 'om_orig' });
    const r3 = await fsAdapter.sendCard({ operationId: 'op-c', chatKey: 'oc_1', replyToMessageKey: 'om_orig_card' }, { header: { title: { content: 'Reply' } } });
    assert.equal(r1.platformRef, 'om_1');
    assert.equal(r2.platformRef, 'om_2');
    assert.equal(r3.platformRef, 'om_3');
    assert.equal(tokenExchanges, 1);
    assert.deepEqual(authHeaders, ['Bearer cached-tok-1', 'Bearer cached-tok-1', 'Bearer cached-tok-1']);
    assert.ok(requestedUrls[1]?.includes('/messages/om_orig/reply'));
    assert.ok(requestedUrls[2]?.includes('/messages/om_orig_card/reply'));

    // Pre-send Feishu auth 503 clears uncertain receipt so retry with same operationId succeeds.
    const authDir = mkdtempSync(join(tmpdir(), 'ligule-im-feishu-auth-'));
    const authDb = openSqliteDatabase({ path: join(authDir, 'state.sqlite') });
    applyMigrations(authDb, CORE_SCHEMA_MIGRATIONS);
    try {
      const freshFs = createFeishuAdapter({
        appIdEnv: 'LIGULE_TEST_FS_APP_ID',
        appSecretEnv: 'LIGULE_TEST_FS_APP_SECRET',
        apiBaseUrl: baseUrl,
        allowInsecureLoopback: true,
      });
      const authIm = createImService({ db: authDb });
      authIm.registerAdapter(freshFs);
      failAuthOnce = true;
      await assert.rejects(
        () => authIm.sendOutbound('feishu', { operationId: 'op-auth-retry', chatKey: 'oc_1', text: 'retryable' }),
        (err: unknown) => (err as { code?: string }).code === 'im_feishu_auth_failed',
      );
      const retryReceipt = await authIm.sendOutbound('feishu', { operationId: 'op-auth-retry', chatKey: 'oc_1', text: 'retryable' });
      assert.equal(retryReceipt.status, 'confirmed');
      assert.equal(retryReceipt.reused, false);
    } finally {
      authDb.close();
      rmSync(authDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  } finally {
    server.close();
    delete process.env.LIGULE_TEST_TG_TOK2;
    delete process.env.LIGULE_TEST_FS_APP_ID;
    delete process.env.LIGULE_TEST_FS_APP_SECRET;
  }
});
