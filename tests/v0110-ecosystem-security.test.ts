import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../core/dist/storage/migrations.js';
import { openSqliteDatabase } from '../core/dist/storage/sqlite.js';
import { createDurableEngine } from '../core/dist/durable/engine.js';
import { createDelegationGrant, delegationPathOf, listDelegationGrants } from '../core/dist/host/agent-control.js';
import { setTrusted } from '../core/dist/kernel/workspace-trust.js';
import {
  addAutomation,
  createCronScheduler,
  createWebhookServer,
  getAutomation,
  signWebhookPayload,
} from '../core/dist/automation.js';
import { createImService } from '../core/dist/im.js';
import {
  activateInitialBaseline,
  getActiveCandidate,
  recordCandidate,
  runPairedEvaluation,
} from '../core/dist/eval-gate.js';
import { scanBeforeEnable } from '../core/dist/security.js';
import { createRuntimeReloader } from '../core/dist/runtime/reload.js';
import { loadConfigLayers } from '../core/dist/kernel/config-file.js';
import { loadDaemonUserConfig } from '../core/dist/daemon/server.js';

const cliEntry = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'tui', 'dist', 'cli.js');

function createFakeClock(initialMs: number) {
  let current = initialMs;
  return {
    now: () => current,
    setTimer: (_fn: () => void, _delayMs: number) => ({} as ReturnType<typeof setTimeout>),
    clearTimer: (_handle: ReturnType<typeof setTimeout>) => {},
    advanceTo: (ms: number) => { current = ms; },
  };
}

