/**
 * Screen modes (main / alternate), Bracketed Paste, and ANSI/CJK width-aware wrapping.
 */
import stringWidth from 'string-width';
import { diffLines, supportsSynchronizedOutput, SYNC_OUTPUT_BEGIN, SYNC_OUTPUT_END } from './diff.js';

export const ALT_SCREEN_ENTER = '\x1b[?1049h\x1b[H';
export const ALT_SCREEN_LEAVE = '\x1b[?1049l';
export const BRACKETED_PASTE_ENABLE = '\x1b[?2004h';
export const BRACKETED_PASTE_DISABLE = '\x1b[?2004l';
export const CURSOR_HIDE = '\x1b[?25l';
export const CURSOR_SHOW = '\x1b[?25h';

const ANSI_REGEX = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, '');
}

export function visibleWidth(text: string): number {
  return stringWidth(text);
}

export function truncateAnsiLine(line: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (visibleWidth(line) <= maxWidth) return line;
  const targetWidth = maxWidth > 1 ? maxWidth - 1 : maxWidth;
  let result = '';
  let currentWidth = 0;
  let index = 0;
  let sawAnsi = false;
  while (index < line.length) {
    const ansiMatch = line.slice(index).match(/^\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/);
    if (ansiMatch !== null) {
      result += ansiMatch[0];
      sawAnsi = true;
      index += ansiMatch[0].length;
      continue;
    }
    const codePoint = line.codePointAt(index)!;
    const ch = String.fromCodePoint(codePoint);
    const chWidth = stringWidth(ch);
    if (currentWidth + chWidth > targetWidth) break;
    result += ch;
    currentWidth += chWidth;
    index += ch.length;
  }
  const suffix = maxWidth > 1 ? '…' : '';
  return sawAnsi ? `${result}${suffix}\x1b[0m` : `${result}${suffix}`;
}

export function truncateAnsiMiddle(line: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (visibleWidth(line) <= maxWidth) return line;
  if (maxWidth <= 2) return truncateAnsiLine(line, maxWidth);
  const plain = stripAnsi(line);
  const hasAnsi = plain.length !== line.length;
  const keep = maxWidth - 1;
  const headTarget = Math.ceil(keep / 2);
  const tailTarget = Math.floor(keep / 2);
  let head = '';
  let headWidth = 0;
  for (const ch of plain) {
    const w = stringWidth(ch);
    if (headWidth + w > headTarget) break;
    head += ch;
    headWidth += w;
  }
  const chars = [...plain];
  let tail = '';
  let tailWidth = 0;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const ch = chars[i]!;
    const w = stringWidth(ch);
    if (tailWidth + w > tailTarget) break;
    tail = ch + tail;
    tailWidth += w;
  }
  void hasAnsi;
  return `${head}…${tail}`;
}

/**
 * Wrap a single line (potentially containing ANSI SGR sequences and CJK wide characters)
 * to at most `maxWidth` terminal columns without breaking escape sequences or ASCII words
 * that fit on a single row.
 */
export function wrapAnsiLine(line: string, maxWidth: number): string[] {
  if (maxWidth <= 0) return [''];
  if (line === '') return [''];
  if (visibleWidth(line) <= maxWidth) return [line];

  const rows: string[] = [];
  let current = '';
  let currentWidth = 0;
  let index = 0;
  let lastBreakResultIdx = -1;
  let lastBreakSourceIdx = -1;

  while (index < line.length) {
    const ansiMatch = line.slice(index).match(/^\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/);
    if (ansiMatch !== null) {
      current += ansiMatch[0];
      index += ansiMatch[0].length;
      continue;
    }

    const codePoint = line.codePointAt(index)!;
    const ch = String.fromCodePoint(codePoint);
    const chLen = ch.length;
    const chWidth = stringWidth(ch);

    if (currentWidth > 0 && currentWidth + chWidth > maxWidth) {
      if (ch === ' ') {
        rows.push(current);
        current = ' ';
        currentWidth = 1;
        lastBreakResultIdx = -1;
        lastBreakSourceIdx = -1;
        index += chLen;
        continue;
      }
      if (lastBreakResultIdx > 0 && visibleWidth(current.slice(lastBreakResultIdx)) + chWidth <= maxWidth) {
        rows.push(current.slice(0, lastBreakResultIdx));
        const tail = current.slice(lastBreakResultIdx).replace(/^\s+/, '');
        current = tail + ch;
        currentWidth = visibleWidth(current);
        lastBreakResultIdx = -1;
        lastBreakSourceIdx = -1;
        index += chLen;
        continue;
      }
      rows.push(current);
      current = ch;
      currentWidth = chWidth;
      lastBreakResultIdx = -1;
      lastBreakSourceIdx = -1;
    } else {
      current += ch;
      currentWidth += chWidth;
      if (ch === ' ' || ch === ':' || ch === ',') {
        lastBreakResultIdx = current.length;
        lastBreakSourceIdx = index + chLen;
      }
    }
    index += chLen;
  }
  void lastBreakSourceIdx;
  if (current !== '' || rows.length === 0) {
    rows.push(current);
  }
  return rows;
}

