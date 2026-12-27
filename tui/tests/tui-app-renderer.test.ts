import { strict as assert } from 'node:assert';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import {
  Box,
  createElement as h,
  PASTE_END,
  PASTE_START,
  render,
  Text,
  useApp,
  useInput,
  usePaste,
  useState,
} from '../dist/tui/renderer/index.js';

describe('TUI renderer runtime end-to-end', () => {
  it('handles Enter submit, Shift+Enter newline, paste, arrow selection, and Ctrl+C exit on virtual TTY', async () => {
    const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (m: boolean) => void };
    stdin.isTTY = true;
    stdin.setRawMode = () => {};

    const writes: string[] = [];
    const stdout = {
      isTTY: true,
      columns: 80,
      rows: 24,
      write: (chunk: string) => { writes.push(chunk); return true; },
    } as unknown as NodeJS.WriteStream;

    const actions: string[] = [];

    function TestApp() {
      const [selected, setSelected] = useState(0);
      const [draft, setDraft] = useState('');
      const { exit } = useApp();

      usePaste((text) => {
        actions.push(`paste:${text}`);
        setDraft((d) => `${d}${text}`);
      });

      useInput((input, key) => {
        if (key.ctrl && input === 'c') {
          actions.push('exit');
          exit();
          return;
        }
        if (key.downArrow) {
          setSelected((n) => n + 1);
          actions.push('down');
          return;
        }
        if (key.return && key.shift) {
          setDraft((d) => `${d}\n`);
          actions.push('newline');
          return;
        }
        if (key.return) {
          actions.push(`submit:${selected}:${draft}`);
          return;
        }
      });

      return h(Box, { flexDirection: 'column' },
        h(Text, null, `selected=${selected}`),
        h(Text, null, `draft=${draft}`),
      );
    }

    const instance = render(h(TestApp), { stdin: stdin as unknown as NodeJS.ReadStream, stdout, exitOnCtrlC: false });
    stdin.write('\x1b[B');
    await instance.waitUntilRenderFlush();
    stdin.write(`${PASTE_START}hello${PASTE_END}`);
    await instance.waitUntilRenderFlush();
    stdin.write('\x1b[13;2u');
    await instance.waitUntilRenderFlush();
    stdin.write('\r');
    await instance.waitUntilRenderFlush();
    stdin.write('\x03');

    await instance.waitUntilExit();

    assert.ok(actions.includes('down'));
    assert.ok(actions.includes('paste:hello'));
    assert.ok(actions.includes('newline'));
    assert.ok(actions.some((a) => a === 'submit:1:hello\n'));
    assert.ok(actions.includes('exit'));
  });
});
