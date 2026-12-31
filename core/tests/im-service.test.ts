import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';
import { requestNetworkBinaryTarget, resolveTarget } from '../dist/capability/network.js';
import { createImService } from '../dist/im.js';

test('deferred inbound dispatch persists before running and never retries a claimed failure', async () => {
  const db = openSqliteDatabase({ path: ':memory:' });
  applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
  let finish!: () => void;
  const blocked = new Promise<void>(resolve => { finish = resolve; });
  const dispatched: string[] = [];
  const im = createImService({ db, deferredInboundDispatch: true,
    allowlist: { allowedChatIds: ['chat'], allowedSenderIds: ['sender'] },
    onDispatch: async message => {
      dispatched.push(message.messageKey);
      await blocked;
      return { sessionId: 'session', runId: 'run', errorCode: 'run_failed' };
    },
  });
  const message = { messageKey: 'first', chatKey: 'chat', seq: 1, sourceId: 'tg', senderId: 'sender', addressed: true, text: 'body', grantId: 'grant' };
  try {
    assert.equal((await im.ingestInbound(message)).accepted, true);
    assert.equal((db.prepare('SELECT body FROM im_messages WHERE message_key = ?').get('first') as { body: string }).body, 'body');
    finish();
    await im.close();
    const row = db.prepare('SELECT dispatch_state, session_id, run_id, attempts FROM im_messages WHERE message_key = ?').get('first') as Record<string, unknown>;
    assert.equal(row.dispatch_state, 'failed');
    assert.equal(row.session_id, 'session');
    assert.equal(row.run_id, 'run');
    assert.equal(row.attempts, 1);
    im.open();
    assert.equal((await im.ingestInbound(message)).deduplicated, true);
    await im.close();
    assert.deepEqual(dispatched, ['first']);
  } finally { finish(); await im.close(); db.close(); }
});

