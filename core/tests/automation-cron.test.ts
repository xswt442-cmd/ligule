import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDurableEngine } from '../dist/durable/engine.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';
import {
  addAutomation,
  createCronScheduler,
  getAutomation,
  nextCronTime,
  parseCronExpression,
  setAutomationEnabled,
} from '../dist/automation.js';

function createFakeClock(initialMs: number) {
  let current = initialMs;
  return {
    now: () => current,
    setTimer: (_fn: () => void, _delayMs: number) => ({} as ReturnType<typeof setTimeout>),
    clearTimer: (_handle: ReturnType<typeof setTimeout>) => {},
    advanceTo: (ms: number) => { current = ms; },
    advanceBy: (ms: number) => { current += ms; },
  };
}

test('cron parser validates 5-field expressions and computes next UTC ticks', () => {
  const parsed = parseCronExpression('*/15 9-17 * * 1-5');
  assert.equal(parsed.minutes.has(0), true);
  assert.equal(parsed.minutes.has(15), true);
  assert.equal(parsed.minutes.has(7), false);

  assert.throws(() => parseCronExpression('* * *'));
  assert.throws(() => parseCronExpression('61 * * * *'));
  assert.throws(() => parseCronExpression('5-2 * * * *'));

  const base = Date.UTC(2026, 0, 1, 10, 2, 30);
  const next = nextCronTime('*/5 * * * *', base);
  assert.equal(next, Date.UTC(2026, 0, 1, 10, 5, 0));
});

