import assert from 'node:assert/strict';
import { test } from 'node:test';
import { flatten } from '../dist/session/compaction.js';
import { projectModelView } from '../dist/session/session.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { mountMemoryIndexFragment } from '../dist/memory/prompt-index.js';
import { DEFAULT_MEMORY_CONFIG } from '../dist/memory/config.js';
import { createPromptAssembly } from '../dist/kernel/prompt.js';
import { DEFAULT_CODEMODE_CONFIG } from '../dist/codemode/config.js';
import { createConfig } from '../dist/config.js';
import { resultOf } from '../dist/kernel/result.js';
import { createMemoryTool } from '../dist/tools/memory.js';
import { exportMarkdown, exportRecordOf } from '../dist/host/export.js';
import { resolveRoleSelection } from '../dist/kernel/model-services.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('S2: flatten omits hidden nested tool payloads while keeping parent summary and subrun payloads', () => {
  const secret = 'HIDDEN_NESTED_PAYLOAD_DO_NOT_LEAK_TO_SUMMARY';
  const subrunVisible = 'VISIBLE_SUBRUN_RESULT_OK';
  const events = [
    { seq: 0, kind: 'user', text: 'check license length' },
    { seq: 1, kind: 'assistant', text: '', toolCalls: [{ id: 'rc-1', name: 'run_code', args: {} }] },
    { seq: 2, kind: 'tool', callId: 'rc-1:cm-1', parentCallId: 'rc-1', tool: 'read', result: { kind: 'result', failed: false, content: secret } },
    { seq: 3, kind: 'tool', callId: 'rc-1', tool: 'run_code', result: { kind: 'result', failed: false, content: '{"len":42}' } },
    { seq: 4, kind: 'user', text: 'child task', run: { runId: 'sub-1', parentage: { callId: 'sub-call-1' } } },
    { seq: 5, kind: 'tool', callId: 'sub-call-1:1', parentCallId: 'sub-call-1', tool: 'echo', result: { kind: 'result', failed: false, content: subrunVisible } },
  ] as Parameters<typeof flatten>[0];

  const modelView = JSON.stringify(projectModelView(events));
  const summaryInput = flatten(events);
  assert.equal(modelView.includes(secret), false);
  assert.equal(summaryInput.includes(secret), false);
  assert.equal(summaryInput.includes('{"len":42}'), true);
  assert.equal(summaryInput.includes(subrunVisible), true);
});

