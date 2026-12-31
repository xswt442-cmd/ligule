import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHost } from '../dist/host/host.js';
import { createConfig } from '../dist/kernel/config.js';
import { createPermissionContext } from '../dist/kernel/permission.js';
import { collectParentRunCallIds, flatten } from '../dist/session/compaction.js';
import type { SessionEvent } from '../dist/session/format.js';

test('P11 A4: flatten preserves cross-block subrun tool results when given full-session parentRunCalls', () => {
  const block1: SessionEvent[] = [
    {
      seq: 1,
      ts: '2026-01-01T00:00:00.000Z',
      kind: 'user',
      text: 'subrun task',
      run: { id: 'sub-1', origin: 'internal', parentage: { callId: 'parent-sub-call-1', parentRunId: 'root-1' } },
    },
  ];
  const block2: SessionEvent[] = [
    {
      seq: 2,
      ts: '2026-01-01T00:00:01.000Z',
      kind: 'tool',
      tool: 'read_file',
      callId: 'c-sub',
      parentCallId: 'parent-sub-call-1',
      result: { content: 'SUBRUN_VISIBLE_RESULT', failed: false },
    },
    {
      seq: 3,
      ts: '2026-01-01T00:00:02.000Z',
      kind: 'tool',
      tool: 'read_file',
      callId: 'c-nested',
      parentCallId: 'non-parent-run-call',
      result: { content: 'NESTED_INTERNAL_HIDDEN', failed: false },
    },
  ];
  const fullHistory = [...block1, ...block2];
  const parentRunCalls = collectParentRunCallIds(fullHistory);
  const rendered = flatten(block2, parentRunCalls);
  assert.match(rendered, /SUBRUN_VISIBLE_RESULT/);
  assert.doesNotMatch(rendered, /NESTED_INTERNAL_HIDDEN/);

  // Without full-session parentRunCalls, block2 alone hides the subrun tool result.
  const withoutFull = flatten(block2);
  assert.doesNotMatch(withoutFull, /SUBRUN_VISIBLE_RESULT/);
});

test('P11 R10: Host adversarial review with explicit empty or non-empty diff runs zero write turns', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ligule-p11-r10-'));
  try {
    const ws = join(root, 'ws');
    await mkdir(ws, { recursive: true });
    const targetFile = join(ws, 'app.ts');
    await writeFile(targetFile, 'export const v = 1;\n', 'utf8');

    let modelCalls = 0;
    const provider = {
      name: 'mock',
      model: 'mock-model',
      withModel() { return this; },
      withGeneration() { return this; },
      async *stream() {
        modelCalls += 1;
        yield {
          type: 'text' as const,
          text: JSON.stringify({
            verdict: 'changes_requested',
            summary: 'Found one issue',
            findings: [{
              id: 'F-1',
              severity: 'must_fix',
              file: 'app.ts',
              line: 1,
              summary: 'Use v = 2',
              problem: 'Value is 1',
              fix: 'Change to 2',
              riskIfSkipped: 'Wrong constant exported',
            }],
          }),
        };
        yield { type: 'finish' as const, reason: 'stop' as const };
      },
    };
    const config = createConfig({
      user: {
        boundary: ws,
        workspaceRoot: ws,
        host: { sessionDirectory: join(root, 'sessions') },
      },
    });
    const permission = createPermissionContext('workspace-write', 'unrestricted', {
      filesystemRead: 'full', filesystemWrite: 'full', network: 'full', process: 'full',
    }, { profiles: { readOnly: 'full', workspaceWrite: 'full' } });
    const host = createHost({ config, provider, permission, permissionControl: true });
    const conn = { notify() {}, request: async () => ({ decision: 'deny' }) };
    try {
      const { sessionId } = await host.handle({ method: 'session.create', params: { projectRoot: ws } }, conn) as { sessionId: string };

      // Empty explicit diff is rejected at protocol boundary with zero model calls or writes.
      const beforeEmpty = modelCalls;
      await assert.rejects(
        () => host.handle({
          method: 'review.adversarial',
          params: {
            sessionId,
            objective: 'verify zero writes on empty explicit diff',
            diff: '',
            autoFix: true,
            maxRounds: 2,
          },
        }, conn),
        (err: unknown) => (err as { code?: string }).code === 'protocol_args_invalid',
      );
      assert.equal(modelCalls - beforeEmpty, 0);
      assert.equal(await readFile(targetFile, 'utf8'), 'export const v = 1;\n');

      // Non-empty explicit diff runs exactly one review round and zero write/fix turns.
      const beforeCalls = modelCalls;
      const result = await host.handle({
        method: 'review.adversarial',
        params: {
          sessionId,
          objective: 'verify zero writes on explicit diff',
          diff: 'diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-export const v = 1;\n+export const v = 1;\n',
          autoFix: true,
          maxRounds: 2,
        },
      }, conn) as {
        autoFixStoppedReason?: string;
        findings?: { id: string }[];
        finalReview?: { findings?: { id: string }[] };
        rounds?: { findings?: { id: string }[] }[];
      };
      assert.equal(result.autoFixStoppedReason, 'review_diff_baseline_fixed');
      assert.equal(result.rounds?.length ?? 1, 1);
      const roundFindings = result.rounds?.[0]?.findings ?? result.finalReview?.findings ?? result.findings ?? [];
      assert.equal(roundFindings[0]?.id, 'F-1');
      assert.equal(modelCalls - beforeCalls, 1);
      assert.equal(await readFile(targetFile, 'utf8'), 'export const v = 1;\n');
    } finally {
      await host.release();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
