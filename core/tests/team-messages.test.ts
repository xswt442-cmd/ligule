import test from 'node:test';
import assert from 'node:assert/strict';
import { createKernel } from '../dist/kernel/kernel.js';
import { createPermissionContext, DEFAULT_PERMISSION_CONTEXT } from '../dist/kernel/permission.js';
import { createDecisionChain } from '../dist/kernel/policy.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';
import { createTeamMessageBoard, createTeamTaskStore } from '../dist/team/index.js';
import { createTeamTools } from '../dist/tools/team.js';

function createMigratedDb() {
  const db = openSqliteDatabase({ path: ':memory:' });
  applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
  return db;
}

test('team message board delivers direct and broadcast messages within team and rejects cross-team access', () => {
  const db = createMigratedDb();
  try {
    const board = createTeamMessageBoard(db);
    const direct = board.sendMessage(
      { teamId: 'root-a', targetSessionId: 'root-a.sub-1', content: 'check tests' },
      'root-a',
    );
    assert.equal(direct.senderSessionId, 'root-a');

    const broadcast = board.sendMessage(
      { teamId: 'root-a', content: 'rebase ready' },
      'root-a.sub-2',
    );
    assert.equal(broadcast.targetSessionId, null);

    const sub1Messages = board.readMessages({ teamId: 'root-a', recipientSessionId: 'root-a.sub-1' });
    assert.deepEqual(sub1Messages.map((m) => m.content), ['check tests', 'rebase ready']);

    const sub2Messages = board.readMessages({ teamId: 'root-a', recipientSessionId: 'root-a.sub-2' });
    assert.deepEqual(sub2Messages.map((m) => m.content), ['rebase ready']);

    // Cross-team sender or target rejected
    assert.throws(
      () => board.sendMessage({ teamId: 'root-a', targetSessionId: 'root-b.sub-1', content: 'hi' }, 'root-a'),
      (error: { code?: string }) => error.code === 'team_message_cross_team',
    );
    assert.throws(
      () => board.sendMessage({ teamId: 'root-a', targetSessionId: 'root-a.sub-1', content: 'hi' }, 'root-b'),
      (error: { code?: string }) => error.code === 'team_message_cross_team',
    );
    assert.throws(
      () => board.readMessages({ teamId: 'root-a', recipientSessionId: 'root-b' }),
      (error: { code?: string }) => error.code === 'team_message_cross_team',
    );
  } finally {
    db.close();
  }
});

test('team_message_send tool derives sender from runtime context and rejects forged sender parameters', async () => {
  const db = createMigratedDb();
  try {
    const taskStore = createTeamTaskStore(db);
    const messageBoard = createTeamMessageBoard(db);
    const permission = createPermissionContext('workspace-write', 'disabled', DEFAULT_PERMISSION_CONTEXT.capabilities);
    const kernel = createKernel({ permission, policy: createDecisionChain({ mode: 'never' }) });
    const dispose = createTeamTools({
      taskStore,
      messageBoard,
      teamId: 'team-root',
      sessionId: 'team-root.sub-1',
    }).setup(kernel);

    try {
      // Attempt to pass forged senderSessionId in tool args must be rejected by schema (additionalProperties: false)
      await assert.rejects(
        () => kernel.call('team_message_send', {
          content: 'forged message',
          senderSessionId: 'team-root',
        }, { sessionId: 'team-root.sub-1', callId: 'c1', runId: 'r1' }),
      );

      // Legitimate send records trusted sessionId from execution context
      const sent = await kernel.call('team_message_send', {
        targetSessionId: 'team-root.sub-2',
        content: 'hello from sub-1',
      }, { sessionId: 'team-root.sub-1', callId: 'c2', runId: 'r1' }) as { senderSessionId: string };
      assert.equal(sent.senderSessionId, 'team-root.sub-1');
    } finally {
      if (typeof dispose === 'function') dispose();
    }
  } finally {
    db.close();
  }
});
