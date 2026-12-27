import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CodemodeSandbox, parseCodemodeSource } from '../dist/codemode/index.js';

describe('parseCodemodeSource', () => {
  it('parses a valid first-line @options directive and preserves line numbers', () => {
    const input = [
      '// @options: {"max_output_tokens": 1200, "timeout_ms": 5000}',
      'const x = 1;',
      'return x;',
    ].join('\n');
    const parsed = parseCodemodeSource(input);
    assert.equal(parsed.hasOptionsDirective, true);
    assert.deepEqual(parsed.options, { max_output_tokens: 1200, timeout_ms: 5000 });
    assert.equal(parsed.code.split('\n').length, 3);
    assert.equal(parsed.code.split('\n')[0], '');
    assert.equal(parsed.code.split('\n')[1], 'const x = 1;');
  });

  it('rejects non-first-line @options, unknown keys, invalid ranges, and empty body', () => {
    assert.throws(
      () => parseCodemodeSource('const a = 1;\n// @options: {"timeout_ms": 1000}'),
      /codemode_source_invalid/,
    );
    assert.throws(
      () => parseCodemodeSource('// @options: {"unknown_field": 1}\nreturn 1;'),
      /codemode_source_invalid/,
    );
    assert.throws(
      () => parseCodemodeSource('// @options: {"timeout_ms": 0}\nreturn 1;'),
      /codemode_source_invalid/,
    );
    assert.throws(
      () => parseCodemodeSource('// @options: {"timeout_ms": 1000}\n   \n'),
      /codemode_source_invalid/,
    );
    assert.throws(
      () => parseCodemodeSource('// @options: not-json\nreturn 1;'),
      /codemode_source_invalid/,
    );
  });
});

