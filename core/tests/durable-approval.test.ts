import assert from 'node:assert/strict';
import test from 'node:test';
import { createDurableEngine } from '../dist/durable/engine.js';
import { createDurableTurnTask } from '../dist/durable/turn-task.js';
import { createSessionInteractions, settleRunAsks } from '../dist/host/session-interactions.js';
import { createTelemetry } from '../dist/kernel/telemetry.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';

function makeSessionState(id: string, runId: string) {
  return {
    id,
    activeRunId: runId,
    asks: new Set(),
    asksByRun: new Map(),
    runInputRevisions: new Map([[runId, 0]]),
    permission: { profile: 'workspace-write' as const },
  };
}

test('createSessionInteractions parks isolated parallel approval tasks, enforces fail-closed grantCeiling, cleans up on cancel, and handles askQuestion', async () => {
  const db = openSqliteDatabase({ path: ':memory:' });
  const engine = createDurableEngine({ db });
  const turn = createDurableTurnTask({ engine, sessionId: 's-int', runId: 'r-int' });
  turn.start();

  const state = makeSessionState('s-int', 'r-int');
  const pendingApprovalDetails = new Map();
  const telemetry = createTelemetry(undefined, () => {});
  const pendingOutbound = new Map<string, (answer: unknown) => void>();

  const interactions = createSessionInteractions({
    state: state as never,
    projectRoot: process.cwd(),
    connection: {
      request: (method, params) => new Promise((resolve) => {
        const req = params as { requestId: string };
        pendingOutbound.set(`${method}:${req.requestId}`, resolve);
      }),
    },
    permissionControl: false,
    canPersistRules: false,
    pendingApprovalDetails,
    telemetry,
    durable: engine,
    getGrantCeiling: async () => 'workspace-write',
    currentPermissionProfile: () => 'workspace-write',
    recordActivity: async () => {},
    setWaiting: () => {},
    rememberRule: async () => {},
  });

  // Launch two concurrent approvals; both must park on distinct child tasks without clobbering parent turn.
  const p1 = interactions.askApproval({
    tool: 'exec', input: { command: 'echo 1' }, command: 'echo 1', reason: 'test 1',
    policy: 'ask', policySource: 'config', policyForced: false, rememberable: false,
  });
  const p2 = interactions.askApproval({
    tool: 'write', input: { path: 'a.txt' }, command: undefined, reason: 'test 2',
    policy: 'ask', policySource: 'config', policyForced: false, rememberable: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));

  const waitingApprovals = engine.store.listByStatus(['waiting_signal']);
  assert.equal(waitingApprovals.length, 2, 'concurrent approvals must park as separate child tasks');
  assert.equal(engine.get(turn.taskId)?.status, 'running', 'parent turn must remain running');

  const keys = [...pendingOutbound.keys()];
  assert.equal(keys.length, 2);

  // Reply 1 attempts to exceed grantCeiling ('full-access' > 'workspace-write') -> must be denied fail-closed.
  pendingOutbound.get(keys[0]!)!({ decision: 'allow', permissionProfile: 'full-access' });
  const res1 = await p1;
  assert.equal(res1.decision, 'unavailable');
  assert.equal(res1.code, 'grant_ceiling_exceeded');

  // Reply 2 within ceiling succeeds; task 2 completes cleanly.
  pendingOutbound.get(keys[1]!)!({ decision: 'allow', permissionProfile: 'workspace-write' });
  const res2 = await p2;
  assert.equal(res2.decision, 'allow');
  assert.equal(engine.store.listByStatus(['waiting_signal']).length, 0, 'all settled/denied approval tasks must leave waiting_signal');

  // askQuestion also parks on durable child task and completes when answered.
  pendingOutbound.clear();
  const pq = interactions.askQuestion([{ id: 'q1', header: 'H', question: 'Continue?', multiSelect: false, options: [{ label: 'Yes', description: 'go' }] }]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(engine.store.listByStatus(['waiting_signal']).length, 1);
  const qKey = [...pendingOutbound.keys()][0]!;
  pendingOutbound.get(qKey)!({ answers: { q1: 'Yes' } });
  const qRes = await pq;
  assert.deepEqual(qRes, { answers: { q1: 'Yes' } });
  assert.equal(engine.store.listByStatus(['waiting_signal']).length, 0);

  // Cancelled approval must not leak in waiting_signal.
  pendingOutbound.clear();
  const pCancel = interactions.askApproval({
    tool: 'exec', input: { command: 'echo c' }, command: 'echo c', reason: 'cancel',
    policy: 'ask', policySource: 'config', policyForced: false, rememberable: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(engine.store.listByStatus(['waiting_signal']).length, 1);
  settleRunAsks(state as never, 'r-int');
  const cancelRes = await pCancel;
  assert.equal(cancelRes.decision, 'cancelled');
  assert.equal(engine.store.listByStatus(['waiting_signal']).length, 0, 'cancelled approval must be cleaned up');

  await telemetry.shutdown();
  engine.close();
  db.close();
});
