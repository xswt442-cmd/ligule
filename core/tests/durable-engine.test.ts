import assert from 'node:assert/strict';
import test from 'node:test';
import { createDurableEngine, type DurableClock } from '../dist/durable/index.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';

function createFakeClock(start = 1_000): {
  clock: DurableClock;
  advance(ms: number): void;
  activeTimers(): number;
} {
  let now = start;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();

  return {
    clock: {
      now: () => now,
      setTimer(fn, delayMs) {
        const id = nextId;
        nextId += 1;
        timers.set(id, { at: now + Math.max(0, delayMs), fn });
        return id;
      },
      clearTimer(handle) {
        timers.delete(handle as number);
      },
    },
    advance(ms) {
      now += ms;
      while (true) {
        const due = [...timers.entries()]
          .filter(([, entry]) => entry.at <= now)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        due[1].fn();
      }
    },
    activeTimers: () => timers.size,
  };
}

test('durable submit is idempotent and commitPhase rolls back on error', () => {
  const db = openSqliteDatabase({ path: ':memory:' });
  const engine = createDurableEngine({ db });

  const first = engine.submit({
    requestId: 'req-1',
    sessionId: 's-1',
    kind: 'turn',
    checkpoint: { step: 0 },
  });
  const duplicate = engine.submit({
    requestId: 'req-1',
    sessionId: 's-1',
    kind: 'turn',
    checkpoint: { step: 99 },
  });

  assert.equal(first.deduplicated, false);
  assert.equal(duplicate.deduplicated, true);
  assert.equal(duplicate.taskId, first.taskId);
  assert.deepEqual(engine.get(first.taskId)?.checkpoint, { step: 0 });

  // Cross-session requestId collision must fail instead of leaking another session's task.
  assert.throws(
    () => engine.submit({ requestId: 'req-1', sessionId: 'other-session', kind: 'turn' }),
    /durable_request_session_mismatch/,
  );

  assert.throws(() => {
    engine.commitPhase(first.taskId, { phase: 'broken', checkpoint: { step: 2 } }, () => {
      throw new Error('tx-fail');
    });
  }, /tx-fail/);
  assert.equal(engine.get(first.taskId)?.phase, 'init');
  assert.deepEqual(engine.get(first.taskId)?.checkpoint, { step: 0 });

  engine.close();
  db.close();
});

test('durable sleepUntil and waitSignal work with injectable clock and no timer leaks', () => {
  const fake = createFakeClock(10_000);
  const woken: string[] = [];
  const db = openSqliteDatabase({ path: ':memory:' });
  const engine = createDurableEngine({
    db,
    clock: fake.clock,
    onWake(tasks) {
      woken.push(...tasks.map((t) => `${t.id}:${t.phase}`));
    },
  });

  const sleeper = engine.submit({ requestId: 'sleep-1', sessionId: 's-1', kind: 'sleep' });
  engine.sleepUntil(sleeper.taskId, 10_500, 'after_sleep', { note: 'nap' });
  assert.equal(fake.activeTimers(), 1);

  fake.advance(499);
  assert.equal(engine.get(sleeper.taskId)?.status, 'sleeping');
  fake.advance(1);
  assert.equal(engine.get(sleeper.taskId)?.status, 'pending');
  assert.deepEqual(woken, [`${sleeper.taskId}:after_sleep`]);
  assert.equal(fake.activeTimers(), 0);

  // Signal wait with timeout.
  const waiter = engine.submit({ requestId: 'wait-1', sessionId: 's-1', kind: 'turn' });
  engine.waitSignal(waiter.taskId, 'approval:1', 'post_approval', { timeoutAt: 11_000 });
  assert.equal(fake.activeTimers(), 1);
  fake.advance(500);
  const afterTimeout = engine.get(waiter.taskId);
  assert.equal(afterTimeout?.status, 'pending');
  assert.deepEqual(afterTimeout?.signalPayload, { timedOut: true });
  assert.equal(fake.activeTimers(), 0);

  // Signal delivery clears wait cleanly.
  const waiter2 = engine.submit({ requestId: 'wait-2', sessionId: 's-1', kind: 'turn' });
  engine.waitSignal(waiter2.taskId, 'approval:2', 'post_approval', { timeoutAt: 15_000 });
  const delivered = engine.deliverSignal('approval:2', { approved: true, source: 'human' });
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].status, 'pending');
  assert.deepEqual(delivered[0].signalPayload, { approved: true, source: 'human' });
  assert.equal(fake.activeTimers(), 0);

  engine.close();
  db.close();
});

test('durable abort cascades to all non-terminal child tasks', () => {
  const db = openSqliteDatabase({ path: ':memory:' });
  const engine = createDurableEngine({ db });

  const parent = engine.submit({ requestId: 'p-1', sessionId: 's-1', kind: 'turn' });
  const child1 = engine.submit({ requestId: 'c-1', sessionId: 's-1', kind: 'subrun', parentTaskId: parent.taskId });
  const child2 = engine.submit({ requestId: 'c-2', sessionId: 's-1', kind: 'subrun', parentTaskId: parent.taskId });
  const grandchild = engine.submit({ requestId: 'gc-1', sessionId: 's-1', kind: 'tool', parentTaskId: child1.taskId });
  engine.complete(child2.taskId, { value: 'already-done' });

  const terminated = engine.abort(parent.taskId, 'user_cancel');
  assert.equal(terminated.length, 3);
  assert.equal(engine.get(parent.taskId)?.status, 'aborted');
  assert.equal(engine.get(child1.taskId)?.status, 'aborted');
  assert.equal(engine.get(grandchild.taskId)?.status, 'aborted');
  assert.equal(engine.get(child2.taskId)?.status, 'completed');

  engine.close();
  db.close();
});
