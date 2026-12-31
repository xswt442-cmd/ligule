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

  it('preserves styles across a skipped prefix and suffix', () => {
    const prev = ['\x1b[32ma', 'b', 'c\x1b[39m'];
    const patch = diffLines(prev, [prev[0]!, 'B', prev[2]!], { relative: true, syncOutput: false });
    assert.match(patch, /\x1b\[32m[^m]*B[\s\S]*\x1b\[(?:0|39)m/);
  });

  it('keeps relative updates anchored to the visible tail after an oversized frame shrinks', () => {
    const renderer = createTerminalRenderer({
      stdout: { isTTY: true, columns: 80, rows: 6, write() {} },
      relativeMainScreen: true, syncOutput: false,
    });
    const lines = Array.from({ length: 10 }, (_, i) => 'L' + i);
    const initial = renderer.renderFrame(lines);
    assert.ok(initial.includes('L0') && initial.includes('L9'), 'first paint keeps lines that enter scrollback');
    lines.length = 8;
    const shrink = renderer.renderFrame(lines);
    assert.ok(shrink.includes('L3') && shrink.includes('L7'));
    lines[3] = 'CHANGED';
    assert.equal(renderer.renderFrame(lines), '\x1b[5F\x1b[2KCHANGED\n\x1b[4E');
    lines[6] = 'UPDATED';
    assert.equal(renderer.renderFrame(lines), '\x1b[2F\x1b[2KUPDATED\n\x1b[1E');
  });

  it('relative mode still draws next lines when shrinking sharply under maxVisibleRows', () => {
    const prev = Array.from({ length: 10 }, (_, i) => `old ${i}`);
    const next = ['keep 0', 'keep 1', 'keep 2'];
    const patch = diffLines(prev, next, { relative: true, syncOutput: false, maxVisibleRows: 5 });
    assert.ok(patch.startsWith('\x1b[5F'));
    assert.ok(patch.includes('keep 0'));
    assert.ok(patch.includes('keep 1'));
    assert.ok(patch.includes('keep 2'));
    assert.ok(patch.endsWith('\x1b[J'));
  });

  it('completeFrame preserves unchanged prefix lines across synced incremental diff frames', async () => {
    const { completeFrame } = await import('./helpers/frames.ts');
    const prev = ['draft: @readings', 'status: idle'];
    const next = ['draft: @readings', 'status: ready'];
    const f1 = diffLines([], prev, { relative: true, syncOutput: true });
    const f2 = diffLines(prev, next, { relative: true, syncOutput: true });
    const trailing = '\x1b[?2026h\x1b[1F\x1b[2Kpartial';
    const screen = completeFrame(f1 + f2 + trailing);
    assert.ok(screen.includes('draft: @readings'));
    assert.ok(screen.includes('status: ready'));
    assert.ok(!screen.includes('status: idle'));
    assert.ok(!screen.includes('partial'));
  });

  it('completeFrame excludes committed staticLines while preserving live prefix across relative updates', async () => {
    const { completeFrame } = await import('./helpers/frames.ts');
    let painted = '';
    const stdout = {
      isTTY: true,
      columns: 80,
      rows: 24,
      write(chunk: string) {
        painted += chunk;
        return true;
      },
    } as unknown as NodeJS.WriteStream;
    const renderer = createTerminalRenderer({ stdout, alternateScreen: false, syncOutput: true, relativeMainScreen: true });
    renderer.renderFrame(['draft: keep', 'status: idle'], false, ['scrollback history 1']);
    const afterCommit = completeFrame(painted);
    assert.ok(afterCommit.includes('scrollback history 1'));
    assert.ok(afterCommit.includes('draft: keep'));
    renderer.renderFrame(['draft: keep', 'status: done']);
    const screen = completeFrame(painted);
    assert.ok(!screen.includes('scrollback history 1'));
    assert.ok(screen.includes('draft: keep'));
    assert.ok(screen.includes('status: done'));
    assert.ok(!screen.includes('status: idle'));
  });

  it('completeFrame ignores OSC title writes between synced frames', async () => {
    const { completeFrame } = await import('./helpers/frames.ts');
    const f1 = diffLines([], ['draft: keep', 'status: idle'], { relative: true, syncOutput: true });
    const f2 = diffLines(['draft: keep', 'status: idle'], ['draft: keep', 'status: ready'], { relative: true, syncOutput: true });
    const screen = completeFrame(`${f1}\x1b]0;ligule\x07${f2}`);
    assert.ok(screen.includes('draft: keep'));
    assert.ok(screen.includes('status: ready'));
    assert.ok(!screen.includes('status: idle'));
  });

  it('relative mode skips unchanged suffix when editing a middle line and returns cursor to bottom', () => {
    const prev = ['header', 'old middle', 'footer 1', 'footer 2'];
    const next = ['header', 'new middle', 'footer 1', 'footer 2'];
    const patch = diffLines(prev, next, { relative: true, syncOutput: false, maxVisibleRows: 24 });
    assert.equal(patch, '\x1b[3F\x1b[2Knew middle\n\x1b[2E');
    assert.ok(!patch.includes('header'));
    assert.ok(!patch.includes('footer 1'));
    assert.ok(!patch.includes('footer 2'));
  });
});
