import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDurableEngine } from '../dist/durable/engine.js';
import { createDurableTurnTask } from '../dist/durable/turn-task.js';
import { reconcileUnknownOutcomesToSessionLogs } from '../dist/durable/recovery-bridge.js';
import { createSessionLog } from '../dist/session/session.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';
import { createSubagentPlugin } from '../dist/tools/subagent.js';
import { createKernel } from '../dist/kernel/kernel.js';
import { createDecisionChain } from '../dist/kernel/policy.js';
import { DEFAULT_PERMISSION_CONTEXT } from '../dist/kernel/permission.js';

test('subagent plugin binds durable child tasks, cascades abort on host close without double-terminal error, and crash recovery writes tool_outcome_unknown to Session JSONL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ligule-durable-subrun-'));
  const dbPath = join(dir, 'state.sqlite');
  const sessDir = join(dir, 'sessions');
  mkdirSync(sessDir, { recursive: true });
  try {
    const db = openSqliteDatabase({ path: dbPath });
    const engine = createDurableEngine({ db });
    const parentRunId = randomUUID();
    const parentTurn = createDurableTurnTask({ engine, sessionId: 's-parent', runId: parentRunId });
    parentTurn.start();

    let unblockChild!: () => void;
    const childGate = new Promise<void>((resolve) => { unblockChild = resolve; });
    const provider = {
      name: 'mock',
      model: 'mock',
      withModel: () => provider,
      withGeneration: () => provider,
      async *stream(_req: unknown, options?: { readonly signal?: AbortSignal }) {
        await Promise.race([
          childGate,
          new Promise<void>((resolve) => options?.signal?.addEventListener('abort', () => resolve(), { once: true })),
        ]);
        yield { type: 'text' as const, text: 'child done' };
        yield { type: 'finish' as const, reason: 'stop' as const };
      },
    };

    const permission = DEFAULT_PERMISSION_CONTEXT;
    const runtime = createSubagentPlugin({
      durable: engine,
      config: Object.freeze({ boundary: dir, workspaceRoot: dir }),
      provider,
      plugins: [],
      directory: sessDir,
      sessionId: 's-parent',
      chain: createDecisionChain({ mode: 'auto' }),
      prompt: { staticPrefix: 'subagent system prompt' },
    });
    const parentKernel = createKernel({
      policy: createDecisionChain({ mode: 'auto' }),
      permission,
      config: Object.freeze({ boundary: dir, workspaceRoot: dir }),
    });
    const disposePlugin = runtime.setup(parentKernel);

    const started = await runtime.start(
      { task: 'run long child' },
      {
        permission,
        runId: parentRunId,
        callId: 'call-sub-1',
      },
      'human',
    );
    assert.ok(started.subrunId);

    // Wait briefly for child start callback to register & start durable subrun task.
    await new Promise((resolve) => setTimeout(resolve, 40));
    const subTaskId = engine.store.getSubmissionTaskId(`subrun:s-parent:${started.subrunId}`);
    assert.ok(subTaskId, 'subagent start must persist a durable subrun child task');
    const subTask = engine.get(subTaskId!);
    assert.equal(subTask?.parentTaskId, parentTurn.taskId);
    assert.equal(subTask?.sideEffectClass, 'external_side_effect');
    assert.equal(subTask?.dispatched, true);

    // Closing subagent runtime must abort durable task cleanly without throwing durable_task_terminal.
    await runtime.close();
    disposePlugin();
    unblockChild();
    assert.equal(engine.get(subTaskId!)?.status, 'aborted');

    // Simulate a second dispatched external subrun left running across a crash -> resume() + JSONL reconciliation.
    const parentLog = createSessionLog({ directory: sessDir, id: 's-parent', meta: { projectRoot: dir } });
    await parentLog.acquire();
    await parentLog.append({ kind: 'user', text: 'start crashed child' });
    await parentLog.close();

    const crashedSub = engine.submit({
      requestId: 'subrun:s-parent:crashed-sub-1',
      sessionId: 's-parent',
      parentTaskId: parentTurn.taskId,
      kind: 'subrun',
      sideEffectClass: 'external_side_effect',
      checkpoint: { subrunId: 'crashed-sub-1', tool: 'subagent_start' },
    });
    engine.store.db.transaction(() => {
      engine.start(crashedSub.taskId);
      engine.markDispatched(crashedSub.taskId);
    });
    engine.close();
    db.close();

    const db2 = openSqliteDatabase({ path: dbPath });
    const engine2 = createDurableEngine({ db: db2 });
    try {
      const report = engine2.resume();
      assert.ok(report.unknownOutcomeTaskIds.includes(crashedSub.taskId));
      const reconciled = await reconcileUnknownOutcomesToSessionLogs({
        engine: engine2,
        resumeReport: report,
        resolveSessionDirectory: () => sessDir,
      });
      assert.equal(reconciled.some((r) => r.callId === 'crashed-sub-1' && r.written), true);

      // Re-running reconciliation is idempotent (no duplicate tool event).
      const again = await reconcileUnknownOutcomesToSessionLogs({
        engine: engine2,
        resumeReport: report,
        resolveSessionDirectory: () => sessDir,
      });
      assert.equal(again.every((r) => r.written === false), true);

      const verifyLog = createSessionLog({ directory: sessDir, id: 's-parent' });
      const events = await verifyLog.read();
      assert.equal(
        events.some((e) => e.kind === 'tool' && e.callId === 'crashed-sub-1'),
        false,
        'recovery must not synthesize an orphan tool event for a subrun without a matching assistant tool call',
      );
      assert.ok(
        events.some((e) => e.kind === 'subrunRecovered' && (e as { subrunId?: string }).subrunId === 'crashed-sub-1' && (e as { reason?: string }).reason === 'tool_outcome_unknown'),
        'Session JSONL must record explicit subrunRecovered lifecycle event for crashed dispatched subrun',
      );
    } finally {
      engine2.close();
      db2.close();
    }
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows NTFS */ }
  }
});