export function wrapAnsiText(text: string, maxWidth: number): string[] {
  const result: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    result.push(...wrapAnsiLine(rawLine, maxWidth));
  }
  return result;
}

export interface TerminalWritable {
  write(chunk: string): boolean | void;
  readonly columns?: number;
  readonly rows?: number;
  readonly isTTY?: boolean;
}

export interface TerminalRendererOptions {
  readonly stdout: TerminalWritable;
  readonly alternateScreen?: boolean;
  readonly relativeMainScreen?: boolean;
  readonly bracketedPaste?: boolean;
  readonly syncOutput?: boolean;
}

export interface TerminalRenderer {
  enter(): void;
  renderFrame(lines: readonly string[], forceFull?: boolean, staticLines?: readonly string[]): string;
  writeStatic(lines: readonly string[]): void;
  leave(finalLines?: readonly string[]): void;
  reset(): void;
  readonly prevLines: readonly string[];
}

export function createTerminalRenderer(options: TerminalRendererOptions): TerminalRenderer {
  const { stdout } = options;
  const alternateScreen = options.alternateScreen ?? false;
  const bracketedPaste = options.bracketedPaste ?? true;
  const syncOutput = options.syncOutput ?? supportsSynchronizedOutput();

  let prevLines: string[] = [];
  let altStaticLines: string[] = [];
  let entered = false;

  return {
    get prevLines() {
      return prevLines;
    },
    enter(): void {
      if (entered) return;
      entered = true;
      if (stdout.isTTY) {
        let prefix = CURSOR_HIDE;
        if (alternateScreen) prefix += ALT_SCREEN_ENTER;
        if (bracketedPaste) prefix += BRACKETED_PASTE_ENABLE;
        stdout.write(prefix);
      }
    },
    renderFrame(lines: readonly string[], forceFull = false, staticLines?: readonly string[]): string {
      const next = [...lines];
      const relative = !alternateScreen && options.relativeMainScreen === true;
      const rows = typeof stdout.rows === 'number' && stdout.rows > 0 ? stdout.rows : undefined;
      const maxVisibleRows = rows !== undefined ? Math.max(1, rows - 1) : undefined;
      let patch: string;
      if (alternateScreen) {
        if (staticLines !== undefined && staticLines.length > 0) {
          altStaticLines.push(...staticLines);
        }
        const combined = altStaticLines.length > 0 ? [...altStaticLines, ...next] : next;
        const visible = rows !== undefined && combined.length > rows
          ? combined.slice(combined.length - rows)
          : combined;
        patch = diffLines(prevLines, visible, { syncOutput, forceFull, relative: false });
        if (patch !== '') stdout.write(patch);
        prevLines = visible;
        return patch;
      }
      if (staticLines !== undefined && staticLines.length > 0 && relative) {
        const moveRows = maxVisibleRows !== undefined ? Math.min(prevLines.length, maxVisibleRows) : prevLines.length;
        const erasePrev = moveRows > 0 ? `\x1b[${moveRows}F\x1b[J` : '\x1b[J';
        const staticBody = staticLines.map((line) => `\x1b[2K${line}\n`).join('');
        const liveBody = next.map((line) => `\x1b[2K${line}\n`).join('');
        patch = syncOutput
          ? `${SYNC_OUTPUT_BEGIN}${erasePrev}${staticBody}${SYNC_OUTPUT_END}${SYNC_OUTPUT_BEGIN}${liveBody}${SYNC_OUTPUT_END}`
          : `${erasePrev}${staticBody}\r${liveBody}`;
      } else {
        if (staticLines !== undefined && staticLines.length > 0) {
          stdout.write(`${staticLines.join('\n')}\n`);
          prevLines = [];
        }
        patch = diffLines(prevLines, next, { syncOutput, forceFull, relative, maxVisibleRows });
      }
      if (patch !== '') {
        stdout.write(patch);
      }
      prevLines = next;
      return patch;
    },
    writeStatic(lines: readonly string[]): void {
      if (lines.length === 0) return;
      stdout.write(`${lines.join('\n')}\n`);
    },
    leave(finalLines?: readonly string[]): void {
      if (!entered) return;
      entered = false;
      if (stdout.isTTY) {
        let suffix = '';
        if (bracketedPaste) suffix += BRACKETED_PASTE_DISABLE;
        if (alternateScreen) suffix += ALT_SCREEN_LEAVE;
        suffix += CURSOR_SHOW;
        stdout.write(suffix);
      }
      if (finalLines !== undefined && finalLines.length > 0 && alternateScreen) {
        stdout.write(`${finalLines.join('\n')}\n`);
      }
      prevLines = [];
      altStaticLines = [];
    },
    reset(): void {
      prevLines = [];
    },
  };
}
