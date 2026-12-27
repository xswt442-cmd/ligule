import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createConfig } from '../dist/config.js';
import { createKernel } from '../dist/kernel/kernel.js';
import { createPermissionContext } from '../dist/kernel/permission.js';
import { createLspService, lspConfigOf } from '../dist/lsp/index.js';
import { createLspPlugin } from '../dist/tools/lsp.js';

const MOCK_SERVER = fileURLToPath(new URL('./helpers/fake-lsp-server.mjs', import.meta.url));

test('lsp tool converts 1-based coordinates to 0-based UTF-16 and handles hover/references/diagnostics', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'ligule-tool-lsp-'));
  // Line 3 contains multi-byte Chinese text before the symbol; 1-based col maps cleanly to 0-based UTF-16.
  await writeFile(join(workspace, 'demo.ts'), 'function greet() {}\nclass Impl {}\nconst label = "你好"; greet(); // ERROR_HERE\n', 'utf8');

  const config = createConfig({
    user: {
      workspaceRoot: workspace,
      boundary: workspace,
      lsp: {
        enabled: true,
        requestTimeoutMs: 5000,
        initTimeoutMs: 5000,
        servers: [{
          languageId: 'typescript',
          extensions: ['.ts'],
          command: process.execPath,
          args: [MOCK_SERVER, 'normal'],
        }],
      },
    },
  });
  const lspService = createLspService({
    config: lspConfigOf(config),
    isTrusted: async () => true,
  });

  try {
    const restrictedKernel = createKernel({
      config,
      permission: createPermissionContext('workspace-write', 'policy', {
        filesystemRead: 'full',
        filesystemWrite: 'full',
        network: 'full',
        process: 'full',
      }),
    });
    createLspPlugin({ lspService, lspConfig: lspConfigOf(config) }).setup(restrictedKernel);
    await assert.rejects(
      () => restrictedKernel.call('lsp', { operation: 'diagnostics', filePath: 'demo.ts' }),
      /permission_external_access_requires_full_access/,
    );

    const kernel = createKernel({
      config,
      permission: createPermissionContext('full-access', 'unrestricted', {
        filesystemRead: 'full',
        filesystemWrite: 'full',
        network: 'full',
        process: 'full',
      }),
    });
    createLspPlugin({ lspService, lspConfig: lspConfigOf(config) }).setup(kernel);

    const def = await kernel.call('lsp', {
      operation: 'goToDefinition',
      filePath: 'demo.ts',
      line: 3,
      column: 21,
    }) as { total: number; locations: { path: string; line: number; column: number }[] };
    assert.equal(def.total, 1);
    assert.deepEqual(def.locations[0], { path: 'demo.ts', line: 1, column: 10, endLine: 1, endColumn: 15 });

    const hover = await kernel.call('lsp', {
      operation: 'hover',
      filePath: 'demo.ts',
      line: 3,
      column: 21,
    }) as { text: string; range?: { start: { line: number; character: number } } };
    assert.match(hover.text, /function greet/);
    // 1-based input (3, 21) -> 0-based (2, 20) -> returned 1-based (3, 21)
    assert.deepEqual(hover.range?.start, { line: 3, character: 21 });

    const diag = await kernel.call('lsp', {
      operation: 'diagnostics',
      filePath: 'demo.ts',
    }) as { total: number; diagnostics: { severity: string; line: number; column: number; code?: string }[] };
    assert.equal(diag.total, 1);
    assert.equal(diag.diagnostics[0]?.severity, 'error');
    assert.equal(diag.diagnostics[0]?.line, 3);
    assert.equal(diag.diagnostics[0]?.code, 'E001');

    // Missing line/column for navigation operation must fail validation.
    await assert.rejects(
      () => kernel.call('lsp', { operation: 'goToDefinition', filePath: 'demo.ts' }),
      /tool_args_invalid/,
    );
  } finally {
    await lspService.close();
    await rm(workspace, { recursive: true, force: true });
  }
});
