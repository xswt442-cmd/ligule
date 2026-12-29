// 只读取同步输出标记完整的一帧，避免把尚未写完的下一帧当作最终画面。
// 缺少同步标记（如 TERM=dumb）时按光标移动与清行语义还原当前屏幕，避免旧帧残留混入断言。
function applyTerminalControls(raw: string): string {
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
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === '\x1B' && raw[i + 1] === '[') {
      let j = i + 2;
      while (j < raw.length && raw.charCodeAt(j) >= 0x20 && raw.charCodeAt(j) <= 0x3f) j += 1;
      const final = raw[j];
      const params = raw.slice(i + 2, j);
      if (final === 'F') {
        const n = Number.parseInt(params || '1', 10) || 1;
        row = Math.max(0, row - n);
        col = 0;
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
  return lines.join('\n');
}

export function completeFrame(value: string): string {
  const closed = value.lastIndexOf('\x1B[?2026l');
  if (closed >= 0) {
    return (value.slice(0, closed).split('\x1B[?2026h').pop() ?? '').replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
  }
  if (value.includes('\x1B[?2026h')) {
    return '';
  }
  return applyTerminalControls(value);
}
