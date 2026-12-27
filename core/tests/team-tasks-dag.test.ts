import test from 'node:test';
import assert from 'node:assert/strict';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';
import { createTeamTaskStore, normalizeWriteScope } from '../dist/team/index.js';

function createMigratedDb() {
  const db = openSqliteDatabase({ path: ':memory:' });
  applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
  return db;
}

test('team task CAS conflict rejects stale concurrent claim', () => {
  const db = createMigratedDb();
  try {
    const store = createTeamTaskStore(db);
    const created = store.createTask({
      teamId: 'root-sess-1',
      subject: 'Implement parser',
      description: 'Write core parser',
      writeScopes: ['./src/parser/'],
    });
    assert.equal(created.revision, 1);
    assert.equal(created.ready, true);
    assert.deepEqual(created.writeScopes, ['src/parser']);

    const claimed = store.updateTask({
      teamId: 'root-sess-1',
      id: created.id,
      expectedRevision: 1,
      status: 'in_progress',
      ownerId: 'root-sess-1.sub-1',
      ownerName: 'worker-a',
    });
    assert.equal(claimed.revision, 2);
    assert.equal(claimed.ownerId, 'root-sess-1.sub-1');

    assert.throws(
      () => store.updateTask({
        teamId: 'root-sess-1',
        id: created.id,
        expectedRevision: 1,
        status: 'in_progress',
        ownerId: 'root-sess-1.sub-2',
        ownerName: 'worker-b',
      }),
      (error: { code?: string }) => error.code === 'team_task_conflict',
    );
  } finally {
    db.close();
  }
});

test('team task DAG rejects self-cycles and transitive cycles A -> B -> C -> A with rollback', () => {
  const db = createMigratedDb();
  try {
    const store = createTeamTaskStore(db);
    const a = store.createTask({ teamId: 'team-1', subject: 'Task A' });
    const b = store.createTask({ teamId: 'team-1', subject: 'Task B', blockedBy: [a.id] });
    const c = store.createTask({ teamId: 'team-1', subject: 'Task C', blockedBy: [b.id] });

    assert.equal(a.ready, true);
    assert.equal(b.ready, false);
    assert.equal(c.ready, false);

    // Self-cycle A -> A
    assert.throws(
      () => store.updateTask({ teamId: 'team-1', id: a.id, expectedRevision: a.revision, blockedBy: [a.id] }),
      (error: { code?: string }) => error.code === 'team_task_cycle',
    );
    assert.equal(store.getTask('team-1', a.id).revision, 1);

    // Transitive cycle A -> C (since C -> B -> A)
    assert.throws(
      () => store.updateTask({ teamId: 'team-1', id: a.id, expectedRevision: a.revision, blockedBy: [c.id] }),
      (error: { code?: string }) => error.code === 'team_task_cycle',
    );
    assert.equal(store.getTask('team-1', a.id).revision, 1);
    assert.deepEqual(store.getTask('team-1', a.id).blockedBy, []);

    // Completing A unlocks B, while C stays blocked
    const doneA = store.updateTask({ teamId: 'team-1', id: a.id, expectedRevision: 1, status: 'completed' });
    assert.equal(doneA.status, 'completed');
    assert.equal(store.getTask('team-1', b.id).ready, true);
    assert.equal(store.getTask('team-1', c.id).ready, false);
  } finally {
    db.close();
  }
});

test('team task list surfaces writeScopeWarnings for overlapping prefixes and validates scope paths', () => {
  const db = createMigratedDb();
  try {
    const store = createTeamTaskStore(db);
    assert.equal(normalizeWriteScope('./src/host/'), 'src/host');
    assert.throws(
      () => normalizeWriteScope('../secret'),
      (error: { code?: string }) => error.code === 'team_task_scope_invalid',
    );
    assert.throws(
      () => normalizeWriteScope('/etc/passwd'),
      (error: { code?: string }) => error.code === 'team_task_scope_invalid',
    );

    const t1 = store.createTask({ teamId: 'team-ws', subject: 'Host refactor', writeScopes: ['src/host'] });
    const t2 = store.createTask({ teamId: 'team-ws', subject: 'Loop patch', writeScopes: ['src/host/loop.ts'] });
    const t3 = store.createTask({ teamId: 'team-ws', subject: 'Docs update', writeScopes: ['docs/guide.md'] });

    const listed = store.listTasks('team-ws');
    const byId = new Map(listed.map((item) => [item.id, item]));
    assert.equal(byId.get(t1.id)?.writeScopeWarnings.length, 1);
    assert.equal(byId.get(t1.id)?.writeScopeWarnings[0]?.otherTaskId, t2.id);
    assert.equal(byId.get(t2.id)?.writeScopeWarnings.length, 1);
    assert.equal(byId.get(t2.id)?.writeScopeWarnings[0]?.otherTaskId, t1.id);
    assert.equal(byId.get(t3.id)?.writeScopeWarnings.length, 0);

    // Completing t1 removes active conflict warning from t2
    store.updateTask({ teamId: 'team-ws', id: t1.id, expectedRevision: 1, status: 'completed' });
    assert.equal(store.getTask('team-ws', t2.id).writeScopeWarnings.length, 0);
  } finally {
    db.close();
  }
});
