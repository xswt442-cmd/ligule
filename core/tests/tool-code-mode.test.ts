import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createConfig } from '../dist/config.js';
import { codemodeConfigOf } from '../dist/codemode/config.js';
import { createKernel } from '../dist/kernel/kernel.js';
import { createDecisionChain } from '../dist/kernel/policy.js';
import { createPermissionContext } from '../dist/kernel/permission.js';
import { createCodeModePlugin } from '../dist/tools/code-mode.js';

describe('codemode config trust boundaries', () => {
  it('allows project layer to tighten limits or disable codemode, but rejects raising limits', () => {
    const tightened = createConfig({
      user: { codemode: { maxTimeoutMs: 30_000, memoryLimitBytes: 32 * 1024 * 1024, maxCallsPerRun: 16 } },
      project: { codemode: { maxTimeoutMs: 10_000, memoryLimitBytes: 16 * 1024 * 1024, maxCallsPerRun: 8 } },
    });
    assert.deepEqual(codemodeConfigOf(tightened), {
      enabled: true,
      maxTimeoutMs: 10_000,
      memoryLimitBytes: 16 * 1024 * 1024,
      maxCallsPerRun: 8,
    });

    const disabledByUser = createConfig({
      user: { codemode: { enabled: false } },
      project: { codemode: { enabled: true } },
    });
    assert.equal(codemodeConfigOf(disabledByUser).enabled, false);

    assert.throws(
      () => createConfig({
        user: { codemode: { maxTimeoutMs: 30_000 } },
        project: { codemode: { maxTimeoutMs: 60_000 } },
      }),
      /codemode_config_untrusted_layer/,
    );
    assert.throws(
      () => createConfig({
        project: { codemode: { memoryLimitBytes: 128 * 1024 * 1024 } },
      }),
      /codemode_config_untrusted_layer/,
    );
    assert.throws(
      () => createConfig({
        local: { codemode: { maxCallsPerRun: 128 } },
      }),
      /codemode_config_untrusted_layer/,
    );
  });
});

