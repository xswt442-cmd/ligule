import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createConfig } from '../dist/config.js';
import { createKernel } from '../dist/kernel/kernel.js';
import { createPermissionContext } from '../dist/kernel/permission.js';
import { createLspService, lspConfigOf } from '../dist/lsp/index.js';
import { collectPostEditDiagnostics } from '../dist/tools/lsp.js';
import { editTool, writeTool } from '../dist/tools/write.js';

const MOCK_SERVER = fileURLToPath(new URL('./helpers/fake-lsp-server.mjs', import.meta.url));

function makeKernel(config: ReturnType<typeof createConfig>, lspService: ReturnType<typeof createLspService>) {
  const lspConfig = lspConfigOf(config);
  const kernel = createKernel({
    config,
    permission: createPermissionContext('workspace-write', 'policy', {
      filesystemRead: 'full',
      filesystemWrite: 'full',
      network: 'full',
      process: 'full',
    }),
    postEditDiagnostics: () => (input) => collectPostEditDiagnostics(lspService, {
      ...input,
      timeoutMs: lspConfig.postEditDiagnosticsTimeoutMs,
      maxItems: lspConfig.maxDiagnosticsPerFile,
    }),
  });
  kernel.register(writeTool);
  kernel.register(editTool);
  return kernel;
}

test('edit does not cold-start LSP when no server is running', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'ligule-write-diag-cold-'));
  await writeFile(join(workspace, 'a.ts'), 'export const x = 1;\n', 'utf8');
  const config = createConfig({
    user: {
      workspaceRoot: workspace,
      boundary: workspace,
      lsp: {
        servers: [{
          languageId: 'typescript',
          extensions: ['.ts'],
          command: process.execPath,
          args: [MOCK_SERVER, 'normal'],
        }],
      },
    },
  });
  const lspService = createLspService({ config: lspConfigOf(config), isTrusted: async () => true });
  try {
    const kernel = makeKernel(config, lspService);
    const res = await kernel.call('edit', {
      path: 'a.ts',
      changes: [{ oldText: 'const x = 1;', newText: 'const x = 2; // ERROR_HERE' }],
    }) as { text: string; diagnostics?: unknown };
    assert.equal(res.diagnostics, undefined);
    assert.equal(lspService.hasActiveSession(workspace, 'a.ts'), false);
    assert.match(await readFile(join(workspace, 'a.ts'), 'utf8'), /ERROR_HERE/);
  } finally {
    await lspService.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test('edit attaches truncated incremental diagnostics when LSP is running', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'ligule-write-diag-hot-'));
  const filePath = join(workspace, 'many.ts');
  await writeFile(filePath, 'export const start = 0;\n', 'utf8');
  const config = createConfig({
    user: {
      workspaceRoot: workspace,
      boundary: workspace,
      lsp: {
        maxDiagnosticsPerFile: 20,
        postEditDiagnosticsTimeoutMs: 2000,
        servers: [{
          languageId: 'typescript',
          extensions: ['.ts'],
          command: process.execPath,
          args: [MOCK_SERVER, 'normal'],
        }],
      },
    },
  });
  const lspService = createLspService({ config: lspConfigOf(config), isTrusted: async () => true });
  try {
    // Warm up LSP session first.
    await lspService.syncFile({ filePath: 'many.ts', workspaceRoot: workspace, boundary: workspace });
    assert.equal(lspService.hasActiveSession(workspace, 'many.ts'), true);

    const kernel = makeKernel(config, lspService);
    const errorLines = Array.from({ length: 25 }, (_, i) => `const e${i} = 1; // ERROR_HERE`).join('\n');
    const res = await kernel.call('edit', {
      path: 'many.ts',
      changes: [{ oldText: 'export const start = 0;', newText: errorLines }],
    }) as {
      text: string;
      diagnostics?: { status: string; total: number; shown: number; truncated: boolean; items: unknown[] };
    };

    assert.ok(res.diagnostics !== undefined);
    assert.equal(res.diagnostics.status, 'ok');
    assert.equal(res.diagnostics.total, 25);
    assert.equal(res.diagnostics.shown, 20);
    assert.equal(res.diagnostics.truncated, true);
    assert.equal(res.diagnostics.items.length, 20);
    assert.match(res.text, /20 of 25 shown, truncated/);
  } finally {
    await lspService.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test('edit preserves file write when post-edit diagnostics time out', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'ligule-write-diag-timeout-'));
  const filePath = join(workspace, 'slow.ts');
  await writeFile(filePath, 'export const a = 1;\n', 'utf8');
  const config = createConfig({
    user: {
      workspaceRoot: workspace,
      boundary: workspace,
      lsp: {
        postEditDiagnosticsTimeoutMs: 150,
        servers: [{
          languageId: 'typescript',
          extensions: ['.ts'],
          command: process.execPath,
          args: [MOCK_SERVER, 'slow-diagnostics'],
        }],
      },
    },
  });
  const lspService = createLspService({ config: lspConfigOf(config), isTrusted: async () => true });
  try {
    await lspService.syncFile({ filePath: 'slow.ts', workspaceRoot: workspace, boundary: workspace });
    const kernel = makeKernel(config, lspService);
    const res = await kernel.call('edit', {
      path: 'slow.ts',
      changes: [{ oldText: 'const a = 1;', newText: 'const a = 99; // ERROR_HERE' }],
    }) as { text: string; diagnostics?: { status: string; reason?: string } };

    // File edit MUST succeed even though diagnostics timed out.
    assert.match(await readFile(filePath, 'utf8'), /const a = 99;/);
    assert.equal(res.diagnostics?.status, 'unavailable');
    assert.equal(res.diagnostics?.reason, 'diagnostics_timeout');
    assert.match(res.text, /Diagnostics unavailable/);
  } finally {
    await lspService.close();
    await rm(workspace, { recursive: true, force: true });
  }
});
