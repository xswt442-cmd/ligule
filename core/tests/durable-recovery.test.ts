import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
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

test('resume recovers pure/idempotent tasks and NEVER replays dispatched external_side_effect tasks after hard child-process exit', () => {
  withTempDb((dbPath) => {
    const sqliteModule = pathToFileURL(resolve(import.meta.dirname, '..', 'dist', 'storage', 'sqlite.js')).href;
    const durableModule = pathToFileURL(resolve(import.meta.dirname, '..', 'dist', 'durable', 'index.js')).href;

    // Child process writes durable tasks, marks external tool dispatched, and hard-exits without closing DB.
    const crashScript = `
      import { openSqliteDatabase } from ${JSON.stringify(sqliteModule)};
      import { createDurableEngine } from ${JSON.stringify(durableModule)};
      const db = openSqliteDatabase({ path: process.argv[1] });
      const engine = createDurableEngine({ db });

      const pureTask = engine.submit({
        requestId: 'pure-1',
        sessionId: 's-1',
        kind: 'turn',
        sideEffectClass: 'pure',
        maxAttempts: 3,
        checkpoint: { step: 1 },
      });
      engine.start(pureTask.taskId);

      const externalDispatched = engine.submit({
        requestId: 'ext-dispatched',
        sessionId: 's-1',
        kind: 'tool',
        sideEffectClass: 'external_side_effect',
        maxAttempts: 3,
      });
      engine.start(externalDispatched.taskId);
      engine.markDispatched(externalDispatched.taskId);

      const externalNotDispatched = engine.submit({
        requestId: 'ext-not-dispatched',
        sessionId: 's-1',
        kind: 'tool',
        sideEffectClass: 'external_side_effect',
        maxAttempts: 3,
      });
      engine.start(externalNotDispatched.taskId);

      const exhausted = engine.submit({
        requestId: 'exhausted',
        sessionId: 's-1',
        kind: 'turn',
        sideEffectClass: 'idempotent',
        maxAttempts: 1,
      });
      engine.start(exhausted.taskId);

      const waiter = engine.submit({
        requestId: 'wait-restart',
        sessionId: 's-1',
        kind: 'turn',
      });
      engine.waitSignal(waiter.taskId, 'approval:restart', 'resume_after_approval');

      console.log(JSON.stringify({
        pureId: pureTask.taskId,
        extDispatchedId: externalDispatched.taskId,
        extNotDispatchedId: externalNotDispatched.taskId,
        exhaustedId: exhausted.taskId,
      }));
      process.exit(42);
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', crashScript, dbPath], {
      encoding: 'utf8',
    });
    assert.equal(child.status, 42, child.stderr);
    const ids = JSON.parse(child.stdout.trim()) as {
      pureId: string;
      extDispatchedId: string;
      extNotDispatchedId: string;
      exhaustedId: string;
    };

    // Process 2: reopen database and run resume().
    const db2 = openSqliteDatabase({ path: dbPath });
    const engine2 = createDurableEngine({ db: db2 });

    // Idempotency survives hard process exit.
    const retrySubmit = engine2.submit({
      requestId: 'pure-1',
      sessionId: 's-1',
      kind: 'turn',
    });
    assert.equal(retrySubmit.deduplicated, true);
    assert.equal(retrySubmit.taskId, ids.pureId);

    const summary = engine2.resume();
    assert.deepEqual(summary.requeuedTaskIds, [ids.pureId, ids.extNotDispatchedId]);
    assert.deepEqual(summary.unknownOutcomeTaskIds, [ids.extDispatchedId]);
    assert.deepEqual(summary.failedMaxAttemptTaskIds, [ids.exhaustedId]);

    const extRecord = engine2.get(ids.extDispatchedId);
    assert.equal(extRecord?.status, 'failed');
    assert.equal(extRecord?.outcome?.unknown, true);
    assert.equal(extRecord?.outcome?.code, 'tool_outcome_unknown');

    // Waiting signal survives hard crash and resumes when delivered.
    const delivered = engine2.deliverSignal('approval:restart', { approved: true });
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].status, 'pending');
    assert.deepEqual(delivered[0].signalPayload, { approved: true });

    engine2.close();
    db2.close();
  });
});
