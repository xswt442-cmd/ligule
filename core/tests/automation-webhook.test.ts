import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';
import { addAutomation, createWebhookServer, signWebhookPayload } from '../dist/automation.js';

const SECRET_ENV = 'LIGULE_TEST_WEBHOOK_SECRET';

test('webhook server enforces HMAC-SHA256, timestamp skew, grant validation, and eventId deduplication', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-webhook-test-'));
  const db = openSqliteDatabase({ path: join(dir, 'state.sqlite') });
  applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
  process.env[SECRET_ENV] = 'super-secret-webhook-key';
  let currentNow = Date.UTC(2026, 0, 1, 12, 0, 0);

  const auto = addAutomation(db, {
    id: 'wh-1',
    kind: 'webhook',
    name: 'ci-hook',
    workspaceIdentity: dir,
    grantId: 'grant-ok',
    promptTemplate: 'handle ci event',
    now: currentNow,
  });

  const triggers: string[] = [];
  let grantValid = true;
  const webhook = await createWebhookServer({
    db,
    secretEnv: SECRET_ENV,
    host: '127.0.0.1',
    port: 0,
    maxSkewMs: 300_000,
    now: () => currentNow,
    validateGrant: () => {
      if (!grantValid) throw new Error('grant_revoked');
    },
    onTrigger: ({ eventId }) => {
      triggers.push(eventId);
      return { status: 'succeeded', sessionId: 's-wh', runId: 'r-wh' };
    },
  });

  try {
    assert.equal(webhook.host, '127.0.0.1');
    const url = `${webhook.url}/webhooks/${auto.id}`;
    const body = JSON.stringify({ eventId: 'evt-1', action: 'push' });

    // 1. Missing signature -> 401
    const rMissingSig = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ligule-timestamp': String(currentNow) },
      body,
    });
    assert.equal(rMissingSig.status, 401);
    assert.equal(triggers.length, 0);

    // 2. Wrong signature -> 401
    const rBadSig = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-ligule-timestamp': String(currentNow),
        'x-ligule-signature': 'sha256=' + '0'.repeat(64),
      },
      body,
    });
    assert.equal(rBadSig.status, 401);
    assert.equal(triggers.length, 0);

    // 3. Expired timestamp -> 401
    const oldTs = currentNow - 301_000;
    const rExpired = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-ligule-timestamp': String(oldTs),
        'x-ligule-signature': signWebhookPayload('super-secret-webhook-key', oldTs, body, auto.id, 'evt-1'),
      },
      body,
    });
    assert.equal(rExpired.status, 401);
    assert.equal(triggers.length, 0);

    // 4. Valid signature -> 200, triggers once
    const sig = signWebhookPayload('super-secret-webhook-key', currentNow, body, auto.id, 'evt-1');
    const rOk = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-ligule-timestamp': String(currentNow),
        'x-ligule-signature': sig,
      },
      body,
    });
    assert.equal(rOk.status, 200);
    const okJson = await rOk.json() as { ok: boolean; deduplicated: boolean; eventId: string };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.deduplicated, false);
    assert.equal(okJson.eventId, 'evt-1');
    assert.deepEqual(triggers, ['evt-1']);

    // 4b. Tampering x-ligule-event-id header fails HMAC verification -> 401
    const rTamperedEvent = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-ligule-timestamp': String(currentNow),
        'x-ligule-event-id': 'evt-tampered',
        'x-ligule-signature': sig,
      },
      body,
    });
    assert.equal(rTamperedEvent.status, 401);
    assert.deepEqual(triggers, ['evt-1']);

    // 4c. Cross-endpoint replay against another automationId fails HMAC verification -> 401
    const auto2 = addAutomation(db, {
      id: 'wh-2',
      kind: 'webhook',
      name: 'other-hook',
      workspaceIdentity: dir,
      grantId: 'grant-ok',
      promptTemplate: 'other',
      now: currentNow,
    });
    const rCrossEndpoint = await fetch(`${webhook.url}/webhooks/${auto2.id}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-ligule-timestamp': String(currentNow),
        'x-ligule-signature': sig,
      },
      body,
    });
    assert.equal(rCrossEndpoint.status, 401);

    // 4d. Same eventId signed independently for wh-2 MUST execute separately (composite dedup key).
    const sigWh2 = signWebhookPayload('super-secret-webhook-key', currentNow, body, auto2.id, 'evt-1');
    const rWh2 = await fetch(`${webhook.url}/webhooks/${auto2.id}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-ligule-timestamp': String(currentNow),
        'x-ligule-signature': sigWh2,
      },
      body,
    });
    assert.equal(rWh2.status, 200);
    const wh2Json = await rWh2.json() as { ok: boolean; deduplicated: boolean };
    assert.equal(wh2Json.ok, true);
    assert.equal(wh2Json.deduplicated, false);
    assert.deepEqual(triggers, ['evt-1', 'evt-1']);

    // 4e. Failed delivery duplicate returns HTTP 409 instead of misleading 200 OK.
    const failedBody = JSON.stringify({ eventId: 'evt-failed-prior' });
    db.prepare(
      "INSERT INTO automation_deliveries (event_id, automation_id, session_id, run_id, status, created_at) VALUES (?, ?, NULL, NULL, 'failed', ?);",
    ).run('evt-failed-prior', auto.id, currentNow);
    const sigFailed = signWebhookPayload('super-secret-webhook-key', currentNow, failedBody, auto.id, 'evt-failed-prior');
    const rFailedDup = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-ligule-timestamp': String(currentNow),
        'x-ligule-signature': sigFailed,
      },
      body: failedBody,
    });
    assert.equal(rFailedDup.status, 409);
    const failedDupJson = await rFailedDup.json() as { ok: boolean; deduplicated: boolean; status: string };
    assert.equal(failedDupJson.ok, false);
    assert.equal(failedDupJson.deduplicated, true);
    assert.equal(failedDupJson.status, 'failed');

    // 5. Duplicate eventId -> 200 deduplicated: true, still only 2 triggers (1 for wh-1, 1 for wh-2)
    const rDup = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-ligule-timestamp': String(currentNow),
        'x-ligule-signature': sig,
      },
      body,
    });
    assert.equal(rDup.status, 200);
    const dupJson = await rDup.json() as { ok: boolean; deduplicated: boolean };
    assert.equal(dupJson.deduplicated, true);
    assert.deepEqual(triggers, ['evt-1', 'evt-1']);

    // 6. Revoked grant -> 403 fail-closed
    grantValid = false;
    const body2 = JSON.stringify({ eventId: 'evt-2' });
    const rRevoked = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-ligule-timestamp': String(currentNow),
        'x-ligule-signature': signWebhookPayload('super-secret-webhook-key', currentNow, body2, auto.id, 'evt-2'),
      },
      body: body2,
    });
    assert.equal(rRevoked.status, 403);
    assert.deepEqual(triggers, ['evt-1', 'evt-1']);
  } finally {
    await webhook.close();
    db.close();
    delete process.env[SECRET_ENV];
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
