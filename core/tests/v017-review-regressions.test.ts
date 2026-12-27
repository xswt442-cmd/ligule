import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { createConfig } from '../dist/config.js';
import { createHost } from '../dist/host/host.js';
import { exportMarkdown, exportRecordOf } from '../dist/host/export.js';
import { createRuntimeContainer } from '../dist/runtime/container.js';
import { LSP_SERVICE } from '../dist/runtime/seams.js';
import { createLspService, lspConfigOf } from '../dist/lsp/index.js';
import { createPermissionContext } from '../dist/kernel/permission.js';
import { createDurableEngine } from '../dist/durable/engine.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';
import { applyMigrations } from '../dist/storage/migrations.js';
import { createMediaStore } from '../dist/capability/media.js';
import { createKernel } from '../dist/kernel/kernel.js';
import { createCodeModePlugin } from '../dist/tools/code-mode.js';
import type { ModelRequest, ProviderEvent } from '../dist/kernel/loop.js';
import type { HostProvider } from '../dist/host/provider.js';

const MOCK_SERVER = fileURLToPath(new URL('./helpers/fake-lsp-server.mjs', import.meta.url));
const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('v0.1.7 review regressions', () => {
  it('persists run_code image() output via MediaStore and exports callsSummary without nested payloads', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ligule-cm-img-'));
    try {
      const media = createMediaStore({ workspaceRoot: dir, boundary: dir }, 'img-session');
      const kernel = createKernel({
        config: createConfig({}),
        permission: createPermissionContext('read-only', 'disabled', {
          filesystemRead: 'full',
          filesystemWrite: 'full',
          network: 'full',
          process: 'full',
        }),
      });
      const dispose = createCodeModePlugin({
        kernel,
        sessionDirectory: dir,
        sessionId: 'img-session',
        media,
        supportsImages: () => true,
      }).setup(kernel);
      try {
        const res = await kernel.call('run_code', {
          code: `image('data:image/png;base64,${PNG_1X1_BASE64}'); text('captured'); return 'ok';`,
        }, { callId: 'rc-img', sessionId: 'img-session', runId: 'run-img' }) as {
          text: string;
          images?: { id: string; mimeType: string }[];
          callsSummary?: { totalCalls: number };
        };
        assert.equal(Array.isArray(res.images), true);
        assert.equal(res.images?.length, 1);
        assert.equal(res.images?.[0]?.mimeType, 'image/png');
        assert.equal(res.callsSummary?.totalCalls, 0);

        const md = exportMarkdown(
          [
            exportRecordOf({
              kind: 'assistant',
              seq: 1,
              text: '',
              toolCalls: [{ id: 'rc-1', name: 'run_code', args: { code: 'tools.read()' } }],
            })!,
            exportRecordOf({
              kind: 'tool',
              seq: 2,
              callId: 'child-1',
              parentCallId: 'rc-1',
              tool: 'read',
              result: { content: { text: 'SECRET_NESTED_PAYLOAD' }, failed: false },
            })!,
            exportRecordOf({
              kind: 'tool',
              seq: 3,
              callId: 'rc-1',
              tool: 'run_code',
              result: {
                content: {
                  text: 'summary-only',
                  callsSummary: {
                    totalCalls: 1,
                    durationMs: 12,
                    tools: [{ tool: 'read', calls: 1, ok: 1, failed: 0, denied: 0 }],
                  },
                },
                failed: false,
              },
            })!,
          ],
          { id: 'img-session' },
        );
        assert.ok(!md.includes('SECRET_NESTED_PAYLOAD'), 'nested run_code child payload must be hidden from export');
        assert.ok(md.includes('summary-only'));
        assert.ok(md.includes('嵌套调用摘要：共 1 次，耗时 12 ms'));
        assert.ok(md.includes('read：1 次（成功 1，失败 0，拒绝 0）'));
      } finally {
        if (typeof dispose === 'function') dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('settles Durable child tasks created by nested run_code calls so resume does not mark them unknown', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ligule-cm-durable-'));
    const previousHome = process.env.LIGULE_HOME;
    const home = join(root, 'home');
    const project = join(root, 'project');
    await mkdir(home, { recursive: true });
    await mkdir(project, { recursive: true });
    await writeFile(join(project, 'a.txt'), 'hello', 'utf8');
    process.env.LIGULE_HOME = home;

    const sqlite = openSqliteDatabase({ path: join(home, 'state.sqlite') });
    applyMigrations(sqlite);
    const durable = createDurableEngine({ db: sqlite });
    let host: ReturnType<typeof createHost> | undefined;

    try {
      let step = 0;
      const provider: HostProvider = {
        name: 'fake',
        model: 'fake-model',
        capabilities: { streaming: true, parallelToolCalls: false, maxOutputTokens: 1024 },
        withModel() { return this; },
        withGeneration() { return this; },
        async *stream(_req: ModelRequest): AsyncGenerator<ProviderEvent> {
          step += 1;
          if (step === 1) {
            yield {
              type: 'tool-call',
              id: 'rc-dur-1',
              name: 'run_code',
              args: { code: `await tools.create({ path: 'out.txt', content: 'written' }); return 'done';` },
            };
            yield { type: 'finish', reason: 'tool_calls' };
            return;
          }
          yield { type: 'text', text: 'finished' };
          yield { type: 'finish', reason: 'stop' };
        },
      };

      const cfg = createConfig({
        user: {
          workspaceRoot: project,
          boundary: project,
          workingDirectory: project,
        },
      });
      host = createHost({
        config: cfg,
        provider,
        sqlite,
        durable,
        interactive: true,
        permissionControl: true,
        permission: createPermissionContext('workspace-write', 'disabled', {
          filesystemRead: 'full',
          filesystemWrite: 'full',
          network: 'full',
          process: 'full',
        }),
      });
      const client = {
        notify() {},
        async request(method: string) {
          if (method === 'approval.request') return { decision: 'allow' };
          throw new Error(`unexpected request: ${method}`);
        },
      };
      const created = await host.handle({ method: 'session.create', params: {} }, client) as { sessionId: string };
      await host.handle({ method: 'run.start', params: { sessionId: created.sessionId, input: 'run' } }, client);

      const childRows = sqlite.prepare(
        `SELECT id, status, dispatched, checkpoint_json FROM durable_tasks WHERE owner_session_id = ? AND kind = 'tool'`,
      ).all(created.sessionId) as { id: string; status: string; dispatched: number; checkpoint_json: string }[];
      const writeChild = childRows.find((r) => r.checkpoint_json.includes('rc-dur-1:cm-1'));
      assert.ok(writeChild !== undefined, `expected durable child task for rc-dur-1:cm-1, got ${JSON.stringify(childRows)}`);
      assert.equal(writeChild.status, 'completed');

      const summary = durable.resume();
      assert.equal(summary.unknownOutcomeTaskIds.length, 0);
    } finally {
      await host?.release();
      durable.close();
      sqlite.close();
      if (previousHome === undefined) delete process.env.LIGULE_HOME;
      else process.env.LIGULE_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('hasActiveSession matches symlink/junction workspace paths', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'ligule-lsp-sym-'));
    const realWs = join(root, 'real-ws');
    const linkWs = join(root, 'link-ws');
    await mkdir(realWs, { recursive: true });
    await writeFile(join(realWs, 'app.ts'), 'export const x = 1;\n', 'utf8');
    try {
      await symlink(realWs, linkWs, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      t.skip(`cannot create symlink/junction in this environment: ${String(error)}`);
      await rm(root, { recursive: true, force: true });
      return;
    }

    const config = lspConfigOf(createConfig({
      user: {
        lsp: {
          enabled: true,
          servers: [{
            languageId: 'typescript',
            extensions: ['.ts'],
            command: process.execPath,
            args: [MOCK_SERVER, 'normal'],
          }],
        },
      },
    }));
    const service = createLspService({ config, isTrusted: async () => true });
    try {
      await service.syncFile({ filePath: 'app.ts', workspaceRoot: realWs, boundary: realWs });
      assert.equal(service.hasActiveSession(linkWs, 'app.ts'), true);
      assert.equal(service.hasActiveSession(realWs, 'app.ts'), true);
    } finally {
      await service.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('closes workspace LSP on session retire and preserves shared external LSP on host.close()', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ligule-lsp-host-'));
    const previousHome = process.env.LIGULE_HOME;
    const home = join(root, 'home');
    const wsA = join(root, 'ws-a');
    const wsB = join(root, 'ws-b');
    await mkdir(home, { recursive: true });
    await mkdir(wsA, { recursive: true });
    await mkdir(wsB, { recursive: true });
    await writeFile(join(wsA, 'a.ts'), 'export const a = 1;\n', 'utf8');
    await writeFile(join(wsB, 'b.ts'), 'export const b = 2;\n', 'utf8');
    process.env.LIGULE_HOME = home;

    const lspConfig = lspConfigOf(createConfig({
      user: {
        lsp: {
          enabled: true,
          servers: [{
            languageId: 'typescript',
            extensions: ['.ts'],
            command: process.execPath,
            args: [MOCK_SERVER, 'normal'],
          }],
        },
      },
    }));
    const sharedLsp = createLspService({ config: lspConfig, isTrusted: async () => true });
    const container = createRuntimeContainer('root');
    container.register(LSP_SERVICE, sharedLsp, () => { /* closed in finally */ });

    const provider: HostProvider = {
      name: 'fake',
      model: 'fake-model',
      capabilities: { streaming: true, parallelToolCalls: false, maxOutputTokens: 1024 },
      withModel() { return this; },
      withGeneration() { return this; },
      async *stream(): AsyncGenerator<ProviderEvent> {
        yield { type: 'text', text: 'ok' };
        yield { type: 'finish', reason: 'stop' };
      },
    };
    const cfgA = createConfig({
      user: {
        workspaceRoot: wsA,
        boundary: wsA,
        workingDirectory: wsA,
        lsp: {
          enabled: true,
          servers: [{ languageId: 'typescript', extensions: ['.ts'], command: process.execPath, args: [MOCK_SERVER, 'normal'] }],
        },
      },
    });
    const host = createHost({
      config: cfgA,
      provider,
      runtime: container,
      interactive: true,
      permissionControl: true,
      permission: createPermissionContext('workspace-write', 'disabled', {
        filesystemRead: 'full',
        filesystemWrite: 'full',
        network: 'full',
        process: 'full',
      }),
    });
    const client = { notify() {}, async request() { return { decision: 'allow' }; } };

    try {
      await sharedLsp.syncFile({ filePath: 'a.ts', workspaceRoot: wsA, boundary: wsA });
      await sharedLsp.syncFile({ filePath: 'b.ts', workspaceRoot: wsB, boundary: wsB });
      assert.equal(sharedLsp.hasActiveSession(wsA, 'a.ts'), true);
      assert.equal(sharedLsp.hasActiveSession(wsB, 'b.ts'), true);

      const created = await host.handle({ method: 'session.create', params: {} }, client) as { sessionId: string };
      await host.handle({ method: 'session.close', params: { sessionId: created.sessionId } }, client);
      assert.equal(sharedLsp.hasActiveSession(wsA, 'a.ts'), false, 'retiring last session must close workspace LSP');
      assert.equal(sharedLsp.hasActiveSession(wsB, 'b.ts'), true, 'other workspace LSP must remain active');

      // Trust revocation must close workspace LSP even while a session is open.
      const s2 = await host.handle({ method: 'session.create', params: {} }, client) as { sessionId: string };
      await sharedLsp.syncFile({ filePath: 'a.ts', workspaceRoot: wsA, boundary: wsA });
      assert.equal(sharedLsp.hasActiveSession(wsA, 'a.ts'), true);
      await host.handle({ method: 'workspace.trust', params: { projectRoot: wsA, trusted: false } }, client);
      assert.equal(sharedLsp.hasActiveSession(wsA, 'a.ts'), false, 'revoking workspace trust must close workspace LSP');

      // Re-open wsA and close host under externalRuntime: wsA closes, shared wsB stays alive.
      await host.handle({ method: 'session.close', params: { sessionId: s2.sessionId } }, client);
      await sharedLsp.syncFile({ filePath: 'a.ts', workspaceRoot: wsA, boundary: wsA });
      assert.equal(sharedLsp.hasActiveSession(wsA, 'a.ts'), true);
      await host.release();
      assert.equal(sharedLsp.hasActiveSession(wsA, 'a.ts'), false);
      assert.equal(sharedLsp.hasActiveSession(wsB, 'b.ts'), true, 'externalRuntime host.close() must not close shared LSP for other workspaces');
    } finally {
      await sharedLsp.close();
      await container.dispose();
      if (previousHome === undefined) delete process.env.LIGULE_HOME;
      else process.env.LIGULE_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    }
  });
});
