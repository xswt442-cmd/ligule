import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { connectDaemonClient, createDaemonServer } from '../dist/daemon/index.js';
import { KernelError } from '../dist/errors.js';
import { createDelegationGrant, listDelegationGrants, revokeDelegationGrant } from '../dist/host/agent-control.js';
import { createHost } from '../dist/host/host.js';
import { createConfig } from '../dist/kernel/config.js';
import { createConfigStore } from '../dist/kernel/config-store.js';
import { createPermissionContext } from '../dist/kernel/permission.js';
import { workspaceIdentity } from '../dist/kernel/workspace.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';

test('P11 A3: memory.forget enforces workspace and global scope boundary', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ligule-p11-a3-'));
  try {
    const projectA = join(root, 'project-a');
    const projectB = join(root, 'project-b');
    await Promise.all([mkdir(projectA, { recursive: true }), mkdir(projectB, { recursive: true })]);
    const wsA = workspaceIdentity(projectA);
    const wsB = workspaceIdentity(projectB);

    const db = openSqliteDatabase({ path: join(root, 'state.sqlite') });
    try {
      applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
      const now = Date.now();
      const insertItem = db.prepare(`
        INSERT INTO memory_items (id, scope, slug, title, summary, body, source_extraction_ids_json, pinned, created_at, updated_at)
        VALUES (?, ?, ?, 't', 's', 'b', '[]', 0, ?, ?);
      `);
      insertItem.run('id-a', wsA, 'note-a', now, now);
      insertItem.run('id-b', wsB, 'note-b', now, now);
      insertItem.run('id-g', 'global', 'note-g', now, now);

      const config = createConfig({
        user: {
          boundary: projectA,
          workspaceRoot: projectA,
          memory: { enabled: true },
          host: { sessionDirectory: join(root, 'sessions-a') },
        },
      });
      const host = createHost({
        config,
        permissionControl: true,
        sqlite: db,
        provider: {
          name: 'mock',
          model: 'mock',
          withModel() { return this; },
          withGeneration() { return this; },
          async *stream() { yield { type: 'finish' as const, reason: 'stop' as const }; },
        },
      });

      try {
        const conn = { notify() {}, request: async () => ({ decision: 'allow' }) };
        // Project A MUST NOT forget Project B's memory
        await assert.rejects(
          () => host.handle({ method: 'memory.forget', params: { projectRoot: projectA, scope: wsB, slug: 'note-b' } }, conn),
          (err: unknown) => (err as { code?: string }).code === 'memory_scope_forbidden',
        );
        const bStillExists = db.prepare('SELECT COUNT(*) AS c FROM memory_items WHERE scope = ? AND slug = ?;').get(wsB, 'note-b') as { c: number };
        assert.equal(bStillExists.c, 1);

        // Project A MAY forget its own scope and global scope
        const resA = await host.handle({ method: 'memory.forget', params: { projectRoot: projectA, scope: wsA, slug: 'note-a' } }, conn) as { removed: boolean };
        assert.equal(resA.removed, true);
        const resG = await host.handle({ method: 'memory.forget', params: { projectRoot: projectA, scope: 'global', slug: 'note-g' } }, conn) as { removed: boolean };
        assert.equal(resG.removed, true);
      } finally {
        await host.release();
      }
    } finally {
      db.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('P11 A2: auxiliary role calls enforce delegation Grant allowedModels and revocation with zero HTTP requests', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ligule-p11-a2-'));
  let httpHits = 0;
  const httpServer = createServer((_req, res) => {
    httpHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'ok', choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }] }));
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const address = httpServer.address() as { port: number };
  const baseURL = `http://127.0.0.1:${address.port}/v1`;
  const previousKey = process.env.LIGULE_TEST_P11_KEY;
  process.env.LIGULE_TEST_P11_KEY = 'test-key';

  try {
    const project = join(root, 'ws');
    await mkdir(project, { recursive: true });
    const db = openSqliteDatabase({ path: join(root, 'state.sqlite') });
    try {
      applyMigrations(db, CORE_SCHEMA_MIGRATIONS);

      const grantStore = join(root, 'grants.json');
      const created = await createDelegationGrant(grantStore, {
        name: 'p11-a2',
        projectRoot: project,
        defaultPermissionProfile: 'read-only',
        maxPermissionProfile: 'read-only',
        defaultNetwork: 'unrestricted',
        maxNetwork: 'unrestricted',
        defaultPolicy: 'auto',
        allowedPolicies: ['auto'],
        allowedModels: ['openai-compatible/allowed-model'],
        allowOperator: false,
        confirmFullAccess: false,
        confirmUnrestrictedNetwork: true,
        expiresAt: null,
      }, (await listDelegationGrants(grantStore)).version);
      const grantId = created.grants[0]!.id;

      const layers = {
        user: {
          boundary: project,
          workspaceRoot: project,
          memory: { enabled: true },
          host: { sessionDirectory: join(root, 'sessions') },
          model: {
            services: {
              'openai-compatible': {
                api: 'chat',
                baseURL,
                apiKeyEnv: 'LIGULE_TEST_P11_KEY',
                models: ['allowed-model', 'forbidden-memory-model'],
              },
            },
            selection: { provider: 'openai-compatible', model: 'allowed-model' },
            routes: {
              memory: { provider: 'openai-compatible', model: 'forbidden-memory-model' },
            },
          },
        },
      };
      const config = createConfig(layers);
      const permission = createPermissionContext('read-only', 'unrestricted', {
        filesystemRead: 'full', filesystemWrite: 'full', network: 'full', process: 'full',
      }, { profiles: { readOnly: 'full', workspaceWrite: 'full' } });
      const host = createHost({
        config,
        provider: {
          name: 'mock',
          model: 'openai-compatible/allowed-model',
          withModel() { return this; },
          withGeneration() { return this; },
          async *stream() { yield { type: 'finish' as const, reason: 'stop' as const }; },
        },
        configLayers: layers,
        configStore: createConfigStore({ projectRoot: project, userHome: root, layers }),
        permission,
        permissionControl: true,
        sqlite: db,
        agentControl: {
          grantId,
          storePath: grantStore,
          operator: false,
          async validate() {
            const snap = await listDelegationGrants(grantStore);
            const found = snap.grants.find((g) => g.id === grantId);
            if (!found || found.revokedAt !== null) throw new KernelError('agent_control_grant_invalid');
            return found;
          },
        },
      });

      try {
        const conn = { notify() {}, request: async () => ({ decision: 'deny' }) };
        // memory.consolidate MUST reject forbidden memory role model before hitting HTTP
        await assert.rejects(
          () => host.handle({ method: 'memory.consolidate', params: { projectRoot: project } }, conn),
          (err: unknown) => {
            const code = (err as { code?: string }).code ?? '';
            return code.includes('model') || code.includes('grant') || code.includes('delegation');
          },
        );
        assert.equal(httpHits, 0, 'disallowed memory role model must cause zero HTTP requests');

        // After revoking the Grant, memory.consolidate MUST fail before HTTP as well
        const snap = await listDelegationGrants(grantStore);
        await revokeDelegationGrant(grantStore, grantId, snap.version);
        await assert.rejects(
          () => host.handle({ method: 'memory.consolidate', params: { projectRoot: project } }, conn),
          (err: unknown) => (err as { code?: string }).code === 'agent_control_grant_invalid',
        );
        assert.equal(httpHits, 0, 'revoked Grant must cause zero HTTP requests');
      } finally {
        await host.release();
      }
    } finally {
      db.close();
    }
  } finally {
    if (previousKey === undefined) delete process.env.LIGULE_TEST_P11_KEY;
    else process.env.LIGULE_TEST_P11_KEY = previousKey;
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('P11 B2: failed session.attach does not subscribe client or disturb existing attached session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ligule-p11-b2-'));
  const wsA = join(dir, 'ws-a');
  const wsB = join(dir, 'ws-b');
  await Promise.all([mkdir(wsA, { recursive: true }), mkdir(wsB, { recursive: true })]);
  const provider = {
    name: 'mock',
    model: 'mock',
    withModel() { return this; },
    withGeneration() { return this; },
    async *stream() {
      yield { type: 'text' as const, text: 'hello-from-run' };
      yield { type: 'finish' as const, reason: 'stop' as const };
    },
  };
  const server = createDaemonServer({
    instanceId: `p11-b2-${process.pid}-${Date.now()}`,
    descriptorPath: join(dir, 'runtime.json'),
    sqlitePath: join(dir, 'state.sqlite'),
    endpoint: process.platform === 'win32' ? undefined : join(dir, 'daemon.sock'),
    hostFactory: (workspaceRoot, container, shared) => createHost({
      config: Object.freeze({
        boundary: workspaceRoot,
        workspaceRoot,
        model: { api: 'messages', baseURL: 'http://127.0.0.1:1', model: 'mock' },
      }),
      provider,
      runtime: container,
      sqlite: shared.sqlite,
      durable: shared.durable,
    }),
  });
  const desc = await server.start();
  try {
    const client = await connectDaemonClient(desc, 'tui');
    const seen: { sessionId?: string }[] = [];
    client.onNotification((n) => {
      if (typeof n.sessionId === 'string') seen.push({ sessionId: n.sessionId });
    });
    await client.request('workspace.register', { workspace: wsA });
    await client.request('workspace.register', { workspace: wsB });
    const sA = (await client.request<{ sessionId: string }>('session.create', { projectRoot: wsA })).sessionId;
    const sB = (await client.request<{ sessionId: string }>('session.create', { projectRoot: wsB })).sessionId;

    await client.request('session.attach', { projectRoot: wsA, sessionId: sA, afterCursor: 0 });
    // Attempt to attach sB using wrong workspace root (wsA) -> MUST fail
    await assert.rejects(
      () => client.request('session.attach', { projectRoot: wsA, sessionId: sB, afterCursor: 0 }),
      (err: unknown) => err instanceof KernelError && err.code === 'workspace_mismatch',
    );
    seen.length = 0;

    // Run on sB must NOT leak live notifications to client
    await client.request('run.start', { projectRoot: wsB, sessionId: sB, input: 'b-msg' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(seen.some((item) => item.sessionId === sB), false, 'failed attach must not receive live frames for sB');

    // Run on sA MUST still deliver live notifications to client
    await client.request('run.start', { projectRoot: wsA, sessionId: sA, input: 'a-msg' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(seen.some((item) => item.sessionId === sA), true, 'existing attached session sA must remain subscribed');
    client.close();
  } finally {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