describe('CodemodeSandbox', () => {
  it('executes top-level await orchestrating multiple async tool calls and returns only summary', async () => {
    const sandbox = new CodemodeSandbox({ maxConcurrency: 2 });
    const seenCalls: string[] = [];
    const result = await sandbox.execute({
      source: [
        'let total = 0;',
        'for (const item of [1, 2, 3]) {',
        '  const res = await tools.lookup({ id: item });',
        '  total += res.value;',
        '}',
        'const bracket = await tools["echo-tool"]({ ok: true });',
        'console.log("tools:", ALL_TOOLS.length);',
        'text("done");',
        'return { total, bracket, toolNames: ALL_TOOLS.map(t => t.name) };',
      ].join('\n'),
      tools: [
        { name: 'lookup', description: 'Return value for id' },
        { name: 'echo-tool', description: 'Echo payload' },
      ],
      callTool: async (name, args) => {
        seenCalls.push(name);
        if (name === 'lookup') {
          const id = (args as { id: number }).id;
          return { value: id * 10, giantIntermediatePayload: 'x'.repeat(1000) };
        }
        return args;
      },
    });

    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.equal(result.exited, false);
    assert.equal(result.toolCallCount, 4);
    assert.deepEqual(seenCalls, ['lookup', 'lookup', 'lookup', 'echo-tool']);
    assert.deepEqual(result.returnValue, {
      total: 60,
      bracket: { ok: true },
      toolNames: ['lookup', 'echo-tool'],
    });
    assert.equal(result.output, 'tools: 2\ndone');
    assert.equal(sandbox.activeWorkers, 0);
  });

  it('propagates tool errors into script Error instances', async () => {
    const sandbox = new CodemodeSandbox();
    const result = await sandbox.execute({
      source: `
        try {
          await tools.failTool({});
          return 'unexpected';
        } catch (err) {
          return { caught: true, message: err.message };
        }
      `,
      tools: [{ name: 'failTool', description: 'Always fails' }],
      callTool: async () => {
        throw new Error('permission_denied: blocked by policy');
      },
    });

    assert.equal(result.ok, true);
    assert.deepEqual(result.returnValue, {
      caught: true,
      message: 'permission_denied: blocked by policy',
    });
  });

  it('blocks Node.js globals, timers, WebAssembly, and dynamic import()', async () => {
    const sandbox = new CodemodeSandbox();
    const result = await sandbox.execute({
      source: `
        const checks = {
          process: typeof process,
          require: typeof require,
          fetch: typeof fetch,
          fs: typeof fs,
          setTimeout: typeof setTimeout,
          setInterval: typeof setInterval,
          WebAssembly: typeof WebAssembly,
        };
        let importFailed = false;
        try {
          await import('node:fs');
        } catch {
          importFailed = true;
        }
        return { checks, importFailed };
      `,
      tools: [],
      callTool: async () => undefined,
    });

    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.deepEqual(result.returnValue, {
      checks: {
        process: 'undefined',
        require: 'undefined',
        fetch: 'undefined',
        fs: 'undefined',
        setTimeout: 'undefined',
        setInterval: 'undefined',
        WebAssembly: 'undefined',
      },
      importFailed: true,
    });
  });

  it('preserves stack trace line numbers when @options directive is stripped', async () => {
    const sandbox = new CodemodeSandbox();
    const result = await sandbox.execute({
      source: [
        '// @options: {"timeout_ms": 5000}',
        'const a = 1;',
        'const b = 2;',
        'throw new Error("boom_at_line_4");',
      ].join('\n'),
      filename: 'trace.js',
      tools: [],
      callTool: async () => undefined,
    });

    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'codemode_runtime_error');
    assert.match(result.error?.stack ?? '', /trace\.js:4/);
  });

  it('terminates infinite loops within timeoutMs and releases concurrency slot after worker exit', async () => {
    const sandbox = new CodemodeSandbox({ maxConcurrency: 1, maxTimeoutMs: 5000 });
    const started = Date.now();
    const result = await sandbox.execute({
      source: 'while (true) {}',
      timeoutMs: 250,
      tools: [],
      callTool: async () => undefined,
    });
    const elapsed = Date.now() - started;

    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'codemode_timeout');
    assert.ok(elapsed < 3000, `expected termination well before 3000ms, got ${elapsed}ms`);
    assert.equal(sandbox.activeWorkers, 0);

    const followUp = await sandbox.execute({
      source: 'return "recovered";',
      tools: [],
      callTool: async () => undefined,
    });
    assert.equal(followUp.ok, true);
    assert.equal(followUp.returnValue, 'recovered');
    assert.equal(sandbox.activeWorkers, 0);
  });

  it('rejects memory bombs at memoryLimitBytes with codemode_oom', async () => {
    const sandbox = new CodemodeSandbox({ memoryLimitBytes: 4 * 1024 * 1024 });
    const result = await sandbox.execute({
      source: `
        const chunks = [];
        while (true) {
          chunks.push(new Uint8Array(1024 * 1024));
        }
      `,
      timeoutMs: 15_000,
      tools: [],
      callTool: async () => undefined,
    });

    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'codemode_oom');
    assert.equal(result.storeWrites, undefined);
    assert.equal(sandbox.activeWorkers, 0);
  });

  it('detects deadlocked never-settling promises immediately', async () => {
    const sandbox = new CodemodeSandbox();
    const started = Date.now();
    const result = await sandbox.execute({
      source: 'await new Promise(() => {});',
      timeoutMs: 10_000,
      tools: [],
      callTool: async () => undefined,
    });
    const elapsed = Date.now() - started;

    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'codemode_deadlock');
    assert.ok(elapsed < 2000, `expected fast deadlock detection, got ${elapsed}ms`);
  });

  it('enforces store/load bounds and omits storeWrites on failed scripts', async () => {
    const sandbox = new CodemodeSandbox();

    const okRun = await sandbox.execute({
      source: `
        const prev = load('count');
        store('count', prev + 1);
        store('old', undefined);
        return { prev, next: load('count'), isDeleted: load('old') === undefined };
      `,
      storeSnapshot: { count: 2, old: 'bye' },
      tools: [],
      callTool: async () => undefined,
    });
    assert.equal(okRun.ok, true);
    assert.deepEqual(okRun.returnValue, { prev: 2, next: 3, isDeleted: true });
    assert.deepEqual(okRun.storeWrites, { set: { count: 3 }, delete: ['old'] });

    const failedRun = await sandbox.execute({
      source: `
        store('shouldNotCommit', 123);
        throw new Error('abort');
      `,
      tools: [],
      callTool: async () => undefined,
    });
    assert.equal(failedRun.ok, false);
    assert.equal(failedRun.storeWrites, undefined);

    const tooBigValue = await sandbox.execute({
      source: `
        store('huge', 'x'.repeat(260 * 1024));
      `,
      tools: [],
      callTool: async () => undefined,
    });
    assert.equal(tooBigValue.ok, false);
    assert.equal(tooBigValue.error?.code, 'codemode_store_limit');
    assert.equal(tooBigValue.storeWrites, undefined);

    const tooBigTotal = await sandbox.execute({
      source: `
        for (let i = 0; i < 6; i += 1) {
          store('k' + i, 'x'.repeat(200 * 1024));
        }
      `,
      tools: [],
      callTool: async () => undefined,
    });
    assert.equal(tooBigTotal.ok, false);
    assert.equal(tooBigTotal.error?.code, 'codemode_store_limit');
    assert.equal(tooBigTotal.storeWrites, undefined);
  });

  it('supports exit() preserving accumulated output and storeWrites', async () => {
    const sandbox = new CodemodeSandbox();
    const result = await sandbox.execute({
      source: `
        text('before');
        store('saved', true);
        exit();
        text('after');
        store('never', true);
      `,
      tools: [],
      callTool: async () => undefined,
    });
    assert.equal(result.ok, true);
    assert.equal(result.exited, true);
    assert.equal(result.output, 'before');
    assert.deepEqual(result.storeWrites, { set: { saved: true }, delete: [] });
  });

  it('accepts base64 data images and rejects remote URLs', async () => {
    const sandbox = new CodemodeSandbox();
    const tinyPng = 'data:image/png;base64,iVBORw0KGgo=';
    const ok = await sandbox.execute({
      source: `
        image('${tinyPng}');
        return 'ok';
      `,
      tools: [],
      callTool: async () => undefined,
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.images.length, 1);
    assert.equal(ok.images[0]?.mediaType, 'image/png');

    const bad = await sandbox.execute({
      source: `
        image('https://example.com/pixel.png');
      `,
      tools: [],
      callTool: async () => undefined,
    });
    assert.equal(bad.ok, false);
    assert.match(bad.error?.message ?? '', /remote URLs are rejected/i);
  });

  it('accounts exact serialized JSON overhead in store() budget and bounds deletedKeys', async () => {
    const sandbox = new CodemodeSandbox();
    // Exact boundary test: 4 keys x 262139 chars fits raw key+value sum,
    // but exceeds 1 MiB once quotes, colons, commas, and outer braces are counted.
    const exactJsonOver = await sandbox.execute({
      source: `
        store('a', 'x'.repeat(262139));
        store('b', 'x'.repeat(262139));
        store('c', 'x'.repeat(262139));
        store('d', 'x'.repeat(262139));
      `,
      tools: [],
      callTool: async () => undefined,
    });
    assert.equal(exactJsonOver.ok, false);
    assert.equal(exactJsonOver.error?.code, 'codemode_store_limit');

    // Deleting non-existent or newly-created-then-deleted keys must NOT pollute deletedKeys.
    const deletes = await sandbox.execute({
      source: `
        store('missing1', undefined);
        store('missing2', undefined);
        store('temp', 'value');
        store('temp', undefined);
        store('existing', undefined);
        return 'done';
      `,
      storeSnapshot: { existing: 'keep-until-deleted' },
      tools: [],
      callTool: async () => undefined,
    });
    assert.equal(deletes.ok, true);
    assert.deepEqual(deletes.storeWrites, { set: {}, delete: ['existing'] });
  });

  it('waits for in-flight host tool calls to settle before resolving', async () => {
    const sandbox = new CodemodeSandbox();
    let settled = false;
    const result = await sandbox.execute({
      source: `
        // Fire without awaiting; sandbox must wait for the host call to settle before returning.
        void tools.slowOp({});
        return 'early';
      `,
      tools: [{ name: 'slowOp', description: 'slow host call' }],
      callTool: async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
        settled = true;
        return { done: true };
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.returnValue, 'early');
    assert.equal(settled, true, 'host tool call must finish settling before sandbox.execute() resolves');
    assert.equal(sandbox.activeWorkers, 0);
  });
});
