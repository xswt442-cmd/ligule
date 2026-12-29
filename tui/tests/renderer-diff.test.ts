import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  createTerminalRenderer,
  diffLines,
  SYNC_OUTPUT_BEGIN,
  SYNC_OUTPUT_END,
  visibleWidth,
  wrapAnsiLine,
} from '../dist/tui/renderer/index.js';

describe('TUI differential line renderer', () => {
  it('updates only changed lines wrapped in CSI ? 2026 h/l without full-screen clear', () => {
    const prev = ['line 1', 'line 2', 'line 3'];
    const next = ['line 1', 'line 2 updated', 'line 3'];
    const patch = diffLines(prev, next, { syncOutput: true });
    assert.ok(patch.startsWith(SYNC_OUTPUT_BEGIN));
    assert.ok(patch.endsWith(SYNC_OUTPUT_END));
    assert.ok(patch.includes('\x1b[2;1H\x1b[2Kline 2 updated'));
    assert.ok(!patch.includes('line 1'));
    assert.ok(!patch.includes('line 3'));
    assert.ok(!patch.includes('\x1b[2J'));
  });

  it('emits empty patch when frame lines are identical', () => {
    assert.equal(diffLines(['a', 'b'], ['a', 'b'], { syncOutput: true }), '');
  });

  it('supports disabling synchronized output on unsupported terminals', () => {
    const patch = diffLines(['a'], ['b'], { syncOutput: false });
    assert.ok(!patch.includes(SYNC_OUTPUT_BEGIN));
    assert.ok(!patch.includes(SYNC_OUTPUT_END));
    assert.ok(patch.includes('\x1b[1;1H\x1b[2Kb'));
  });

  it('wraps CJK wide characters and ANSI SGR sequences accurately', () => {
    const colored = '\x1b[32m你好世界\x1b[0m';
    assert.equal(visibleWidth(colored), 8);
    const wrapped = wrapAnsiLine(colored, 4);
    assert.equal(wrapped.length, 2);
    assert.equal(visibleWidth(wrapped[0]!), 4);
    assert.equal(visibleWidth(wrapped[1]!), 4);
  });

  it('drives a virtual TTY buffer across incremental frames', () => {
    const writes: string[] = [];
    const renderer = createTerminalRenderer({
      stdout: {
        isTTY: true,
        columns: 80,
        rows: 24,
        write: (chunk: string) => { writes.push(chunk); },
      },
      syncOutput: true,
    });
    renderer.enter();
    renderer.renderFrame(['header', 'status: idle']);
    renderer.renderFrame(['header', 'status: running']);
    renderer.leave();

    assert.ok(writes.length >= 4);
    const secondFrame = writes[2]!;
    assert.ok(secondFrame.includes(SYNC_OUTPUT_BEGIN));
    assert.ok(secondFrame.includes('status: running'));
    assert.ok(!secondFrame.includes('header'));
  });

  it('relative mode only rewrites changed suffix lines instead of the unchanged prefix', () => {
    const prev = ['header', 'body 1', 'body 2', 'status: idle'];
    const next = ['header', 'body 1', 'body 2', 'status: running'];
    const patch = diffLines(prev, next, { relative: true, syncOutput: false, maxVisibleRows: 24 });
    assert.equal(patch, '\x1b[1F\x1b[2Kstatus: running\n');
    assert.ok(!patch.includes('header'));
    assert.ok(!patch.includes('body 1'));
  });

  it('completeFrame reconstructs virtual screen when synchronized output markers are absent', async () => {
    const { completeFrame } = await import('./helpers/frames.ts');
    const prev = ['header', 'old line 2', 'footer'];
    const next = ['header', 'new line 2', 'footer'];
    const f1 = diffLines([], prev, { relative: true, syncOutput: false });
    const f2 = diffLines(prev, next, { relative: true, syncOutput: false });
    const screen = completeFrame(f1 + f2);
    assert.ok(screen.includes('new line 2'));
    assert.ok(!screen.includes('old line 2'));
  });
});