test('IM service enforces allowlist, inbound dedup, outbound idempotency, uncertain non-retry, SSRF blocking, and source=im boundary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-im-service-'));
  const db = openSqliteDatabase({ path: join(dir, 'state.sqlite') });
  applyMigrations(db, CORE_SCHEMA_MIGRATIONS);

  try {
    const dispatched: { messageKey: string; source: string; grantId: string }[] = [];
    const im = createImService({
      db,
      allowlist: {
        allowedChatIds: ['chat-1'],
        allowedSenderIds: ['user-1'],
      },
      onDispatch: (msg) => {
        dispatched.push({ messageKey: msg.messageKey, source: msg.source, grantId: msg.grantId });
      },
    });

    // 1. Non-allowlisted inbound rejected
    const rejected = await im.ingestInbound({
      messageKey: 'm-unauth',
      chatKey: 'chat-stranger',
      seq: 1,
      sourceId: 'tg',
      senderId: 'user-1',
      addressed: true,
      text: 'hi',
      grantId: 'grant-1',
    });
    assert.equal(rejected.accepted, false);
    assert.equal(rejected.reason, 'not_allowlisted');
    assert.equal(dispatched.length, 0);

    // 2. Allowlisted inbound accepted with source='im'
    const accepted = await im.ingestInbound({
      messageKey: 'm-1',
      chatKey: 'chat-1',
      seq: 1,
      sourceId: 'tg',
      senderId: 'user-1',
      addressed: true,
      text: 'hello',
      grantId: 'grant-1',
    });
    assert.equal(accepted.accepted, true);
    assert.equal(accepted.source, 'im');
    assert.deepEqual(dispatched, [{ messageKey: 'm-1', source: 'im', grantId: 'grant-1' }]);

    // 3. Duplicate messageKey deduplicated
    const dup = await im.ingestInbound({
      messageKey: 'm-1',
      chatKey: 'chat-1',
      seq: 1,
      sourceId: 'tg',
      senderId: 'user-1',
      addressed: true,
      text: 'hello',
      grantId: 'grant-1',
    });
    assert.equal(dup.accepted, false);
    assert.equal(dup.deduplicated, true);
    assert.equal(dispatched.length, 1);

    // 4. Outbound idempotency and conflict detection
    let sendCalls = 0;
    im.registerAdapter({
      id: 'mock-ok',
      sendMessage: async () => {
        sendCalls += 1;
        return { platformRef: `ref-${sendCalls}` };
      },
    });
    const firstReceipt = await im.sendOutbound('mock-ok', {
      operationId: 'op-1',
      chatKey: 'chat-1',
      text: 'reply ok',
    });
    assert.equal(firstReceipt.status, 'confirmed');
    assert.equal(firstReceipt.reused, false);
    assert.equal(firstReceipt.platformRef, 'ref-1');
    assert.equal(sendCalls, 1);

    const replayReceipt = await im.sendOutbound('mock-ok', {
      operationId: 'op-1',
      chatKey: 'chat-1',
      text: 'reply ok',
    });
    assert.equal(replayReceipt.status, 'confirmed');
    assert.equal(replayReceipt.reused, true);
    assert.equal(replayReceipt.platformRef, 'ref-1');
    assert.equal(sendCalls, 1);

    await assert.rejects(
      () => im.sendOutbound('mock-ok', { operationId: 'op-1', chatKey: 'chat-1', text: 'different text' }),
      (err: unknown) => (err as { code?: string }).code === 'im_operation_conflict',
    );
    assert.equal(sendCalls, 1);

    // 5. Timeout / failure marks `uncertain` and NEVER auto-retries
    let failingCalls = 0;
    im.registerAdapter({
      id: 'mock-fail',
      sendMessage: async () => {
        failingCalls += 1;
        throw new Error('network_timeout');
      },
    });
    const uncertainReceipt = await im.sendOutbound('mock-fail', {
      operationId: 'op-fail',
      chatKey: 'chat-1',
      text: 'risky send',
    });
    assert.equal(uncertainReceipt.status, 'uncertain');
    assert.equal(failingCalls, 1);

    const uncertainReplay = await im.sendOutbound('mock-fail', {
      operationId: 'op-fail',
      chatKey: 'chat-1',
      text: 'risky send',
    });
    assert.equal(uncertainReplay.status, 'uncertain');
    assert.equal(uncertainReplay.reused, true);
    assert.equal(failingCalls, 1);

    // 6. SSRF rules block file:, loopback, private, CGNAT, and IPv4-mapped IPv6 URLs
    await assert.rejects(
      () => im.fetchMedia('file:///etc/passwd'),
      (err: unknown) => (err as { code?: string }).code === 'im_media_protocol_blocked',
    );
    await assert.rejects(
      () => im.fetchMedia('http://127.0.0.1/secret'),
      (err: unknown) => (err as { code?: string }).code === 'im_media_ssrf_blocked',
    );
    await assert.rejects(
      () => im.fetchMedia('http://[::ffff:127.0.0.1]/secret'),
      (err: unknown) => (err as { code?: string }).code === 'im_media_ssrf_blocked',
    );
    await assert.rejects(
      () => im.fetchMedia('http://[::ffff:a9fe:a9fe]/latest/meta-data'),
      (err: unknown) => (err as { code?: string }).code === 'im_media_ssrf_blocked',
    );
    await assert.rejects(
      () => im.fetchMedia('http://100.64.0.1/internal'),
      (err: unknown) => (err as { code?: string }).code === 'im_media_ssrf_blocked',
    );
    await assert.rejects(
      () => im.fetchMedia('http://169.254.169.254/latest/meta-data'),
      (err: unknown) => (err as { code?: string }).code === 'im_media_ssrf_blocked',
    );

    // 7. source='im' cannot remember approvals
    assert.throws(
      () => im.assertApprovalBoundary({ source: 'im', rememberScope: 'project' }),
      (err: unknown) => (err as { code?: string }).code === 'policy_memory_trusted_user_required',
    );

    const st = im.status();
    assert.equal(st.allowlistChats, 1);
    assert.equal(st.allowlistSenders, 1);
    assert.equal(st.receiptsByStatus.confirmed, 1);
    assert.equal(st.receiptsByStatus.uncertain, 1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('requestNetworkBinaryTarget preserves non-UTF-8 binary media bytes and IM keeps failed dispatch as pending', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-im-bin-'));
  const db = openSqliteDatabase({ path: join(dir, 'state.sqlite') });
  applyMigrations(db, CORE_SCHEMA_MIGRATIONS);

  const rawPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x80]);
  const mediaServer = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(rawPng);
  });
  await new Promise<void>((resolve) => mediaServer.listen(0, '127.0.0.1', resolve));
  const addr = mediaServer.address();
  assert.ok(addr && typeof addr === 'object');

  try {
    const target = await resolveTarget(`http://127.0.0.1:${addr.port}/sample.png`);
    const response = await requestNetworkBinaryTarget(
      target,
      { method: 'GET', maxBytes: 1024, timeoutMs: 5_000 },
    );
    assert.equal(response.status, 200);
    assert.equal(response.contentType, 'image/png');
    assert.deepEqual(Buffer.from(response.bytes), rawPng);

    const im = createImService({
      db,
      allowlist: { allowedChatIds: ['c-1'], allowedSenderIds: ['u-1'] },
      onDispatch: async () => {
        throw new Error('host_dispatch_boom');
      },
    });

    await assert.rejects(
      () => im.ingestInbound({
        messageKey: 'm-fail-dispatch',
        chatKey: 'c-1',
        seq: 1,
        sourceId: 'feishu',
        senderId: 'u-1',
        addressed: true,
        text: 'trigger failure',
        grantId: 'grant-1',
      }),
      /host_dispatch_boom/,
    );
    const row = db.prepare('SELECT dispatch_state FROM im_messages WHERE message_key = ?').get('m-fail-dispatch') as { dispatch_state: string } | undefined;
    assert.equal(row?.dispatch_state, 'pending');
    assert.equal(im.status().pendingMessages, 1);

    // Cross-adapter operationId reuse must conflict instead of returning another adapter's confirmed receipt.
    im.registerAdapter({ id: 'adapter-a', sendMessage: async () => ({ platformRef: 'ref-a' }) });
    im.registerAdapter({ id: 'adapter-b', sendMessage: async () => ({ platformRef: 'ref-b' }) });
    const recA = await im.sendOutbound('adapter-a', { operationId: 'shared-op', chatKey: 'c-1', text: 'hi' });
    assert.equal(recA.status, 'confirmed');
    assert.equal(recA.platformRef, 'ref-a');
    await assert.rejects(
      () => im.sendOutbound('adapter-b', { operationId: 'shared-op', chatKey: 'c-1', text: 'hi' }),
      (err: unknown) => (err as { code?: string }).code === 'im_operation_conflict',
    );

    // close() rejects new operations and waits for in-flight ingestInbound including final DB write.
    let releaseInFlight!: () => void;
    let startedInFlight = false;
    const drainIm = createImService({
      db,
      allowlist: { allowedChatIds: ['c-1'], allowedSenderIds: ['u-1'] },
      onDispatch: async () => {
        startedInFlight = true;
        await new Promise<void>((resolve) => { releaseInFlight = resolve; });
      },
    });
    const inFlightPromise = drainIm.ingestInbound({
      messageKey: 'm-drain',
      chatKey: 'c-1',
      seq: 2,
      sourceId: 'feishu',
      senderId: 'u-1',
      addressed: true,
      text: 'drain me',
      grantId: 'grant-1',
    });
    while (!startedInFlight) await new Promise((resolve) => setTimeout(resolve, 5));
    let closeFinished = false;
    const closePromise = drainIm.close().then(() => { closeFinished = true; });
    await assert.rejects(
      () => drainIm.ingestInbound({
        messageKey: 'm-after-close',
        chatKey: 'c-1',
        seq: 3,
        sourceId: 'feishu',
        senderId: 'u-1',
        addressed: true,
        text: 'too late',
        grantId: 'grant-1',
      }),
      (err: unknown) => (err as { code?: string }).code === 'im_service_closed',
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(closeFinished, false);
    releaseInFlight();
    await Promise.all([inFlightPromise, closePromise]);
    const drainedRow = db.prepare('SELECT dispatch_state FROM im_messages WHERE message_key = ?').get('m-drain') as { dispatch_state: string } | undefined;
    assert.equal(drainedRow?.dispatch_state, 'dispatched');

    // open() re-enables ingestion on the SAME instance after close().
    drainIm.open();
    startedInFlight = false;
    const reopenPromise = drainIm.ingestInbound({
      messageKey: 'm-reopen',
      chatKey: 'c-1',
      seq: 3,
      sourceId: 'feishu',
      senderId: 'u-1',
      addressed: true,
      text: 'after reopen',
      grantId: 'grant-1',
    });
    while (!startedInFlight) await new Promise((resolve) => setTimeout(resolve, 5));
    releaseInFlight();
    const reopenRes = await reopenPromise;
    assert.equal(reopenRes.accepted, true);
    const reopenedRow = db.prepare('SELECT dispatch_state FROM im_messages WHERE message_key = ?').get('m-reopen') as { dispatch_state: string } | undefined;
    assert.equal(reopenedRow?.dispatch_state, 'dispatched');

    // Re-entrant close() inside onDispatch rejects immediately instead of deadlocking.
    const reentrantIm = createImService({
      db,
      allowlist: { allowedChatIds: ['c-1'], allowedSenderIds: ['u-1'] },
      onDispatch: async () => {
        await reentrantIm.close();
      },
    });
    await assert.rejects(
      () => reentrantIm.ingestInbound({
        messageKey: 'm-reentrant',
        chatKey: 'c-1',
        seq: 5,
        sourceId: 'feishu',
        senderId: 'u-1',
        addressed: true,
        text: 'reentrant close',
        grantId: 'grant-1',
      }),
      (err: unknown) => (err as { code?: string }).code === 'im_close_reentrant_forbidden',
    );
    const reentrantRow = db.prepare('SELECT dispatch_state FROM im_messages WHERE message_key = ?').get('m-reentrant') as { dispatch_state: string } | undefined;
    assert.equal(reentrantRow?.dispatch_state, 'pending');

    // Pending failed messages retry atomically once on redelivery.
    let retryAttempts = 0;
    const retryIm = createImService({
      db,
      allowlist: { allowedChatIds: ['c-1'], allowedSenderIds: ['u-1'] },
      onDispatch: async () => {
        retryAttempts += 1;
        if (retryAttempts === 1) throw new Error('transient_fail');
      },
    });
    await assert.rejects(
      () => retryIm.ingestInbound({
        messageKey: 'm-retry',
        chatKey: 'c-1',
        seq: 4,
        sourceId: 'feishu',
        senderId: 'u-1',
        addressed: true,
        text: 'retry me',
        grantId: 'grant-1',
      }),
      /transient_fail/,
    );
    const afterFirstFail = db.prepare('SELECT dispatch_state FROM im_messages WHERE message_key = ?').get('m-retry') as { dispatch_state: string } | undefined;
    assert.equal(afterFirstFail?.dispatch_state, 'pending');
    const [retryA, retryB] = await Promise.all([
      retryIm.ingestInbound({
        messageKey: 'm-retry',
        chatKey: 'c-1',
        seq: 4,
        sourceId: 'feishu',
        senderId: 'u-1',
        addressed: true,
        text: 'retry me',
        grantId: 'grant-1',
      }),
      retryIm.ingestInbound({
        messageKey: 'm-retry',
        chatKey: 'c-1',
        seq: 4,
        sourceId: 'feishu',
        senderId: 'u-1',
        addressed: true,
        text: 'retry me',
        grantId: 'grant-1',
      }),
    ]);
    assert.equal(retryAttempts, 2);
    assert.equal([retryA, retryB].filter((r) => r.accepted).length, 1);
    assert.equal([retryA, retryB].filter((r) => r.deduplicated).length, 1);
    const afterRetry = db.prepare('SELECT dispatch_state FROM im_messages WHERE message_key = ?').get('m-retry') as { dispatch_state: string } | undefined;
    assert.equal(afterRetry?.dispatch_state, 'dispatched');
  } finally {
    mediaServer.close();
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
