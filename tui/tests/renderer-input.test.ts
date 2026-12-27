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
});
