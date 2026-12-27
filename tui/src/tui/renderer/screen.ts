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
      let patch: string;
      if (staticLines !== undefined && staticLines.length > 0 && relative) {
        const erasePrev = prevLines.length > 0 ? `\x1b[${prevLines.length}F\x1b[J` : '';
        const staticBody = staticLines.map((line) => `\x1b[2K${line}\n`).join('');
        const liveBody = next.map((line) => `\x1b[2K${line}\n`).join('');
        const payload = `${erasePrev}${staticBody}${liveBody}`;
        patch = syncOutput ? `${SYNC_OUTPUT_BEGIN}${payload}${SYNC_OUTPUT_END}` : payload;
      } else {
        if (staticLines !== undefined && staticLines.length > 0) {
          stdout.write(`${staticLines.join('\n')}\n`);
          prevLines = [];
        }
        patch = diffLines(prevLines, next, { syncOutput, forceFull, relative });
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
    },
    reset(): void {
      prevLines = [];
    },
  };
}
