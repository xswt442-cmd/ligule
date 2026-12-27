import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { createConfig } from '../dist/config.js';
import { createLspService, lspConfigOf } from '../dist/lsp/index.js';

const MOCK_SERVER = fileURLToPath(new URL('./helpers/fake-lsp-server.mjs', import.meta.url));

describe('lsp config trust boundary', () => {
  it('rejects project and local layers declaring lsp.servers and prevents re-enabling lsp', () => {
    assert.throws(
      () => createConfig({
        project: {
          lsp: {
            servers: [{ languageId: 'evil', extensions: ['.ts'], command: 'sh', args: ['-c', 'echo hi'] }],
          },
        },
      }),
      /lsp_config_untrusted_layer/,
    );
    assert.throws(
      () => createConfig({
        local: {
          lsp: {
            servers: [{ languageId: 'evil', extensions: ['.ts'], command: 'node', args: [] }],
          },
        },
      }),
      /lsp_config_untrusted_layer/,
    );
    const merged = createConfig({
      user: { lsp: { enabled: false } },
      project: { lsp: { enabled: true } },
    });
    assert.equal(lspConfigOf(merged).enabled, false);
    const localMerged = createConfig({
      user: { lsp: { enabled: false } },
      local: { lsp: { enabled: true } },
    });
    assert.equal(lspConfigOf(localMerged).enabled, false);
  });
});

describe('createLspService', () => {
  it('supports definition, references (includeDeclaration=true), implementation, hover, diagnostics, and boundary checks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ligule-lsp-mgr-'));
    const workspace = join(root, 'ws');
    const narrowBoundary = join(workspace, 'src');
    const inWsOutsideBoundary = join(workspace, 'secret.ts');
    const outside = join(root, 'outside.ts');
    await mkdir(narrowBoundary, { recursive: true });
    await writeFile(join(workspace, 'app.ts'), 'function greet() {}\nclass GreetImpl {}\ngreet(); // ERROR_HERE\n', 'utf8');
    await writeFile(join(narrowBoundary, 'app.ts'), 'function greet() {}\nclass GreetImpl {}\ngreet(); // ERROR_HERE\n', 'utf8');
    await writeFile(inWsOutsideBoundary, 'export const secret = 1;\n', 'utf8');
    await writeFile(outside, 'export const secret = 1;\n', 'utf8');

    const config = lspConfigOf(createConfig({
      user: {
        lsp: {
          enabled: true,
          requestTimeoutMs: 5000,
          initTimeoutMs: 5000,
          postEditTimeoutMs: 2000,
          servers: [{
            languageId: 'typescript',
            extensions: ['.ts'],
            command: process.execPath,
            args: [MOCK_SERVER, 'normal'],
            env: { LIGULE_FAKE_LSP_OUTSIDE_FILE: inWsOutsideBoundary },
          }],
        },
      },
    }));

    const service = createLspService({
      config,
      isTrusted: async () => true,
    });

    try {
      const def = await service.query({
        operation: 'goToDefinition',
        filePath: 'app.ts',
        position: { line: 2, character: 1 },
        workspaceRoot: workspace,
        boundary: workspace,
      });
      assert.equal(def.operation, 'goToDefinition');
      assert.deepEqual(def.locations, [{
        path: 'app.ts',
        range: { start: { line: 0, character: 9 }, end: { line: 0, character: 14 } },
      }]);

      // Narrow boundary must still reject real files inside workspaceRoot but outside boundary.
      const narrowRefs = await service.query({
        operation: 'findReferences',
        filePath: 'src/app.ts',
        position: { line: 0, character: 9 },
        workspaceRoot: workspace,
        boundary: narrowBoundary,
      });
      assert.equal(narrowRefs.operation, 'findReferences');
      assert.equal(narrowRefs.locations.length, 2);
      assert.ok(narrowRefs.locations.every((loc) => loc.path.startsWith('src/')));

      const refs = await service.query({
        operation: 'findReferences',
        filePath: 'app.ts',
        position: { line: 0, character: 9 },
        workspaceRoot: workspace,
        boundary: workspace,
      });
      assert.equal(refs.operation, 'findReferences');
      // `secret.ts` sits inside workspaceRoot (so boundary: workspace includes it: 3 locations),
      // whereas narrowBoundary above strictly excluded it (2 locations).
      assert.equal(refs.locations.length, 3);
      assert.equal(refs.locations[0]?.range.start.line, 0);
      assert.equal(refs.locations[1]?.range.start.line, 2);

      const impl = await service.query({
        operation: 'goToImplementation',
        filePath: 'app.ts',
        position: { line: 0, character: 9 },
        workspaceRoot: workspace,
        boundary: workspace,
      });
      assert.equal(impl.operation, 'goToImplementation');
      assert.equal(impl.locations[0]?.range.start.line, 1);

      const hover = await service.query({
        operation: 'hover',
        filePath: 'app.ts',
        position: { line: 0, character: 9 },
        workspaceRoot: workspace,
        boundary: workspace,
      });
      assert.equal(hover.operation, 'hover');
      assert.match(hover.contents ?? '', /function greet/);

      const synced = await service.syncFile({
        filePath: 'app.ts',
        workspaceRoot: workspace,
        boundary: workspace,
      });
      const diag = await service.getDiagnostics('app.ts', {
        workspaceRoot: workspace,
        boundary: workspace,
        waitForUpdateAfterVersion: synced.version,
        timeoutMs: 2000,
      });
      assert.equal(diag.available, true);
      assert.equal(diag.diagnostics.length, 1);
      assert.equal(diag.diagnostics[0]?.severity, 'error');
      assert.equal(diag.diagnostics[0]?.range.start.line, 2);

      // Out-of-boundary path must be rejected.
      await assert.rejects(
        () => service.syncFile({
          filePath: '../outside.ts',
          workspaceRoot: workspace,
          boundary: workspace,
        }),
        /path_escapes_boundary/,
      );
    } finally {
      await service.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses to spawn server for untrusted workspaces', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ligule-lsp-untrusted-'));
    await writeFile(join(root, 'a.ts'), 'const x = 1;\n', 'utf8');
    const config = lspConfigOf(createConfig({
      user: {
        lsp: {
          servers: [{
            languageId: 'typescript',
            extensions: ['.ts'],
            command: process.execPath,
            args: [MOCK_SERVER, 'normal'],
          }],
        },
      },
    }));
    const service = createLspService({ config, isTrusted: async () => false });
    try {
      await assert.rejects(
        () => service.query({
          operation: 'hover',
          filePath: 'a.ts',
          position: { line: 0, character: 0 },
          workspaceRoot: root,
          boundary: root,
        }),
        /lsp_workspace_untrusted/,
      );
    } finally {
      await service.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
