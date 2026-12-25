import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDurableEngine } from '../dist/durable/index.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';

function withTempDb(fn: (dbPath: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-durable-recovery-'));
  const dbPath = join(dir, 'state.sqlite');
  try {
    fn(dbPath);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows NTFS may briefly hold a released WAL handle during test teardown.
    }
  }
}

test('resume recovers pure/idempotent tasks and NEVER replays dispatched external_side_effect tasks', () => {
  withTempDb((dbPath) => {
    // Process 1: submit tasks, start them, simulate crash before completion.
    const db1 = openSqliteDatabase({ path: dbPath });
    const engine1 = createDurableEngine({ db: db1 });

    const pureTask = engine1.submit({
      requestId: 'pure-1',
      sessionId: 's-1',
      kind: 'turn',
      sideEffectClass: 'pure',
      maxAttempts: 3,
      checkpoint: { step: 1 },
    });
    engine1.start(pureTask.taskId);

    const externalDispatched = engine1.submit({
      requestId: 'ext-dispatched',
      sessionId: 's-1',
      kind: 'tool',
      sideEffectClass: 'external_side_effect',
      maxAttempts: 3,
    });
    engine1.start(externalDispatched.taskId);
    engine1.markDispatched(externalDispatched.taskId);

    const externalNotDispatched = engine1.submit({
      requestId: 'ext-not-dispatched',
      sessionId: 's-1',
      kind: 'tool',
      sideEffectClass: 'external_side_effect',
      maxAttempts: 3,
    });
    engine1.start(externalNotDispatched.taskId);

    const exhausted = engine1.submit({
      requestId: 'exhausted',
      sessionId: 's-1',
      kind: 'turn',
      sideEffectClass: 'idempotent',
      maxAttempts: 1,
    });
    engine1.start(exhausted.taskId);

    const waiter = engine1.submit({
      requestId: 'wait-restart',
      sessionId: 's-1',
      kind: 'turn',
    });
    engine1.waitSignal(waiter.taskId, 'approval:restart', 'resume_after_approval');

    engine1.close();
    db1.close();

    // Process 2: reopen database and run resume().
    const db2 = openSqliteDatabase({ path: dbPath });
    const engine2 = createDurableEngine({ db: db2 });

    // Idempotency survives database reopen.
    const retrySubmit = engine2.submit({
      requestId: 'pure-1',
      sessionId: 's-1',
      kind: 'turn',
    });
    assert.equal(retrySubmit.deduplicated, true);
    assert.equal(retrySubmit.taskId, pureTask.taskId);

    const summary = engine2.resume();
    assert.deepEqual(summary.requeuedTaskIds, [pureTask.taskId, externalNotDispatched.taskId]);
    assert.deepEqual(summary.unknownOutcomeTaskIds, [externalDispatched.taskId]);
    assert.deepEqual(summary.failedMaxAttemptTaskIds, [exhausted.taskId]);

    const extRecord = engine2.get(externalDispatched.taskId);
    assert.equal(extRecord?.status, 'failed');
    assert.equal(extRecord?.outcome?.unknown, true);
    assert.equal(extRecord?.outcome?.code, 'tool_outcome_unknown');

    // Waiting signal survives restart and resumes when delivered.
    const delivered = engine2.deliverSignal('approval:restart', { approved: true });
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].status, 'pending');
    assert.deepEqual(delivered[0].signalPayload, { approved: true });

    engine2.close();
    db2.close();
  });
});
