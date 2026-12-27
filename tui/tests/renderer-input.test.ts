import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  createInputParser,
  PASTE_END,
  PASTE_START,
} from '../dist/tui/renderer/index.js';

describe('TUI input parser', () => {
  it('parses Bracketed Paste without triggering return submit and collapses > 10 lines', () => {
    const parser = createInputParser();
    const lines = Array.from({ length: 12 }, (_, i) => `line-${i + 1}`).join('\n');
    const events = parser.push(`${PASTE_START}${lines}${PASTE_END}`);
    assert.equal(events.length, 1);
    const evt = events[0]!;
    assert.equal(evt.kind, 'paste');
    if (evt.kind === 'paste') {
      assert.equal(evt.lineCount, 12);
      assert.equal(evt.collapsed, true);
      assert.equal(evt.placeholder, '[Pasted 12 lines]');
      assert.equal(evt.text, lines);
    }
  });

  it('parses Shift+Enter, Enter, Ctrl+C, arrows, and UTF-8 characters', () => {
    const parser = createInputParser();
    const events = parser.push('\x1b[13;2u\r\x03\x1b[A\x1b[B中');
    assert.equal(events.length, 6);
    assert.deepEqual(events[0], { kind: 'key', key: 'return', text: '\n', ctrl: false, shift: true, meta: false });
    assert.deepEqual(events[1], { kind: 'key', key: 'return', text: '\n', ctrl: false, shift: false, meta: false });
    assert.deepEqual(events[2], { kind: 'key', key: 'c', text: 'c', ctrl: true, shift: false, meta: false });
    assert.deepEqual(events[3], { kind: 'key', key: 'up', text: '', ctrl: false, shift: false, meta: false });
    assert.deepEqual(events[4], { kind: 'key', key: 'down', text: '', ctrl: false, shift: false, meta: false });
    assert.deepEqual(events[5], { kind: 'key', key: '中', text: '中', ctrl: false, shift: false, meta: false });
  });

  it('handles split PASTE_END, split CSI Shift+Enter, and Shift+Up/Down sequences', () => {
    const parser = createInputParser();
    const p1 = parser.push(`${PASTE_START}abc\x1b[20`);
    assert.equal(p1.length, 0);
    const p2 = parser.push('1~');
    assert.equal(p2.length, 1);
    assert.equal(p2[0]!.kind, 'paste');
    if (p2[0]!.kind === 'paste') assert.equal(p2[0]!.text, 'abc');

    assert.equal(parser.push('\x1b[13;').length, 0);
    const sEnter = parser.push('2u');
    assert.deepEqual(sEnter, [{ kind: 'key', key: 'return', text: '\n', ctrl: false, shift: true, meta: false }]);

    const sArrows = parser.push('\x1b[1;2A\x1b[1;2B');
    assert.deepEqual(sArrows, [
      { kind: 'key', key: 'up', text: '', ctrl: false, shift: true, meta: false },
      { kind: 'key', key: 'down', text: '', ctrl: false, shift: true, meta: false },
    ]);
  });

  it('does not trap Ctrl+C inside an incomplete CSI buffer', () => {
    const parser = createInputParser();
    assert.equal(parser.push('\x1b[').length, 0);
    const events = parser.push('\x03');
    assert.ok(events.some((evt) => evt.kind === 'key' && evt.key === 'c' && evt.ctrl === true));
  });
});