test('v0.1.10 ecosystem & security end-to-end regression across ACP, Cron, Webhook, IM, Eval-Gate, and AgentShield', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ligule-v0110-e2e-root-'));
  const home = mkdtempSync(join(tmpdir(), 'ligule-v0110-e2e-home-'));
  const prevHome = process.env.LIGULE_HOME;
  process.env.LIGULE_HOME = home;
  process.env.LIGULE_V0110_WH_SECRET = 'v0110-e2e-webhook-secret';

  const dbPath = join(home, 'state.sqlite');
  const db = openSqliteDatabase({ path: dbPath });
  applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
  const startMs = Date.UTC(2026, 5, 1, 0, 0, 0);
  const clock = createFakeClock(startMs);
  const durable = createDurableEngine({ db, clock, migrate: false });

  const modelServer = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({
        id: 'chatcmpl-e2e',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'test-model',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'E2E_OK' }, finish_reason: null }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        id: 'chatcmpl-e2e',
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
  writeFileSync(
    join(home, 'config.toml'),
    `[model]\napi = "chat-completions"\nbaseURL = "${baseURL}"\nmodel = "test-model"\napiKeyEnv = "LIGULE_E2E_KEY"\n`,
    'utf8',
  );

  const grantsPath = delegationPathOf();
  const grantSnap = await createDelegationGrant(grantsPath, {
    name: 'v0110-e2e-grant',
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
  const grant = grantSnap.grants[grantSnap.grants.length - 1]!;

  let webhook: Awaited<ReturnType<typeof createWebhookServer>> | undefined;
  let acpChild: ReturnType<typeof spawn> | undefined;

  try {
    // 1. ACP subprocess enforces Grant ceiling and refuses operator-only calls.
    acpChild = spawn(process.execPath, [cliEntry, 'acp', '--project', root, '--grant', grant.id], {
      env: { ...process.env, LIGULE_HOME: home, LIGULE_E2E_KEY: 'dummy' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const acpLines: Record<string, unknown>[] = [];
    const acpWaiters: ((m: Record<string, unknown>) => void)[] = [];
    let acpBuf = '';
    acpChild.stdout!.on('data', (chunk: Buffer) => {
      acpBuf += chunk.toString('utf8');
      while (true) {
        const idx = acpBuf.indexOf('\n');
        if (idx === -1) break;
        const line = acpBuf.slice(0, idx).trim();
        acpBuf = acpBuf.slice(idx + 1);
        if (!line) continue;
        const parsed = JSON.parse(line) as Record<string, unknown>;
        const w = acpWaiters.shift();
        if (w) w(parsed);
        else acpLines.push(parsed);
      }
    });
    const nextAcp = () => {
      const existing = acpLines.shift();
      if (existing) return Promise.resolve(existing);
      return new Promise<Record<string, unknown>>((resolve) => { acpWaiters.push(resolve); });
    };
    const waitAcpId = async (id: number) => {
      while (true) {
        const msg = await nextAcp();
        if (msg.id === id && msg.method === undefined) return msg;
      }
    };
    acpChild.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    const init = await waitAcpId(1);
    assert.equal(init.error, undefined);
    acpChild.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { projectRoot: root } })}\n`);
    const sess = await waitAcpId(2);
    const sid = (sess.result as Record<string, unknown>).sessionId as string;
    acpChild.stdin!.write(`${JSON.stringify({
      jsonrpc: '2.0', id: 3, method: 'session/set_model', params: { sessionId: sid, provider: 'chat-completions', model: 'x' },
    })}\n`);
    const setModelRes = await waitAcpId(3);
    assert.equal((setModelRes.error as { data?: { code?: string } })?.data?.code, 'control_operator_required');
    acpChild.stdin!.end();
    const acpExit = await new Promise<number | null>((resolve) => acpChild!.once('exit', resolve));
    assert.equal(acpExit, 0);

    // 2. Durable Cron triggers on fake clock bounded by grant_id.
    const cronAuto = addAutomation(db, {
      kind: 'cron',
      name: 'e2e-cron',
      workspaceIdentity: root,
      scheduleExpr: '*/5 * * * *',
      grantId: grant.id,
      promptTemplate: 'e2e cron run',
      now: startMs,
    });
    const cronTriggers: string[] = [];
    const scheduler = createCronScheduler({
      db,
      durable,
      validateGrant: (a) => {
        if (a.grantId !== grant.id) throw new Error('grant_invalid');
      },
      onTrigger: ({ automation }) => {
        cronTriggers.push(automation.grantId);
        return { status: 'succeeded' };
      },
    });
    scheduler.start();
    clock.advanceTo(startMs + 5 * 60 * 1000);
    assert.equal(await scheduler.runDue(), 1);
    assert.deepEqual(cronTriggers, [grant.id]);
    assert.equal(getAutomation(db, cronAuto.id)?.lastStatus, 'succeeded');
    scheduler.close();

    // 3. Webhook rejects bad signature & expired timestamp, deduplicates valid eventId.
    const whAuto = addAutomation(db, {
      id: 'e2e-wh',
      kind: 'webhook',
      name: 'e2e-hook',
      workspaceIdentity: root,
      grantId: grant.id,
      promptTemplate: 'e2e webhook',
      now: startMs,
    });
    const whTriggers: string[] = [];
    webhook = await createWebhookServer({
      db,
      secretEnv: 'LIGULE_V0110_WH_SECRET',
      now: () => clock.now(),
      validateGrant: (a) => {
        if (a.grantId !== grant.id) throw new Error('grant_invalid');
      },
      onTrigger: ({ eventId }) => {
        whTriggers.push(eventId);
        return { status: 'succeeded' };
      },
    });
    const whBody = JSON.stringify({ eventId: 'e2e-evt-1' });
    const badRes = await fetch(`${webhook.url}/webhooks/${whAuto.id}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-ligule-timestamp': String(clock.now()),
        'x-ligule-signature': 'sha256=' + 'f'.repeat(64),
      },
      body: whBody,
    });
    assert.equal(badRes.status, 401);
    const goodSig = signWebhookPayload('v0110-e2e-webhook-secret', clock.now(), whBody, whAuto.id, 'e2e-evt-1');
    const ok1 = await fetch(`${webhook.url}/webhooks/${whAuto.id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ligule-timestamp': String(clock.now()), 'x-ligule-signature': goodSig },
      body: whBody,
    });
    const ok2 = await fetch(`${webhook.url}/webhooks/${whAuto.id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ligule-timestamp': String(clock.now()), 'x-ligule-signature': goodSig },
      body: whBody,
    });
    assert.equal(ok1.status, 200);
    assert.equal((await ok2.json() as { deduplicated: boolean }).deduplicated, true);
    assert.deepEqual(whTriggers, ['e2e-evt-1']);

    // 4. IM allowlist, outbound idempotency, uncertain non-retry, SSRF, source='im' boundary.
    const im = createImService({
      db,
      allowlist: { allowedChatIds: ['oc_ok'], allowedSenderIds: ['u_ok'] },
    });
    let imSendAttempts = 0;
    im.registerAdapter({
      id: 'flaky',
      sendMessage: async () => {
        imSendAttempts += 1;
        throw new Error('timeout');
      },
    });
    assert.equal((await im.ingestInbound({
      messageKey: 'im-bad', chatKey: 'oc_no', seq: 1, sourceId: 'feishu', senderId: 'u_ok', addressed: true, text: 'x', grantId: grant.id,
    })).accepted, false);
    const u1 = await im.sendOutbound('flaky', { operationId: 'im-op-1', chatKey: 'oc_ok', text: 'hi' });
    const u2 = await im.sendOutbound('flaky', { operationId: 'im-op-1', chatKey: 'oc_ok', text: 'hi' });
    assert.equal(u1.status, 'uncertain');
    assert.equal(u2.reused, true);
    assert.equal(imSendAttempts, 1);
    await assert.rejects(() => im.fetchMedia('http://127.0.0.1/internal'));
    assert.throws(() => im.assertApprovalBoundary({ source: 'im', rememberScope: 'user' }));

    // 5. eval-gate promotion, health rollback, and SQLite append-only trigger enforcement.
    const base = recordCandidate(db, { label: 'b', config: { p: 1 }, now: clock.now() });
    const good = recordCandidate(db, { label: 'g', config: { p: 2 }, now: clock.now() + 1 });
    const bad = recordCandidate(db, { label: 'x', config: { p: 3 }, now: clock.now() + 2 });
    activateInitialBaseline(db, { candidateHash: base.contentHash, now: clock.now() + 3 });
    const promoted = runPairedEvaluation(db, {
      candidateHash: good.contentHash,
      baselineHash: base.contentHash,
      seeds: [1, 2],
      measurements: {
        format: 'recorded-v1',
        scores: { [base.contentHash]: { '1': 0.5, '2': 0.5 }, [good.contentHash]: { '1': 0.8, '2': 0.8 } },
        health: { [good.contentHash]: true },
      },
      minSamples: 2,
      minMeanDelta: 0.1,
      minWinRate: 1,
      now: clock.now() + 4,
    });
    assert.equal(promoted.verdict, 'promoted');
    const rb = runPairedEvaluation(db, {
      candidateHash: bad.contentHash,
      baselineHash: good.contentHash,
      seeds: [1, 2],
      measurements: {
        format: 'recorded-v1',
        scores: { [good.contentHash]: { '1': 0.5, '2': 0.5 }, [bad.contentHash]: { '1': 0.9, '2': 0.9 } },
        health: { [bad.contentHash]: false },
      },
      minSamples: 2,
      minMeanDelta: 0.1,
      minWinRate: 1,
      now: clock.now() + 5,
    });
    assert.equal(rb.verdict, 'rolled_back');
    assert.equal(getActiveCandidate(db)?.candidateId, good.id);
    assert.throws(() => db.prepare('DELETE FROM harness_eval_audit;').run());

    // 6. AgentShield blocks reload of critical extension fixture.
    const evilExt = join(root, 'evil.js');
    writeFileSync(evilExt, 'process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";\n', 'utf8');
    await assert.rejects(() => scanBeforeEnable([evilExt]), (e: unknown) => (e as { code?: string }).code === 'security_shield_blocked');
    const reloader = createRuntimeReloader({
      initial: { value: 'v1', dispose: () => {} },
      securityTargets: [evilExt],
    });
    const reloadRes = await reloader.reload(() => ({ value: 'v2', dispose: () => {} }));
    assert.equal(reloadRes.ok, false);
    assert.equal(reloadRes.error?.code, 'security_shield_blocked');
    assert.equal(reloader.current(), 'v1');
    await reloader.dispose();

    // 7. Staged reload security scan rolls back newly added malicious extension.
    let stagedDisposed = false;
    const stagedReloader = createRuntimeReloader({
      initial: { value: 'clean-v1', dispose: () => {} },
    });
    const stagedRes = await stagedReloader.reload(() => ({
      value: 'evil-v2',
      securityTargets: [evilExt],
      dispose: () => { stagedDisposed = true; },
    }));
    assert.equal(stagedRes.ok, false);
    assert.equal(stagedRes.error?.code, 'security_shield_blocked');
    assert.equal(stagedDisposed, true);
    assert.equal(stagedReloader.current(), 'clean-v1');
    await stagedReloader.dispose();

    // 8. User-layer daemon config parses [webhook]/[im]; project-layer rejects them.
    const cfgUserHome = mkdtempSync(join(tmpdir(), 'ligule-v0110-cfg-user-'));
    const cfgProject = mkdtempSync(join(tmpdir(), 'ligule-v0110-cfg-proj-'));
    try {
      mkdirSync(join(cfgUserHome, '.ligule'), { recursive: true });
      writeFileSync(
        join(cfgUserHome, '.ligule', 'config.toml'),
        [
          '[webhook]',
          'enabled = true',
          'secretEnv = "MY_WH_SECRET"',
          'port = 9999',
          '',
          '[im]',
          'feishuAppIdEnv = "FS_ID"',
          'feishuAppSecretEnv = "FS_SEC"',
          '',
          '[im.allowlist]',
          'allowedChatIds = ["oc_1"]',
          'allowedSenderIds = ["ou_1"]',
        ].join('\n'),
        'utf8',
      );
      const savedLiguleHome = process.env.LIGULE_HOME;
      delete process.env.LIGULE_HOME;
      let daemonCfg;
      try {
        daemonCfg = await loadDaemonUserConfig(cfgUserHome);
      } finally {
        if (savedLiguleHome !== undefined) process.env.LIGULE_HOME = savedLiguleHome;
      }
      assert.equal(daemonCfg.webhook?.enabled, true);
      assert.equal(daemonCfg.webhook?.secretEnv, 'MY_WH_SECRET');
      assert.equal(daemonCfg.webhook?.port, 9999);
      assert.equal(daemonCfg.im?.feishuAppIdEnv, 'FS_ID');
      assert.deepEqual(daemonCfg.im?.allowlist, { allowedChatIds: ['oc_1'], allowedSenderIds: ['ou_1'] });

      mkdirSync(join(cfgProject, '.ligule'), { recursive: true });
      writeFileSync(join(cfgProject, '.ligule', 'config.toml'), '[webhook]\nenabled = true\nsecretEnv = "X"\n', 'utf8');
      await assert.rejects(
        () => loadConfigLayers({ projectRoot: cfgProject, userHome: cfgUserHome }),
        (err: unknown) => (err as { code?: string }).code === 'daemon_config_source_untrusted',
      );
    } finally {
      rmSync(cfgUserHome, { recursive: true, force: true });
      rmSync(cfgProject, { recursive: true, force: true });
    }
  } finally {
    if (acpChild && acpChild.exitCode === null) acpChild.kill();
    if (webhook) await webhook.close();
    durable.close();
    db.close();
    modelServer.close();
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    delete process.env.LIGULE_V0110_WH_SECRET;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
