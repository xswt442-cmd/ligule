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

      const first = prompt.render().text;
      assert.equal(first.includes('ws-a/pref'), true);

      enabled = false;
      const disabled = prompt.render().text;
      assert.equal(disabled.includes('ws-a/pref'), false);

      enabled = true;
      const reenabled = prompt.render().text;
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
