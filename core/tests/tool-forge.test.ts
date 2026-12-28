import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createForgeService, createGitHubForgeProvider } from '../dist/forge/index.js';
import { createKernel } from '../dist/kernel/kernel.js';
import { createPermissionContext, DEFAULT_PERMISSION_CONTEXT } from '../dist/kernel/permission.js';
import { createDecisionChain } from '../dist/kernel/policy.js';
import { discoverTemplates, expandTemplate, findTemplate, templateDirectories } from '../dist/kernel/templates.js';
import { createForgeTool } from '../dist/tools/forge.js';

test('shipped /task-to-pr template is discovered and forbids auto-merge', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ligule-t2p-'));
  try {
    const registry = await discoverTemplates(templateDirectories(tempRoot, tempRoot));
    const template = findTemplate(registry, 'task-to-pr');
    assert.ok(template, 'expected shipped task-to-pr template');
    assert.equal(template.layer, 'shipped');
    const expanded = await expandTemplate(template, 'add pagination');
    assert.ok(expanded.text.includes('add pagination'));
    assert.ok(expanded.text.toLowerCase().includes('never auto-merge'));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('forge write tool requires approval under ask policy and sends zero HTTP requests when denied', async () => {
  let requestCount = 0;
  const server = http.createServer((_req, res) => {
    requestCount += 1;
    res.statusCode = 201;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id: 1, html_url: 'http://127.0.0.1:${addr.port}/octo/repo/pull/1#issuecomment-1', body: 'ok', created_at: '2026-12-28T00:00:00Z' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('unexpected address');

  try {
    const forgeService = createForgeService([
      createGitHubForgeProvider({
        host: '127.0.0.1',
        baseUrl: `http://127.0.0.1:${addr.port}`,
        resolveToken: () => 'tok-test',
      }),
    ]);

    let approvalPrompts = 0;
    const chain = createDecisionChain({
      mode: 'ask',
      ask: async () => {
        approvalPrompts += 1;
        return false;
      },
    });
    const permission = createPermissionContext('workspace-write', 'unrestricted', DEFAULT_PERMISSION_CONTEXT.capabilities);
    const kernel = createKernel({ permission, policy: chain });
    const dispose = createForgeTool({ forgeService }).setup(kernel);
    try {
      const toolNames = kernel.list();
      assert.ok(toolNames.includes('forge_create_pr'));
      assert.ok(toolNames.includes('forge_comment_pr'));
      assert.ok(toolNames.includes('forge_reply_review'));
      assert.ok(!toolNames.some((name) => name.includes('merge')), 'merge tool must never be exposed');

      await assert.rejects(() => kernel.call('forge_comment_pr', {
        url: `http://127.0.0.1:${addr.port}/octo/repo/pull/1`,
        body: 'should not send',
      }, { sessionId: 's1', callId: 'c1', runId: 'r1' }));

      assert.equal(approvalPrompts, 1);
      assert.equal(requestCount, 0);
    } finally {
      if (typeof dispose === 'function') dispose();
    }

    // Network-disabled session must block even read Forge tools with zero HTTP calls
    const offlineKernel = createKernel({
      permission: createPermissionContext('workspace-write', 'disabled', DEFAULT_PERMISSION_CONTEXT.capabilities),
      policy: createDecisionChain({ mode: 'never' }),
    });
    const disposeOffline = createForgeTool({ forgeService }).setup(offlineKernel);
    try {
      await assert.rejects(
        () => offlineKernel.call('forge_read_pr', {
          url: `http://127.0.0.1:${addr.port}/octo/repo/pull/1`,
        }, { sessionId: 's2', callId: 'c2', runId: 'r2' }),
        (error: { code?: string }) => error.code === 'permission_network_denied',
      );
      assert.equal(requestCount, 0);
    } finally {
      if (typeof disposeOffline === 'function') disposeOffline();
    }

    // auto policy must STILL prompt for manual approval on Forge write tools (never auto-approved)
    let autoPrompts = 0;
    const autoKernel = createKernel({
      permission: createPermissionContext('workspace-write', 'unrestricted', DEFAULT_PERMISSION_CONTEXT.capabilities),
      policy: createDecisionChain({
        mode: 'auto',
        ask: async () => {
          autoPrompts += 1;
          return false;
        },
      }),
    });
    const disposeAuto = createForgeTool({ forgeService }).setup(autoKernel);
    try {
      await assert.rejects(() => autoKernel.call('forge_comment_pr', {
        url: `http://127.0.0.1:${addr.port}/octo/repo/pull/1`,
        body: 'must ask even in auto',
      }, { sessionId: 's3', callId: 'c3', runId: 'r3' }));
      assert.equal(autoPrompts, 1);
      assert.equal(requestCount, 0);
    } finally {
      if (typeof disposeAuto === 'function') disposeAuto();
    }

    // read-only profile must reject Forge write tools before approval with permission_read_only
    let readOnlyPrompts = 0;
    const readOnlyKernel = createKernel({
      permission: createPermissionContext('read-only', 'unrestricted', DEFAULT_PERMISSION_CONTEXT.capabilities),
      policy: createDecisionChain({
        mode: 'ask',
        ask: async () => {
          readOnlyPrompts += 1;
          return true;
        },
      }),
    });
    const disposeReadOnly = createForgeTool({ forgeService }).setup(readOnlyKernel);
    try {
      await assert.rejects(
        () => readOnlyKernel.call('forge_comment_pr', {
          url: `http://127.0.0.1:${addr.port}/octo/repo/pull/1`,
          body: 'blocked in read-only',
        }, { sessionId: 's4', callId: 'c4', runId: 'r4' }),
        (error: { code?: string }) => error.code === 'permission_read_only',
      );
      assert.equal(readOnlyPrompts, 0);
      assert.equal(requestCount, 0);
    } finally {
      if (typeof disposeReadOnly === 'function') disposeReadOnly();
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
