// 只读取同步输出标记完整的一帧，避免把尚未写完的下一帧当作最终画面。
// 缺少同步标记（如 TERM=dumb）或存在光标定位/清行控制码时，按终端语义还原当前动态区域。
function createVirtualScreen() {
  const lines: string[] = [''];
  let row = 0;
  let col = 0;
  const ensureRow = (r: number): void => {
    while (lines.length <= r) lines.push('');
  };
  const writeChar = (ch: string): void => {
    ensureRow(row);
    const cur = lines[row]!;
    if (col >= cur.length) {
      lines[row] = cur + ' '.repeat(col - cur.length) + ch;
    } else {
      lines[row] = cur.slice(0, col) + ch + cur.slice(col + 1);
    }
    col += 1;
  };
  return {
    apply(raw: string): void {
      let i = 0;
      while (i < raw.length) {
        const ch = raw[i]!;
        if (ch === '\x1B' && raw[i + 1] === ']') {
          let j = i + 2;
          while (j < raw.length) {
            if (raw[j] === '\x07') {
              j += 1;
              break;
            }
            if (raw[j] === '\x1B' && raw[j + 1] === '\\') {
              j += 2;
              break;
            }
            j += 1;
          }
          i = j;
          continue;
        }
        if (ch === '\x1B' && raw[i + 1] === '[') {
          let j = i + 2;
          while (j < raw.length && raw.charCodeAt(j) >= 0x20 && raw.charCodeAt(j) <= 0x3f) j += 1;
          const final = raw[j];
          const params = raw.slice(i + 2, j);
          if (final === 'F') {
            const n = Number.parseInt(params || '1', 10) || 1;
            row = Math.max(0, row - n);
            col = 0;
          } else if (final === 'E') {
            const n = Number.parseInt(params || '1', 10) || 1;
            row += n;
            col = 0;
            ensureRow(row);
          } else if (final === 'H' || final === 'f') {
            const [rStr, cStr] = params.split(';');
            row = Math.max(0, (Number.parseInt(rStr || '1', 10) || 1) - 1);
            col = Math.max(0, (Number.parseInt(cStr || '1', 10) || 1) - 1);
            ensureRow(row);
          } else if (final === 'K') {
            ensureRow(row);
            if (params === '2') lines[row] = '';
            else if (params === '1') lines[row] = ' '.repeat(col) + lines[row]!.slice(col);
            else lines[row] = lines[row]!.slice(0, col);
          } else if (final === 'J') {
            if (params === '2') {
              lines.length = 0;
              lines.push('');
              row = 0;
              col = 0;
            } else {
              ensureRow(row);
              lines[row] = lines[row]!.slice(0, col);
              lines.length = row + 1;
            }
          }
          i = j + 1;
          continue;
        }
        if (ch === '\r') {
          col = 0;
        } else if (ch === '\n') {
          row += 1;
          col = 0;
          ensureRow(row);
        } else {
          writeChar(ch);
        }
        i += 1;
      }
    },
    getRow(): number {
      return row;
    },
    sliceFrom(startRow: number): string {
      return lines.slice(Math.max(0, startRow)).join('\n');
    },
  };
}

const SYNC_BEGIN = '\x1B[?2026h';
const SYNC_END = '\x1B[?2026l';

export function completeFrame(value: string): string {
  const closed = value.lastIndexOf(SYNC_END);
  if (closed >= 0) {
    const committed = value.slice(0, closed + SYNC_END.length);
    if (/\x1B\[[0-?]*[FHfKJ]/.test(committed)) {
      const screen = createVirtualScreen();
      let liveStartRow = 0;
      let lastStaticStartRow = 0;
      let staticPhase: 'live_only' | 'just_committed' | 'paired_live' = 'live_only';
      let cursor = 0;
      while (cursor < committed.length) {
        const begin = committed.indexOf(SYNC_BEGIN, cursor);
        if (begin < 0) {
          const tail = committed.slice(cursor);
          if (tail.length > 0) {
            const beforeRow = screen.getRow();
            screen.apply(tail);
            if (screen.getRow() > beforeRow) {
              lastStaticStartRow = beforeRow;
              liveStartRow = screen.getRow();
              staticPhase = 'just_committed';
            }
          }
          break;
        }
        if (begin > cursor) {
          const outside = committed.slice(cursor, begin);
          const beforeRow = screen.getRow();
          screen.apply(outside);
          if (screen.getRow() > beforeRow) {
            lastStaticStartRow = beforeRow;
            liveStartRow = screen.getRow();
            staticPhase = 'just_committed';
          }
        }
        const end = committed.indexOf(SYNC_END, begin + SYNC_BEGIN.length);
        if (end < 0) break;
        const block = committed.slice(begin + SYNC_BEGIN.length, end);
        const stripped = block.replace(/^(?:\x1B\[\d+F)?\x1B\[J/, '');
        if (stripped !== block && stripped.length > 0) {
          const prefix = block.slice(0, block.length - stripped.length);
          screen.apply(prefix);
          lastStaticStartRow = screen.getRow();
          screen.apply(stripped);
          liveStartRow = screen.getRow();
          staticPhase = 'just_committed';
        } else {
          screen.apply(block);
          if (staticPhase === 'just_committed') {
            staticPhase = 'paired_live';
          } else if (staticPhase === 'paired_live') {
            staticPhase = 'live_only';
          }
        }
        cursor = end + SYNC_END.length;
      }
      return screen.sliceFrom(staticPhase === 'live_only' ? liveStartRow : lastStaticStartRow);
    }
    return (value.slice(0, closed).split(SYNC_BEGIN).pop() ?? '').replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
  }
  if (value.includes(SYNC_BEGIN)) {
    return '';
  }
  // Non-sync output (e.g., TERM=dumb): track static/live boundaries separated by `\r` after `\x1B[J` static commits.
  const screen = createVirtualScreen();
  let liveStartRow = 0;
  let lastStaticStartRow = 0;
  let staticPhase: 'live_only' | 'just_committed' | 'paired_live' = 'live_only';
  const staticPattern = /(?:\x1B\[\d+F)?\x1B\[J/g;
  let cursor = 0;
  while (cursor < value.length) {
    staticPattern.lastIndex = cursor;
    const match = staticPattern.exec(value);
    if (!match) {
      const rest = value.slice(cursor);
      screen.apply(rest);
      if (/\x1B\[\d+F/.test(rest)) {
        if (staticPhase === 'just_committed') staticPhase = 'paired_live';
        else if (staticPhase === 'paired_live') staticPhase = 'live_only';
      }
      break;
    }
    if (match.index > cursor) {
      const before = value.slice(cursor, match.index);
      screen.apply(before);
      if (/\x1B\[\d+F/.test(before)) {
        if (staticPhase === 'just_committed') staticPhase = 'paired_live';
        else if (staticPhase === 'paired_live') staticPhase = 'live_only';
      }
    }
    screen.apply(match[0]);
    const afterErase = match.index + match[0].length;
    const sep = value.indexOf('\r', afterErase);
    if (sep >= 0) {
      lastStaticStartRow = screen.getRow();
      screen.apply(value.slice(afterErase, sep));
      liveStartRow = screen.getRow();
      staticPhase = 'just_committed';
      cursor = sep + 1;
    } else {
      cursor = afterErase;
    }
  }
  return screen.sliceFrom(staticPhase === 'live_only' ? liveStartRow : lastStaticStartRow);
}