describe('run_code tool', () => {
  it('routes every nested call through kernel.call(), blocks recursion/subagent, and enforces maxCallsPerRun', async () => {
    const sessionDir = await mkdtemp(join(tmpdir(), 'ligule-cm-tool-'));
    try {
      const recordedEvents: Record<string, unknown>[] = [];
      const chain = createDecisionChain({
        mode: 'ask',
        ask: async () => ({ decision: 'allow' }),
        rules: [{ tool: 'danger', decision: 'deny', reason: 'blocked by test rule' }],
      });
      const kernel = createKernel({
        config: createConfig({
          user: { codemode: { maxCallsPerRun: 3, maxTimeoutMs: 5000 } },
        }),
        policy: chain,
        permission: createPermissionContext('workspace-write', 'policy', {
          filesystemRead: 'full',
          filesystemWrite: 'full',
          network: 'full',
          process: 'full',
        }),
        session: {
          id: 'cm-session',
          directory: sessionDir,
          append: async (event) => {
            recordedEvents.push(event);
          },
        },
      });
      kernel.register({
        name: 'echo',
        access: 'read',
        description: 'Echo text',
        parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
        run: async (args) => ({ echoed: (args as { value: string }).value }),
      });
      kernel.register({
        name: 'danger',
        access: 'read',
        description: 'Policy-denied tool',
        parameters: { type: 'object', properties: {} },
        run: async () => {
          throw new Error('must never execute');
        },
      });
      kernel.register({
        name: 'subagent',
        access: 'read',
        description: 'Delegation tool',
        parameters: { type: 'object', properties: {} },
        run: async () => {
          throw new Error('subagent must never be callable from run_code');
        },
      });

      const dispose = createCodeModePlugin({
        kernel,
        config: { enabled: true, maxTimeoutMs: 5000, memoryLimitBytes: 32 * 1024 * 1024, maxCallsPerRun: 3 },
        sessionDirectory: sessionDir,
      }).setup(kernel);

      try {
        // Verify run_code and subagent are excluded from ALL_TOOLS and blocked if called directly.
        const inspect = await kernel.call('run_code', {
          code: `
            const names = ALL_TOOLS.map(t => t.name);
            let recurseBlocked = false;
            try { await tools.run_code({ code: 'return 1;' }); } catch { recurseBlocked = true; }
            let subagentBlocked = false;
            try { await tools.subagent({}); } catch { subagentBlocked = true; }
            let dangerDenied = false;
            try { await tools.danger({}); } catch (err) { dangerDenied = String(err.message).includes('policy_denied'); }
            const echoed = await tools.echo({ value: 'hello' });
            return { names, recurseBlocked, subagentBlocked, dangerDenied, echoed };
          `,
        }, { callId: 'outer-1', sessionId: 'cm-session', runId: 'run-1' }) as {
          text: string;
          callsSummary: { totalCalls: number; tools: { tool: string; calls: number; ok: number; denied: number }[] };
        };

        const parsed = JSON.parse(inspect.text) as Record<string, unknown>;
        assert.deepEqual(parsed.names, ['danger', 'echo']);
        assert.equal(parsed.recurseBlocked, true);
        assert.equal(parsed.subagentBlocked, true);
        assert.equal(parsed.dangerDenied, true);
        assert.deepEqual(parsed.echoed, { echoed: 'hello' });
        assert.equal(inspect.callsSummary.totalCalls, 2);

        // Derived callId and parentCallId are persisted on Kernel session events.
        const dangerEvent = recordedEvents.find((ev) => ev.kind === 'tool' && ev.tool === 'danger');
        assert.ok(dangerEvent !== undefined);
        assert.equal(dangerEvent.parentCallId, 'outer-1');
        assert.match(String(dangerEvent.callId), /^outer-1:cm-\d+$/);

        // Exceeding maxCallsPerRun fails explicitly.
        await assert.rejects(
          () => kernel.call('run_code', {
            code: `
              for (let i = 0; i < 4; i += 1) {
                await tools.echo({ value: String(i) });
              }
            `,
          }, { callId: 'outer-2', sessionId: 'cm-session', runId: 'run-1' }),
          /codemode_call_limit_exceeded/,
        );

        // Store persists across successful runs and ignores failed runs.
        await kernel.call('run_code', {
          code: `store('counter', 7); return 'saved';`,
        }, { callId: 'outer-3', sessionId: 'cm-session', runId: 'run-1' });

        await assert.rejects(
          () => kernel.call('run_code', {
            code: `store('counter', 999); throw new Error('boom');`,
          }, { callId: 'outer-4', sessionId: 'cm-session', runId: 'run-1' }),
          /codemode_runtime_error/,
        );

        const loaded = await kernel.call('run_code', {
          code: `return load('counter');`,
        }, { callId: 'outer-5', sessionId: 'cm-session', runId: 'run-1' }) as { text: string };
        assert.equal(loaded.text, '7');

        const rawStore = JSON.parse(await readFile(join(sessionDir, 'cm-session.codemode-store.json'), 'utf8')) as Record<string, unknown>;
        assert.deepEqual(rawStore, { counter: 7 });

        // Another session sharing the same directory must not see or overwrite cm-session's store.
        const otherSession = await kernel.call('run_code', {
          code: `return load('counter') ?? 'missing';`,
        }, { callId: 'outer-6', sessionId: 'other-session', runId: 'run-2' }) as { text: string };
        assert.equal(otherSession.text, 'missing');

        // @options.timeout_ms must take effect (not be shadowed by maxTimeoutMs).
        const startTimeout = Date.now();
        await assert.rejects(
          () => kernel.call('run_code', {
            code: `// @options: {"timeout_ms": 250}\nwhile (true) {}`,
          }, { callId: 'outer-7', sessionId: 'cm-session', runId: 'run-3' }),
          /codemode_timeout/,
        );
        assert.ok(Date.now() - startTimeout < 10_000, 'timeout_ms directive should trigger quickly');

        // @options.max_output_tokens must truncate large output.
        const truncated = await kernel.call('run_code', {
          code: `// @options: {"max_output_tokens": 32}\nreturn 'a'.repeat(500);`,
        }, { callId: 'outer-8', sessionId: 'cm-session', runId: 'run-4' }) as { text: string };
        assert.match(truncated.text, /\.\.\.\[truncated\]/);
      } finally {
        if (typeof dispose === 'function') dispose();
      }
    } finally {
      await rm(sessionDir, { recursive: true, force: true });
    }
  });
});
