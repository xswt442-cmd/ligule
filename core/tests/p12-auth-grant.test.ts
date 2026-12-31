import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { KernelError } from '../dist/errors.js';
import { createDelegationGrant, listDelegationGrants, revokeDelegationGrant } from '../dist/host/agent-control.js';
import { createHost } from '../dist/host/host.js';
import { createConfig } from '../dist/kernel/config.js';
import { createConfigStore } from '../dist/kernel/config-store.js';
import { createPermissionContext } from '../dist/kernel/permission.js';
import { modelServices } from '../dist/kernel/model-services.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';

function makePermission() {
  return createPermissionContext('read-only', 'unrestricted', {
    filesystemRead: 'full', filesystemWrite: 'full', network: 'full', process: 'full',
  }, { profiles: { readOnly: 'full', workspaceWrite: 'full' } });
}

test('P12 A2: invalid services object throws model_service_invalid (never confused with grant denial)', () => {
  assert.throws(
    () => modelServices({ bad: { api: 'chat-completions', baseURL: 'http://127.0.0.1:1/v1', apiKeyEnv: 'K', models: ['m'] } }),
    (err: unknown) => {
      assert.equal((err as { code?: string }).code, 'model_service_invalid');
      return true;
    },
  );
});

test('P12 A2: valid services/routing hits HTTP when allowed and returns exact agent_control_model_denied when denied', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ligule-p12-a2-'));
  const seenModels: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: string };
        if (typeof body.model === 'string') seenModels.push(body.model);
      } catch { /* ignore */ }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = JSON.stringify({
        id: 'chatcmpl-p12',
        object: 'chat.completion.chunk',
        choices: [{
          index: 0,
          delta: {
            content: JSON.stringify({
              items: [{
                scope: 'global',
                slug: 'build-rule',
                title: 'Build rule',
                summary: 'Use pnpm build.',
                body: 'Use pnpm build.',
                sourceExtractionIds: ['ext-p12'],
              }],
            }),
          },
          finish_reason: 'stop',
        }],
      });
      res.end(`data: ${chunk}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const baseURL = `http://127.0.0.1:${port}/v1`;
  const prevKey = process.env.LIGULE_TEST_P12_KEY;
  const prevHome = process.env.LIGULE_HOME;
  process.env.LIGULE_TEST_P12_KEY = 'test-key';
  process.env.LIGULE_HOME = join(root, 'home');
  await mkdir(process.env.LIGULE_HOME, { recursive: true });

  try {
    const project = join(root, 'ws');
    await mkdir(project, { recursive: true });
    const db = openSqliteDatabase({ path: join(root, 'state.sqlite') });
    try {
      applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
      // Seed one memory extraction so memory.consolidate actually invokes the provider when allowed.
      const now = Date.now();
      db.prepare(`
        INSERT INTO memory_extractions (id, session_id, workspace_identity, status, raw_memory, rollout_summary, slug, scope, source_last_seq, created_at, updated_at)
        VALUES ('ext-p12', 's1', 'ws-p12', 'succeeded', 'Use pnpm build.', 'build rule', 'build-rule', 'global', 1, ?, ?);
      `).run(now, now);

      const grantStore = join(root, 'grants.json');
      const runWithGrant = async (
        allowedModels: string[],
        modelLayer: Record<string, unknown>,
        action: (host: ReturnType<typeof createHost>, revoke: () => Promise<void>) => Promise<void>,
      ) => {
        const snap0 = await listDelegationGrants(grantStore);
        const created = await createDelegationGrant(grantStore, {
          name: `p12-${allowedModels.join(',')}`,
          projectRoot: project,
          defaultPermissionProfile: 'read-only',
          maxPermissionProfile: 'read-only',
          defaultNetwork: 'unrestricted',
          maxNetwork: 'unrestricted',
          defaultPolicy: 'auto',
          allowedPolicies: ['auto'],
          allowedModels,
          allowOperator: false,
          confirmFullAccess: false,
          confirmUnrestrictedNetwork: true,
          expiresAt: null,
        }, snap0.version);
        const grantId = created.grants[created.grants.length - 1]!.id;
        const layers = {
          user: {
            boundary: project,
            workspaceRoot: project,
            memory: { enabled: true },
            host: { sessionDirectory: join(root, 'sessions') },
            model: modelLayer,
          },
        };
        const config = createConfig(layers);
        const host = createHost({
          config,
          provider: {
            name: 'mock',
            model: 's1/allowed-model',
            withModel() { return this; },
            withGeneration() { return this; },
            async *stream() { yield { type: 'text' as const, text: 'ok' }; yield { type: 'finish' as const, reason: 'stop' as const }; },
          },
          configLayers: layers,
          configStore: createConfigStore({ projectRoot: project, userHome: root, layers }),
          permission: makePermission(),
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
        const revoke = async () => {
          const s = await listDelegationGrants(grantStore);
          await revokeDelegationGrant(grantStore, grantId, s.version);
        };
        try {
          await action(host, revoke);
        } finally {
          await host.release();
        }
      };

      const conn = { notify() {}, request: async () => ({ decision: 'deny' }) };
      const routedModel = {
        services: [{
          id: 's1',
          name: 'S1',
          api: 'chat-completions',
          baseURL,
          apiKeyEnv: 'LIGULE_TEST_P12_KEY',
          models: ['allowed-model', 'denied-memory-model'],
        }],
        selection: { provider: 's1', model: 'allowed-model' },
        routing: { memory: { provider: 's1', model: 'denied-memory-model' } },
      };

      // 1. Default first-service without routing.memory: denied by Grant -> exact agent_control_model_denied, 0 HTTP hits
      const defaultFirstService = {
        services: [{
          id: 's1',
          name: 'S1',
          api: 'chat-completions',
          baseURL,
          apiKeyEnv: 'LIGULE_TEST_P12_KEY',
          models: ['first-default-model'],
        }],
      };
      const hitsBefore1 = seenModels.length;
      await runWithGrant(['s1/other-model'], defaultFirstService, async (host) => {
        await assert.rejects(
          () => host.handle({ method: 'memory.consolidate', params: { projectRoot: project } }, conn),
          (err: unknown) => {
            assert.equal((err as { code?: string }).code, 'agent_control_model_denied');
            return true;
          },
        );
      });
      assert.equal(seenModels.length, hitsBefore1);

      // 2. Legacy single-service config without services array: denied by Grant -> exact agent_control_model_denied, 0 HTTP hits
      const legacyModel = {
        api: 'chat-completions',
        baseURL,
        apiKeyEnv: 'LIGULE_TEST_P12_KEY',
        model: 'legacy-model-id',
      };
      const hitsBefore2 = seenModels.length;
      await runWithGrant(['other-model'], legacyModel, async (host) => {
        await assert.rejects(
          () => host.handle({ method: 'memory.consolidate', params: { projectRoot: project } }, conn),
          (err: unknown) => {
            assert.equal((err as { code?: string }).code, 'agent_control_model_denied');
            return true;
          },
        );
      });
      assert.equal(seenModels.length, hitsBefore2);

      // 3. Explicit routing.memory allowed vs denied
      await runWithGrant(['s1/allowed-model'], routedModel, async (host, revoke) => {
        const before = seenModels.length;
        await assert.rejects(
          () => host.handle({ method: 'memory.consolidate', params: { projectRoot: project } }, conn),
          (err: unknown) => {
            assert.equal((err as { code?: string }).code, 'agent_control_model_denied');
            return true;
          },
        );
        assert.equal(seenModels.length, before);

        await revoke();
        await assert.rejects(
          () => host.handle({ method: 'memory.consolidate', params: { projectRoot: project } }, conn),
          (err: unknown) => {
            assert.equal((err as { code?: string }).code, 'agent_control_grant_invalid');
            return true;
          },
        );
        assert.equal(seenModels.length, before);
      });

      // 4. Same valid routedModel with Grant allowing memory model -> succeeds and actually hits HTTP server
      await runWithGrant(['s1/denied-memory-model'], routedModel, async (host) => {
        const before = seenModels.length;
        const result = await host.handle({ method: 'memory.consolidate', params: { projectRoot: project } }, conn) as { consolidatedCount: number };
        assert.ok(result.consolidatedCount >= 1);
        assert.ok(seenModels.length > before, 'allowed memory consolidation must actually hit the HTTP endpoint');
        assert.equal(seenModels[seenModels.length - 1], 'denied-memory-model');
      });
    } finally {
      db.close();
    }
  } finally {
    if (prevKey === undefined) delete process.env.LIGULE_TEST_P12_KEY;
    else process.env.LIGULE_TEST_P12_KEY = prevKey;
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
