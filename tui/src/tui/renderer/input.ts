/**
 * Terminal input parser supporting Bracketed Paste, Kitty/xterm/ANSI keys, and UTF-8.
 */

export const PASTE_START = '\x1b[200~';
export const PASTE_END = '\x1b[201~';
export const PASTE_COLLAPSE_THRESHOLD_LINES = 10;

export type ParsedTerminalEvent =
  | { readonly kind: 'paste'; readonly text: string; readonly lineCount: number; readonly collapsed: boolean; readonly placeholder: string }
  | {
      readonly kind: 'key';
      readonly key: string;
      readonly text: string;
      readonly ctrl: boolean;
      readonly shift: boolean;
      readonly meta: boolean;
    };

export interface InputParser {
  push(chunk: string): ParsedTerminalEvent[];
  flush(): ParsedTerminalEvent[];
}

export function createPasteEvent(text: string): Extract<ParsedTerminalEvent, { kind: 'paste' }> {
  const normalized = text.replace(/\r\n?/g, '\n');
  const lineCount = normalized.split('\n').length;
  const collapsed = lineCount > PASTE_COLLAPSE_THRESHOLD_LINES;
  const placeholder = collapsed ? `[Pasted ${lineCount} lines]` : normalized;
  return { kind: 'paste', text: normalized, lineCount, collapsed, placeholder };
}