test('S3: dynamic memory index fragment reacts to runtime reload toggling enabled off and back on', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ligule-p3-mem-'));
  try {
    const db = openSqliteDatabase({ path: join(root, 'state.sqlite') });
    try {
      applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
      const now = Date.now();
      db.prepare(`
        INSERT INTO memory_items (id, scope, slug, title, summary, body, source_extraction_ids_json, pinned, usage_count, created_at, updated_at)
        VALUES ('m1', 'ws-a', 'pref', 'Preference', 'use strict ts', 'details', '[]', 0, 1, ?, ?);
      `).run(now, now);

      let enabled = true;
      const prompt = createPromptAssembly();
      mountMemoryIndexFragment(prompt, db, 'ws-a', () => ({ ...DEFAULT_MEMORY_CONFIG, enabled }));

      const first = prompt.render();
      assert.equal(first.includes('ws-a/pref'), true);

      enabled = false;
      const disabled = prompt.render();
      assert.equal(disabled.includes('ws-a/pref'), false);

      enabled = true;
      const reenabled = prompt.render();
      assert.equal(reenabled.includes('ws-a/pref'), true);
    } finally {
      db.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('codemode config merge reuses DEFAULT_CODEMODE_CONFIG limits', () => {
  assert.throws(
    () => createConfig({
      user: {},
      project: { codemode: { maxTimeoutMs: DEFAULT_CODEMODE_CONFIG.maxTimeoutMs + 1 } },
    }),
    (err: unknown) => (err as { code?: string }).code === 'codemode_config_untrusted_layer',
  );
  assert.throws(
    () => createConfig({
      user: {},
      project: { codemode: { maxCallsPerRun: DEFAULT_CODEMODE_CONFIG.maxCallsPerRun + 1 } },
    }),
    (err: unknown) => (err as { code?: string }).code === 'codemode_config_untrusted_layer',
  );
});

test('S4: resultOf preserves top-level images and callsSummary for code-mode image_result', () => {
  const ref = {
    kind: 'image' as const,
    version: 1 as const,
    id: '11111111-1111-4111-8111-111111111111',
    workspace: 'ws-a',
    sessionId: 'sess-1',
    source: 'file' as const,
    mimeType: 'image/png' as const,
    bytes: 67,
    width: 1,
    height: 1,
    sha256: 'a'.repeat(64),
    createdAt: '2026-12-29T00:00:00.000Z',
  };
  const summary = { totalCalls: 1, okCalls: 1, failedCalls: 0, deniedCalls: 0, tools: [] };
  const result = resultOf({
    kind: 'image_result',
    text: 'rendered png',
    images: [ref],
    callsSummary: summary,
  }) as Record<string, unknown>;
  assert.equal(result.content, 'rendered png');
  assert.deepEqual(result.images, [ref]);
  assert.deepEqual(result.callsSummary, summary);
});

test('S3: memory tool reads live config getter and disables immediately after reload', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ligule-p3-memtool-'));
  try {
    const db = openSqliteDatabase({ path: join(root, 'state.sqlite') });
    try {
      applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
      let enabled = true;
      const tool = createMemoryTool({
        config: () => ({ ...DEFAULT_MEMORY_CONFIG, enabled }),
        sqlite: db,
        workspaceIdentity: 'ws-a',
        memoriesDir: root,
        currentPermission: () => ({ profile: 'read-only', network: 'disabled', boundary: root } as never),
      } as unknown as Parameters<typeof createMemoryTool>[0]);
      const onRes = await tool.run({ action: 'status' });
      assert.equal(onRes.text.includes('memory enabled: true'), true);
      enabled = false;
      const offRes = await tool.run({ action: 'status' });
      assert.equal(offRes.text.includes('disabled'), true);
    } finally {
      db.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('R03: resolveRoleSelection selects routed primary over default selection when not explicit', () => {
  const modelConfig = {
    services: [
      { id: 'alpha', name: 'Alpha', api: 'messages', baseURL: 'https://alpha.example', apiKeyEnv: 'LIGULE_API_KEY', models: ['model-a'] },
      { id: 'beta', name: 'Beta', api: 'messages', baseURL: 'https://beta.example', apiKeyEnv: 'LIGULE_API_KEY', models: ['model-b'] },
      { id: 'gamma', name: 'Gamma', api: 'messages', baseURL: 'https://gamma.example', apiKeyEnv: 'LIGULE_API_KEY', models: ['model-c'] },
    ],
    selection: { provider: 'alpha', model: 'model-a' },
    routing: {
      primary: { provider: 'beta', model: 'model-b' },
      reviewer: { provider: 'gamma', model: 'model-c' },
    },
  };
  assert.deepEqual(resolveRoleSelection(modelConfig, 'primary'), { provider: 'beta', model: 'model-b' });
  assert.deepEqual(resolveRoleSelection(modelConfig, 'reviewer'), { provider: 'gamma', model: 'model-c' });
});

test('R04: markdown export reads top-level callsSummary on persisted run_code image results', () => {
  const md = exportMarkdown(
    [
      exportRecordOf({
        seq: 0,
        kind: 'tool',
        callId: 'rc-1',
        tool: 'run_code',
        result: {
          kind: 'image_result',
          failed: false,
          content: 'rendered png',
          callsSummary: {
            totalCalls: 2,
            durationMs: 123,
            tools: [{ tool: 'read_image', calls: 2, ok: 1, failed: 0, denied: 1 }],
          },
        },
      })!,
    ],
    { id: 's-exp', projectRoot: '/tmp/ws', createdAt: '2026-12-30T00:00:00.000Z' },
  );
  assert.equal(md.includes('共 2 次，耗时 123 ms'), true);
  assert.equal(md.includes('read_image：2 次（成功 1，失败 0，拒绝 1）'), true);
});
