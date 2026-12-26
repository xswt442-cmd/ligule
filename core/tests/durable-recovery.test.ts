import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createDurableEngine, reconcileUnknownOutcomesToSessionLogs } from '../dist/durable/index.js';
import { createSessionLog } from '../dist/session/session.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';

function withTempDb(fn: (dbPath: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-durable-recovery-'));
  const dbPath = join(dir, 'state.sqlite');
  return fn(dbPath).finally(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows NTFS may briefly hold a released WAL handle during test teardown.
    }
  });
}

test('resume recovers pure/idempotent tasks and NEVER replays dispatched external_side_effect tasks after parent SIGKILL', async () => {
  await withTempDb(async (dbPath) => {
    const sqliteModule = pathToFileURL(resolve(import.meta.dirname, '..', 'dist', 'storage', 'sqlite.js')).href;
    const durableModule = pathToFileURL(resolve(import.meta.dirname, '..', 'dist', 'durable', 'index.js')).href;

    // Child writes durable tasks, marks external tool dispatched, prints IDs, and hangs until parent kills it.
    const hangScript = `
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
        checkpoint: { callId: 'call-crashed-1', tool: 'exec' },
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
      setInterval(() => {}, 10_000);
    `;

    const child = spawn(process.execPath, ['--input-type=module', '-e', hangScript, dbPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    const line = await new Promise<string>((resolveLine, rejectLine) => {
      const rl = createInterface({ input: child.stdout });
      const timer = setTimeout(() => {
        rl.close();
        child.kill('SIGKILL');
        rejectLine(new Error(`child did not report ready; stderr=${stderr}`));
      }, 10_000);
      rl.once('line', (text) => {
        clearTimeout(timer);
        rl.close();
        resolveLine(text);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        rl.close();
        rejectLine(new Error(`child exited prematurely with code ${code}; stderr=${stderr}`));
      });
    });

    const ids = JSON.parse(line) as {
      pureId: string;
      extDispatchedId: string;
      extNotDispatchedId: string;
      exhaustedId: string;
    };

    // Hard-kill child process from parent (never self-exiting).
    child.kill('SIGKILL');
    await new Promise<void>((resolveExit) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolveExit();
        return;
      }
      child.once('exit', () => resolveExit());
    });

    // Process 2: reopen database and run resume() + JSONL reconciliation.
    const sessDir = join(dbPath, '..', 'sessions');
    const sessionLog = createSessionLog({ directory: sessDir, id: 's-1' });
    await sessionLog.acquire();
    await sessionLog.append({ kind: 'user', text: 'run external tool' });
    await sessionLog.append({ kind: 'assistant', text: '', toolCalls: [{ id: 'call-crashed-1', name: 'exec', args: {} }] });
    await sessionLog.close();

    const db2 = openSqliteDatabase({ path: dbPath });
    const engine2 = createDurableEngine({ db: db2 });
    try {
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

      const reconciled = await reconcileUnknownOutcomesToSessionLogs({
        engine: engine2,
        resumeReport: summary,
        resolveSessionDirectory: () => sessDir,
      });
      assert.equal(reconciled.length, 1);
      assert.equal(reconciled[0]?.written, true);
      const events = await createSessionLog({ directory: sessDir, id: 's-1' }).read();
      assert.ok(events.some((e) => e.kind === 'tool' && e.callId === 'call-crashed-1' && (e.result as { code?: string })?.code === 'tool_outcome_unknown'));

      const delivered = engine2.deliverSignal('approval:restart', { approved: true });
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0].status, 'pending');
      assert.deepEqual(delivered[0].signalPayload, { approved: true });
    } finally {
      engine2.close();
      db2.close();
    }
  });
});