test('durable cron wakes on fake clock, recovers across DB reopen, coalesces missed windows, and fails closed on invalid grant', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-cron-test-'));
  const dbPath = join(dir, 'state.sqlite');
  const startMs = Date.UTC(2026, 0, 1, 12, 0, 0);
  const closers: (() => void)[] = [];

  try {
    // Phase 1: create automation and schedule on DB 1.
    const clock1 = createFakeClock(startMs);
    const db1 = openSqliteDatabase({ path: dbPath });
    closers.push(() => db1.close());
    applyMigrations(db1, CORE_SCHEMA_MIGRATIONS);
    const durable1 = createDurableEngine({ db: db1, clock: clock1, migrate: false });
    closers.push(() => durable1.close());

    const auto = addAutomation(db1, {
      kind: 'cron',
      name: 'every-5-min',
      workspaceIdentity: dir,
      scheduleExpr: '*/5 * * * *',
      grantId: 'grant-valid',
      promptTemplate: 'check status',
      now: startMs,
    });
    assert.equal(auto.nextRunAt, Date.UTC(2026, 0, 1, 12, 5, 0));

    const triggers: number[] = [];
    const scheduler1 = createCronScheduler({
      db: db1,
      durable: durable1,
      validateGrant: (a) => {
        if (a.grantId !== 'grant-valid') throw new Error('grant_revoked');
      },
      onTrigger: ({ scheduledFor }) => {
        triggers.push(scheduledFor);
        return { status: 'succeeded', sessionId: 's-1', runId: 'r-1' };
      },
    });
    closers.push(() => scheduler1.close());
    scheduler1.start();

    // Before due time -> 0 triggers.
    clock1.advanceTo(Date.UTC(2026, 0, 1, 12, 4, 59));
    assert.equal(await scheduler1.runDue(), 0);
    assert.equal(triggers.length, 0);

    // At due time -> 1 trigger, advances to 12:10:00.
    clock1.advanceTo(Date.UTC(2026, 0, 1, 12, 5, 0));
    assert.equal(await scheduler1.runDue(), 1);
    assert.deepEqual(triggers, [Date.UTC(2026, 0, 1, 12, 5, 0)]);
    const afterFirst = getAutomation(db1, auto.id)!;
    assert.equal(afterFirst.lastStatus, 'succeeded');
    assert.equal(afterFirst.nextRunAt, Date.UTC(2026, 0, 1, 12, 10, 0));
    const receipt = db1.prepare(
      'SELECT event_id, session_id, run_id, status FROM automation_deliveries WHERE automation_id = ?',
    ).get(auto.id) as { event_id: string; session_id: string | null; run_id: string | null; status: string } | undefined;
    assert.deepEqual({ ...receipt }, {
      event_id: `cron:${auto.id}:${Date.UTC(2026, 0, 1, 12, 5, 0)}`,
      session_id: 's-1',
      run_id: 'r-1',
      status: 'succeeded',
    });

    await scheduler1.close();
    durable1.close();
    db1.close();
    closers.length = 0;

    // Phase 2: reopen DB after skipping multiple windows (12:22:00) -> must coalesce into ONE trigger and advance to 12:25:00.
    const clock2 = createFakeClock(Date.UTC(2026, 0, 1, 12, 22, 0));
    const db2 = openSqliteDatabase({ path: dbPath });
    closers.push(() => db2.close());
    const durable2 = createDurableEngine({ db: db2, clock: clock2, migrate: false });
    closers.push(() => durable2.close());

    const triggers2: number[] = [];
    const scheduler2 = createCronScheduler({
      db: db2,
      durable: durable2,
      validateGrant: (a) => {
        if (a.grantId !== 'grant-valid') throw new Error('grant_revoked');
      },
      onTrigger: ({ scheduledFor }) => {
        triggers2.push(scheduledFor);
        return { status: 'succeeded' };
      },
    });
    closers.push(() => scheduler2.close());
    scheduler2.start();
    assert.equal(await scheduler2.runDue(), 1);
    assert.deepEqual(triggers2, [Date.UTC(2026, 0, 1, 12, 10, 0)]);
    const afterReopen = getAutomation(db2, auto.id)!;
    assert.equal(afterReopen.nextRunAt, Date.UTC(2026, 0, 1, 12, 25, 0));

    // Phase 3: invalid/revoked grant fails closed without calling onTrigger.
    const badAuto = addAutomation(db2, {
      kind: 'cron',
      name: 'revoked-grant',
      workspaceIdentity: dir,
      scheduleExpr: '*/5 * * * *',
      grantId: 'grant-revoked',
      promptTemplate: 'should fail',
      now: Date.UTC(2026, 0, 1, 12, 22, 0),
    });
    scheduler2.schedule(badAuto.id);
    let badCalled = false;
    const scheduler3 = createCronScheduler({
      db: db2,
      durable: durable2,
      validateGrant: (a) => {
        if (a.grantId === 'grant-revoked') throw new Error('grant_revoked');
      },
      onTrigger: ({ automation }) => {
        if (automation.id === badAuto.id) badCalled = true;
        return { status: 'succeeded' };
      },
    });
    closers.push(() => { void scheduler3.close(); });
    clock2.advanceTo(Date.UTC(2026, 0, 1, 12, 25, 0));
    await scheduler3.runDue();
    assert.equal(badCalled, false);
    assert.equal(getAutomation(db2, badAuto.id)?.lastStatus, 'failed');

    // Phase 4: pre-claimed window ('dispatched') is marked 'unknown' on recovery and NEVER double-dispatched.
    const crashAuto = addAutomation(db2, {
      kind: 'cron',
      name: 'crash-recovery',
      workspaceIdentity: dir,
      scheduleExpr: '*/5 * * * *',
      grantId: 'grant-valid',
      promptTemplate: 'should not double fire',
      now: Date.UTC(2026, 0, 1, 12, 25, 0),
    });
    const crashWindow = crashAuto.nextRunAt!;
    db2.prepare(
      "INSERT INTO automation_deliveries (event_id, automation_id, session_id, run_id, status, created_at) VALUES (?, ?, NULL, NULL, 'dispatched', ?);",
    ).run(`cron:${crashAuto.id}:${crashWindow}`, crashAuto.id, crashWindow);
    let crashCalled = false;
    const scheduler4 = createCronScheduler({
      db: db2,
      durable: durable2,
      validateGrant: () => {},
      onTrigger: ({ automation }) => {
        if (automation.id === crashAuto.id) crashCalled = true;
        return { status: 'succeeded' };
      },
    });
    closers.push(() => { void scheduler4.close(); });
    clock2.advanceTo(crashWindow);
    await scheduler4.runDue();
    assert.equal(crashCalled, false);
    const recovered = db2.prepare(
      'SELECT status FROM automation_deliveries WHERE automation_id = ? AND event_id = ?;',
    ).get(crashAuto.id, `cron:${crashAuto.id}:${crashWindow}`) as { status: string } | undefined;
    assert.equal(recovered?.status, 'unknown');

    // Phase 5: long callback advances nextRunAt past finishedAt, and close() waits for in-flight callback.
    const longAuto = addAutomation(db2, {
      kind: 'cron',
      name: 'long-callback',
      workspaceIdentity: dir,
      scheduleExpr: '*/5 * * * *',
      grantId: 'grant-valid',
      promptTemplate: 'slow run',
      now: Date.UTC(2026, 0, 1, 12, 30, 0),
    });
    let releaseLong!: () => void;
    let longStarted = false;
    let closeReturnedBeforeFinish = false;
    const scheduler5 = createCronScheduler({
      db: db2,
      durable: durable2,
      validateGrant: () => {},
      onTrigger: async ({ automation }) => {
        if (automation.id !== longAuto.id) return { status: 'succeeded' };
        longStarted = true;
        await new Promise<void>((resolve) => { releaseLong = resolve; });
        clock2.advanceTo(Date.UTC(2026, 0, 1, 12, 46, 0));
        return { status: 'succeeded' };
      },
    });
    clock2.advanceTo(longAuto.nextRunAt!);
    const runPromise = scheduler5.runDue();
    while (!longStarted) await new Promise((resolve) => setTimeout(resolve, 5));
    const closePromise = scheduler5.close().then(() => { closeReturnedBeforeFinish = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(closeReturnedBeforeFinish, false);
    releaseLong();
    await Promise.all([runPromise, closePromise]);
    assert.equal(getAutomation(db2, longAuto.id)?.nextRunAt, Date.UTC(2026, 0, 1, 12, 50, 0));

    // Phase 6: revoked grant on an already-dispatched window preserves 'unknown' instead of overwriting with 'failed'.
    const dispatchedRevoked = addAutomation(db2, {
      kind: 'cron',
      name: 'dispatched-then-revoked',
      workspaceIdentity: dir,
      scheduleExpr: '*/5 * * * *',
      grantId: 'grant-revoked',
      promptTemplate: 'was dispatched before revoke',
      now: Date.UTC(2026, 0, 1, 12, 50, 0),
    });
    const drWindow = dispatchedRevoked.nextRunAt!;
    db2.prepare(
      "INSERT INTO automation_deliveries (event_id, automation_id, session_id, run_id, status, created_at) VALUES (?, ?, NULL, NULL, 'dispatched', ?);",
    ).run(`cron:${dispatchedRevoked.id}:${drWindow}`, dispatchedRevoked.id, drWindow);
    const scheduler6 = createCronScheduler({
      db: db2,
      durable: durable2,
      validateGrant: () => { throw new Error('grant_revoked'); },
      onTrigger: () => ({ status: 'succeeded' }),
    });
    closers.push(() => { void scheduler6.close(); });
    clock2.advanceTo(drWindow);
    await scheduler6.runDue();
    const drRow = db2.prepare(
      'SELECT status FROM automation_deliveries WHERE automation_id = ? AND event_id = ?;',
    ).get(dispatchedRevoked.id, `cron:${dispatchedRevoked.id}:${drWindow}`) as { status: string } | undefined;
    assert.equal(drRow?.status, 'unknown');
    assert.equal(getAutomation(db2, dispatchedRevoked.id)?.lastStatus, 'unknown');

    // Phase 7: recovering a window whose delivery row is already 'succeeded' preserves lastStatus='succeeded'.
    const alreadySucceeded = addAutomation(db2, {
      kind: 'cron',
      name: 'already-succeeded-window',
      workspaceIdentity: dir,
      scheduleExpr: '*/5 * * * *',
      grantId: 'grant-valid',
      promptTemplate: 'already done',
      now: Date.UTC(2026, 0, 1, 12, 55, 0),
    });
    const asWindow = alreadySucceeded.nextRunAt!;
    db2.prepare(
      "INSERT INTO automation_deliveries (event_id, automation_id, session_id, run_id, status, created_at) VALUES (?, ?, 's-prev', 'r-prev', 'succeeded', ?);",
    ).run(`cron:${alreadySucceeded.id}:${asWindow}`, alreadySucceeded.id, asWindow);
    const scheduler7 = createCronScheduler({
      db: db2,
      durable: durable2,
      validateGrant: () => {},
      onTrigger: () => { throw new Error('must_not_retrigger'); },
    });
    closers.push(() => { void scheduler7.close(); });
    clock2.advanceTo(asWindow);
    await scheduler7.runDue();
    assert.equal(getAutomation(db2, alreadySucceeded.id)?.lastStatus, 'succeeded');

    // Phase 8: disabling a schedule during onTrigger still records lastRunAt/lastStatus without re-enabling.
    const disabledMidRun = addAutomation(db2, {
      kind: 'cron',
      name: 'disabled-mid-run',
      workspaceIdentity: dir,
      scheduleExpr: '*/5 * * * *',
      grantId: 'grant-valid',
      promptTemplate: 'disable while running',
      now: Date.UTC(2026, 0, 1, 13, 0, 0),
    });
    const dmrWindow = disabledMidRun.nextRunAt!;
    const scheduler8 = createCronScheduler({
      db: db2,
      durable: durable2,
      validateGrant: () => {},
      onTrigger: ({ automation }) => {
        if (automation.id === disabledMidRun.id) {
          setAutomationEnabled(db2, disabledMidRun.id, false, dmrWindow + 1000);
        }
        return { status: 'succeeded' };
      },
    });
    closers.push(() => { void scheduler8.close(); });
    clock2.advanceTo(dmrWindow);
    await scheduler8.runDue();
    const afterDisable = getAutomation(db2, disabledMidRun.id)!;
    assert.equal(afterDisable.enabled, false);
    assert.equal(afterDisable.nextRunAt, null);
    assert.equal(afterDisable.lastStatus, 'succeeded');
    assert.ok(afterDisable.lastRunAt !== null);
  } finally {
    for (const close of closers.reverse()) {
      close();
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
