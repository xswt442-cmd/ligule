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
import { createToolSearchTool, createDeferredToolState } from '../dist/tools/tool-search.js';
import { createLspPlugin, collectPostEditDiagnostics } from '../dist/tools/lsp.js';
import { editTool } from '../dist/tools/write.js';
import { truncateUtf8 } from '../dist/tools/common.js';
import { checkedExecution } from '../dist/host/export.js';
import { currentKernelExecutionContext, withKernelExecutionContext } from '../dist/kernel/execution-context.js';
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

  it('allows flag layer to override user lsp.enabled = false', () => {
    const merged = createConfig({
      user: { lsp: { enabled: false } },
      flag: { lsp: { enabled: true } },
    });
    assert.equal(lspConfigOf(merged).enabled, true);

    const managedOff = createConfig({
      user: { lsp: { enabled: false } },
      flag: { lsp: { enabled: true } },
      managed: { lsp: { enabled: false } },
    });
    assert.equal(lspConfigOf(managedOff).enabled, false);
  });

  it('enforces maxBytes strictly in truncateUtf8 even when smaller than suffix', () => {
    for (const budget of [0, 1, 5, 14, 15, 20]) {
      const res = truncateUtf8('abcdefghijklmnopqrstuvwxyz你好世界', budget);
      assert.equal(res.truncated, true);
      assert.ok(Buffer.byteLength(res.text, 'utf8') <= budget, `budget=${budget} got=${Buffer.byteLength(res.text, 'utf8')}`);
    }
  });

  it('does not mark tool_search activated in memory when session.append fails', async () => {
    const state = createDeferredToolState();
    const kernel = createKernel({
      config: createConfig({ user: { tools: { deferThreshold: 1 } } }),
      permission: createPermissionContext('read-only', 'policy', {
        filesystemRead: 'full',
        filesystemWrite: 'full',
        network: 'full',
        process: 'full',
      }),
    });
    kernel.register({
      name: 'mcp_demo_tool',
      access: 'read',
      description: 'Demo deferred tool',
      parameters: { type: 'object', properties: {} },
      run: async () => ({ ok: true }),
    });
    let shouldFail = true;
    const tool = createToolSearchTool({
      kernel,
      state,
      session: {
        append: async () => {
          if (shouldFail) throw new Error('disk full');
        },
      },
    });
    kernel.register(tool);

    await assert.rejects(
      () => kernel.call('tool_search', { query: 'mcp_demo_tool' }),
      (error: unknown) => error instanceof Error && 'detail' in error && String((error as { detail?: unknown }).detail).includes('disk full'),
    );
    assert.equal(state.isActivated('mcp_demo_tool'), false);

    shouldFail = false;
    const okRes = await kernel.call('tool_search', { query: 'mcp_demo_tool' }) as { activated: string[] };
    assert.deepEqual(okRes.activated, ['mcp_demo_tool']);
    assert.equal(state.isActivated('mcp_demo_tool'), true);
  });

  it('revokes child scope in finally and skips store commit when image media.put fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ligule-cm-scope-img-'));
    try {
      let capturedScope: { active: boolean } | undefined;
      const kernel = createKernel({
        config: createConfig({ user: {} }),
        permission: createPermissionContext('read-only', 'policy', {
          filesystemRead: 'full',
          filesystemWrite: 'full',
          network: 'full',
          process: 'full',
        }),
      });
      kernel.register({
        name: 'peek_scope',
        access: 'read',
        description: 'Captures execution scope',
        parameters: { type: 'object', properties: {} },
        run: async () => {
          capturedScope = currentKernelExecutionContext()?.scope;
          return { activeDuringCall: capturedScope?.active === true };
        },
      });
      const fakeMedia = {
        put: async () => {
          throw new Error('media write failed');
        },
      } as unknown as ReturnType<typeof createMediaStore>;
      createCodeModePlugin({
        kernel,
        sessionDirectory: dir,
        sessionId: 'scope-sess',
        media: fakeMedia,
        supportsImages: () => true,
      }).setup(kernel);

      await withKernelExecutionContext({
        callId: 'outer-scope-1',
        signal: new AbortController().signal,
        scope: { active: true },
      }, async () => {
        await assert.rejects(
          () => kernel.call('run_code', {
            code: `
              store('shouldNotPersist', 42);
              const res = await tools.peek_scope({});
              image('data:image/png;base64,${PNG_1X1_BASE64}');
              return res;
            `,
          }, { callId: 'outer-scope-1', sessionId: 'scope-sess' }),
          (error: unknown) => error instanceof Error && 'detail' in error && String((error as { detail?: unknown }).detail).includes('media write failed'),
        );
      });

      assert.equal(capturedScope?.active, false, 'child execution scope must be revoked after nested call');

      const verifyLoad = await kernel.call('run_code', {
        code: `return load('shouldNotPersist') ?? 'absent';`,
      }, { callId: 'outer-scope-2', sessionId: 'scope-sess' }) as { text: string };
      assert.equal(verifyLoad.text, 'absent', 'store must not commit when image media.put fails');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('exportMarkdown accepts derived :cm- callId, preserves fileChanges, and emits fallback summary on failed run_code', () => {
    const exec = checkedExecution({
      kind: 'execution',
      seq: 1,
      state: 'exited',
      executionId: 'exec-1',
      runId: 'run-1',
      callId: 'outer-1:cm-1',
      command: 'echo hi',
      startedAt: '2026-12-27T00:00:00.000Z',
      finishedAt: '2026-12-27T00:00:01.000Z',
      timeoutMs: 5000,
      exitCode: 0,
      logTotalBytes: 0,
      logFirstAvailableOffset: 0,
      cancelRequested: false,
      deadlineExceeded: false,
      terminationPending: false,
      cleanupPending: false,
    });
    assert.ok(exec !== undefined, 'derived callId with colon must pass checkedExecution');
    assert.equal(exec?.callId, 'outer-1:cm-1');

    const events = [
      exportRecordOf({
        kind: 'assistant',
        seq: 1,
        toolCalls: [{ id: 'rc-fail', name: 'run_code', args: { code: '...' } }],
      }),
      exportRecordOf({
        kind: 'tool',
        seq: 2,
        tool: 'write',
        callId: 'rc-fail:cm-1',
        parentCallId: 'rc-fail',
        result: { failed: false, content: { text: 'SECRET_NESTED_BODY_999' } },
        fileChanges: [{
          operation: 'write',
          path: 'src/updated.ts',
          outcome: 'written',
          beforeVersion: '0123456789abcdef',
          expectedAfterVersion: 'fedcba9876543210',
          observedAfterVersion: 'fedcba9876543210',
          observedAt: '2026-12-27T00:00:00.000Z',
          baselineStatus: 'unavailable',
          baselineExists: true,
          baselineVersion: '0123456789abcdef',
          observedStatus: 'available',
          observedExists: true,
          expectedMatchesObserved: true,
          changedFromBaseline: true,
        }],
      }),
      exportRecordOf({
        kind: 'tool',
        seq: 3,
        tool: 'run_code',
        callId: 'rc-fail',
        result: { failed: true, code: 'codemode_runtime_error', content: 'boom' },
      }),
    ];
    const md = exportMarkdown(events.filter((r): r is NonNullable<typeof r> => r !== undefined), { id: 'exp-1' });
    assert.ok(!md.includes('SECRET_NESTED_BODY_999'));
    assert.ok(md.includes('src/updated.ts'), 'fileChanges metadata must remain in Markdown export');
    assert.ok(md.includes('嵌套调用摘要：共 1 次'), 'failed run_code must still emit fallback nested call summary');
  });

  it('deduplicates concurrent LSP launches, cancels slow-init on closeWorkspace, ignores versionless diagnostics, and preserves pre-truncation total', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ligule-lsp-pr106-'));
    const ws = join(root, 'ws');
    await mkdir(ws, { recursive: true });
    await writeFile(join(ws, 'a.ts'), 'export const a = 1; // ERROR_HERE\n', 'utf8');

    // 1. Concurrent launches share single checkTrust + startup.
    let trustCalls = 0;
    const svcConcurrent = createLspService({
      config: lspConfigOf(createConfig({
        user: {
          lsp: {
            enabled: true,
            servers: [{ languageId: 'typescript', extensions: ['.ts'], command: process.execPath, args: [MOCK_SERVER, 'normal'] }],
          },
        },
      })),
      isTrusted: async () => {
        trustCalls += 1;
        await new Promise((r) => setTimeout(r, 80));
        return true;
      },
    });
    // 2. closeWorkspace cancels in-flight slow-init.
    const svcSlow = createLspService({
      config: lspConfigOf(createConfig({
        user: {
          lsp: {
            enabled: true,
            initTimeoutMs: 5000,
            servers: [{ languageId: 'typescript', extensions: ['.ts'], command: process.execPath, args: [MOCK_SERVER, 'slow-init'] }],
          },
        },
      })),
      isTrusted: async () => true,
    });
    // 3. Versionless diagnostics do not satisfy waitForUpdateAfterVersion.
    const svcVersionless = createLspService({
      config: lspConfigOf(createConfig({
        user: {
          lsp: {
            enabled: true,
            servers: [{ languageId: 'typescript', extensions: ['.ts'], command: process.execPath, args: [MOCK_SERVER, 'versionless-diagnostics'] }],
          },
        },
      })),
      isTrusted: async () => true,
    });
    // 4. Pre-truncation total (>200) is preserved through lsp tool.
    const svcMany = createLspService({
      config: lspConfigOf(createConfig({
        user: {
          lsp: {
            enabled: true,
            maxDiagnosticsPerFile: 200,
            servers: [{ languageId: 'typescript', extensions: ['.ts'], command: process.execPath, args: [MOCK_SERVER, 'many-diagnostics'] }],
          },
        },
      })),
      isTrusted: async () => true,
    });

    try {
      const [s1, s2] = await Promise.all([
        svcConcurrent.syncFile({ filePath: 'a.ts', workspaceRoot: ws, boundary: ws }),
        svcConcurrent.syncFile({ filePath: 'a.ts', workspaceRoot: ws, boundary: ws }),
      ]);
      assert.equal(trustCalls, 1, 'concurrent starts must share single trust check');
      assert.equal([s1.started, s2.started].filter(Boolean).length, 1);

      const pendingSlow = svcSlow.syncFile({ filePath: 'a.ts', workspaceRoot: ws, boundary: ws });
      await new Promise((r) => setTimeout(r, 50));
      await svcSlow.closeWorkspace(ws);
      await assert.rejects(() => pendingSlow);
      assert.equal(svcSlow.hasActiveSession(ws, 'a.ts'), false, 'closeWorkspace must prevent slow-init from registering');

      const vSynced = await svcVersionless.syncFile({ filePath: 'a.ts', workspaceRoot: ws, boundary: ws });
      const vDiag = await svcVersionless.getDiagnostics('a.ts', {
        workspaceRoot: ws,
        boundary: ws,
        waitForUpdateAfterVersion: vSynced.version,
        timeoutMs: 120,
      });
      assert.equal(vDiag.available, false);
      assert.equal(vDiag.unavailableReason, 'diagnostics_timeout');

      const cfgMany = createConfig({
        user: {
          workspaceRoot: ws,
          boundary: ws,
          lsp: { enabled: true, maxDiagnosticsPerFile: 200 },
        },
      });
      const kMany = createKernel({
        config: cfgMany,
        permission: createPermissionContext('full-access', 'unrestricted', {
          filesystemRead: 'full',
          filesystemWrite: 'full',
          network: 'full',
          process: 'full',
        }),
      });
      createLspPlugin({ lspService: svcMany, lspConfig: lspConfigOf(cfgMany) }).setup(kMany);
      const diagToolRes = await kMany.call('lsp', { operation: 'diagnostics', filePath: 'a.ts' }) as {
        total: number;
        truncated: boolean;
        diagnostics: unknown[];
      };
      assert.equal(diagToolRes.total, 205);
      assert.equal(diagToolRes.truncated, true);
      assert.equal(diagToolRes.diagnostics.length, 200);
    } finally {
      await Promise.all([svcConcurrent.close(), svcSlow.close(), svcVersionless.close(), svcMany.close()]);
      await rm(root, { recursive: true, force: true });
    }
  });

  it('passes absolute target path for narrow-boundary edit post-edit diagnostics', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ligule-lsp-narrow-edit-'));
    const ws = join(root, 'ws');
    const src = join(ws, 'src');
    await mkdir(src, { recursive: true });
    await writeFile(join(src, 'item.ts'), 'export const value = 1;\n', 'utf8');

    const cfg = createConfig({
      user: {
        workspaceRoot: ws,
        boundary: src,
        workingDirectory: src,
        lsp: {
          enabled: true,
          postEditTimeoutMs: 2000,
          servers: [{ languageId: 'typescript', extensions: ['.ts'], command: process.execPath, args: [MOCK_SERVER, 'normal'] }],
        },
      },
    });
    const svc = createLspService({ config: lspConfigOf(cfg), isTrusted: async () => true });
    try {
      await svc.syncFile({ filePath: 'src/item.ts', workspaceRoot: ws, boundary: src });
      const kernel = createKernel({
        config: cfg,
        permission: createPermissionContext('full-access', 'unrestricted', {
          filesystemRead: 'full',
          filesystemWrite: 'full',
          network: 'full',
          process: 'full',
        }),
        postEditDiagnostics: () => (input) => collectPostEditDiagnostics(svc, { ...input, timeoutMs: 2000, maxItems: 20 }),
      });
      kernel.register(editTool);
      const res = await kernel.call('edit', {
        path: 'src/item.ts',
        changes: [{ oldText: 'const value = 1;', newText: 'const value = 2; // ERROR_HERE' }],
      }) as { diagnostics?: { status: string; total: number } };
      assert.equal(res.diagnostics?.status, 'ok');
      assert.equal(res.diagnostics?.total, 1);
    } finally {
      await svc.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('ref-counts shared external LSP_SERVICE across two Hosts on the same workspace', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ligule-lsp-multi-host-'));
    const previousHome = process.env.LIGULE_HOME;
    const home = join(root, 'home');
    const ws = join(root, 'ws');
    await mkdir(home, { recursive: true });
    await mkdir(ws, { recursive: true });
    await writeFile(join(ws, 'a.ts'), 'export const a = 1;\n', 'utf8');
    process.env.LIGULE_HOME = home;

    const lspConfig = lspConfigOf(createConfig({
      user: {
        lsp: {
          enabled: true,
          servers: [{ languageId: 'typescript', extensions: ['.ts'], command: process.execPath, args: [MOCK_SERVER, 'normal'] }],
        },
      },
    }));
    const sharedLsp = createLspService({ config: lspConfig, isTrusted: async () => true });
    const container = createRuntimeContainer('root');
    container.register(LSP_SERVICE, sharedLsp, () => {});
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
    const cfg = createConfig({
      user: {
        workspaceRoot: ws,
        boundary: ws,
        workingDirectory: ws,
        lsp: { enabled: true, servers: lspConfig.servers },
      },
    });
    const host1 = createHost({ config: cfg, provider, runtime: container, interactive: true });
    const host2 = createHost({ config: cfg, provider, runtime: container, interactive: true });
    const client = { notify() {}, async request() { return { decision: 'allow' }; } };
    try {
      const s1 = await host1.handle({ method: 'session.create', params: {} }, client) as { sessionId: string };
      const s2 = await host2.handle({ method: 'session.create', params: {} }, client) as { sessionId: string };
      await sharedLsp.syncFile({ filePath: 'a.ts', workspaceRoot: ws, boundary: ws });
      assert.equal(sharedLsp.hasActiveSession(ws, 'a.ts'), true);

      await host1.handle({ method: 'session.close', params: { sessionId: s1.sessionId } }, client);
      assert.equal(sharedLsp.hasActiveSession(ws, 'a.ts'), true, 'host2 still retains the workspace');

      await host2.handle({ method: 'session.close', params: { sessionId: s2.sessionId } }, client);
      assert.equal(sharedLsp.hasActiveSession(ws, 'a.ts'), false, 'closing final owner shuts down workspace LSP');
    } finally {
      await host1.release();
      await host2.release();
      await sharedLsp.close();
      await container.dispose();
      if (previousHome === undefined) delete process.env.LIGULE_HOME;
      else process.env.LIGULE_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    }
  });
});