export function createInputParser(): InputParser {
  let buffer = '';
  let inPaste = false;
  let pasteBuffer = '';

  const parseChunk = (source: string): ParsedTerminalEvent[] => {
    const events: ParsedTerminalEvent[] = [];
    buffer += source;

    while (buffer.length > 0) {
      if (inPaste) {
        const endIdx = buffer.indexOf(PASTE_END);
        if (endIdx === -1) {
          // Hold back the longest suffix matching a prefix of PASTE_END so split end markers survive chunk boundaries.
          let keep = 0;
          const maxCheck = Math.min(buffer.length, PASTE_END.length - 1);
          for (let len = maxCheck; len >= 1; len -= 1) {
            if (PASTE_END.startsWith(buffer.slice(buffer.length - len))) {
              keep = len;
              break;
            }
          }
          pasteBuffer += buffer.slice(0, buffer.length - keep);
          buffer = keep > 0 ? buffer.slice(buffer.length - keep) : '';
          break;
        }
        pasteBuffer += buffer.slice(0, endIdx);
        buffer = buffer.slice(endIdx + PASTE_END.length);
        inPaste = false;
        events.push(createPasteEvent(pasteBuffer));
        pasteBuffer = '';
        continue;
      }

      const startIdx = buffer.indexOf(PASTE_START);
      if (startIdx === 0) {
        buffer = buffer.slice(PASTE_START.length);
        inPaste = true;
        pasteBuffer = '';
        continue;
      }

      // Check ANSI / Kitty / xterm escape sequences
      if (buffer.startsWith('\x1b')) {
        // Shift+Enter (Kitty CSI 13;2u or xterm CSI 27;2;13~)
        const kittyShiftEnter = buffer.match(/^\x1b\[13;2u/);
        if (kittyShiftEnter !== null) {
          events.push({ kind: 'key', key: 'return', text: '\n', ctrl: false, shift: true, meta: false });
          buffer = buffer.slice(kittyShiftEnter[0].length);
          continue;
        }
        const xtermShiftEnter = buffer.match(/^\x1b\[27;2;13~/);
        if (xtermShiftEnter !== null) {
          events.push({ kind: 'key', key: 'return', text: '\n', ctrl: false, shift: true, meta: false });
          buffer = buffer.slice(xtermShiftEnter[0].length);
          continue;
        }
        const kittyCtrlEnter = buffer.match(/^\x1b\[13;5u/);
        if (kittyCtrlEnter !== null) {
          events.push({ kind: 'key', key: 'return', text: '\n', ctrl: true, shift: false, meta: false });
          buffer = buffer.slice(kittyCtrlEnter[0].length);
          continue;
        }
        if (buffer.startsWith('\x1b[A')) {
          events.push({ kind: 'key', key: 'up', text: '', ctrl: false, shift: false, meta: false });
          buffer = buffer.slice(3);
          continue;
        }
        if (buffer.startsWith('\x1b[B')) {
          events.push({ kind: 'key', key: 'down', text: '', ctrl: false, shift: false, meta: false });
          buffer = buffer.slice(3);
          continue;
        }
        if (buffer.startsWith('\x1b[C')) {
          events.push({ kind: 'key', key: 'right', text: '', ctrl: false, shift: false, meta: false });
          buffer = buffer.slice(3);
          continue;
        }
        if (buffer.startsWith('\x1b[D')) {
          events.push({ kind: 'key', key: 'left', text: '', ctrl: false, shift: false, meta: false });
          buffer = buffer.slice(3);
          continue;
        }
        if (buffer.startsWith('\x1b[5~')) {
          events.push({ kind: 'key', key: 'pageup', text: '', ctrl: false, shift: false, meta: false });
          buffer = buffer.slice(4);
          continue;
        }
        if (buffer.startsWith('\x1b[6~')) {
          events.push({ kind: 'key', key: 'pagedown', text: '', ctrl: false, shift: false, meta: false });
          buffer = buffer.slice(4);
          continue;
        }
        if (buffer.startsWith('\x1b[H') || buffer.startsWith('\x1b[1~')) {
          events.push({ kind: 'key', key: 'home', text: '', ctrl: false, shift: false, meta: false });
          buffer = buffer.slice(buffer.startsWith('\x1b[H') ? 3 : 4);
          continue;
        }
        if (buffer.startsWith('\x1b[3~')) {
          events.push({ kind: 'key', key: 'delete', text: '', ctrl: false, shift: false, meta: false });
          buffer = buffer.slice(4);
          continue;
        }
        if (buffer.startsWith('\x1b[Z')) {
          events.push({ kind: 'key', key: 'tab', text: '', ctrl: false, shift: true, meta: false });
          buffer = buffer.slice(3);
          continue;
        }
        if (buffer.startsWith('\x1b[F') || buffer.startsWith('\x1b[4~')) {
          events.push({ kind: 'key', key: 'end', text: '', ctrl: false, shift: false, meta: false });
          buffer = buffer.slice(buffer.startsWith('\x1b[F') ? 3 : 4);
          continue;
        }
        if (buffer.startsWith('\x1b\r') || buffer.startsWith('\x1b\n')) {
          events.push({ kind: 'key', key: 'return', text: '\n', ctrl: false, shift: false, meta: true });
          buffer = buffer.slice(2);
          continue;
        }
        // Hold partial bracketed-paste prefix or incomplete CSI sequence before emitting lone ESC.
        if (buffer.length > 1 && buffer.length < PASTE_START.length && PASTE_START.startsWith(buffer)) {
          break;
        }
        const modifiedArrow = buffer.match(/^\x1b\[1;(\d+)([ABCDHF])/);
        if (modifiedArrow !== null) {
          const mod = Number(modifiedArrow[1]);
          const code = modifiedArrow[2]!;
          const keyMap: Readonly<Record<string, string>> = {
            A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end',
          };
          const shift = ((mod - 1) & 1) !== 0;
          const meta = ((mod - 1) & 2) !== 0;
          const ctrl = ((mod - 1) & 4) !== 0;
          events.push({ kind: 'key', key: keyMap[code]!, text: '', ctrl, shift, meta });
          buffer = buffer.slice(modifiedArrow[0].length);
          continue;
        }
        if (buffer.startsWith('\x1b[') && buffer.length < 16 && !/^\x1b\[[0-?]*[ -/]*[@-~]/.test(buffer)) {
          break;
        }
        if (buffer === '\x1b') {
          events.push({ kind: 'key', key: 'escape', text: '', ctrl: false, shift: false, meta: false });
          buffer = '';
          break;
        }
        const genericCsi = buffer.match(/^\x1b\[[0-?]*[ -/]*[@-~]/);
        if (genericCsi !== null) {
          buffer = buffer.slice(genericCsi[0].length);
          continue;
        }
        events.push({ kind: 'key', key: 'escape', text: '', ctrl: false, shift: false, meta: false });
        buffer = buffer.slice(1);
        continue;
      }

      const codePoint = buffer.codePointAt(0)!;
      const ch = String.fromCodePoint(codePoint);
      buffer = buffer.slice(ch.length);

      if (ch === '\x03') {
        events.push({ kind: 'key', key: 'c', text: 'c', ctrl: true, shift: false, meta: false });
      } else if (ch === '\x04') {
        events.push({ kind: 'key', key: 'd', text: 'd', ctrl: true, shift: false, meta: false });
      } else if (ch === '\r' || (ch === '\n' && source === '\n')) {
        events.push({ kind: 'key', key: 'return', text: '\n', ctrl: false, shift: false, meta: false });
      } else if (ch === '\n') {
        events.push({ kind: 'key', key: '\n', text: '\n', ctrl: false, shift: false, meta: false });
      } else if (ch === '\t') {
        events.push({ kind: 'key', key: 'tab', text: '\t', ctrl: false, shift: false, meta: false });
      } else if (ch === '\x7f' || ch === '\b') {
        events.push({ kind: 'key', key: 'backspace', text: '', ctrl: false, shift: false, meta: false });
      } else if (codePoint >= 1 && codePoint <= 26) {
        const letter = String.fromCharCode(codePoint + 96);
        events.push({ kind: 'key', key: letter, text: letter, ctrl: true, shift: false, meta: false });
      } else {
        events.push({ kind: 'key', key: ch, text: ch, ctrl: false, shift: false, meta: false });
      }
    }

    return events;
  };

  return {
    push: (chunk: string) => parseChunk(chunk),
    flush: () => {
      if (inPaste && pasteBuffer !== '') {
        inPaste = false;
        const evt = createPasteEvent(pasteBuffer);
        pasteBuffer = '';
        buffer = '';
        return [evt];
      }
      if (buffer !== '') {
        const leftover = buffer;
        buffer = '';
        if (leftover === '\x1b') {
          return [{ kind: 'key', key: 'escape', text: '', ctrl: false, shift: false, meta: false }];
        }
        return [{ kind: 'key', key: leftover, text: leftover, ctrl: false, shift: false, meta: false }];
      }
      return [];
    },
  };
}
