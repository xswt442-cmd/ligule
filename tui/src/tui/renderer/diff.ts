/**
 * Line-by-line terminal diff engine with Synchronized Output (`CSI ? 2026`).
 */

export const SYNC_OUTPUT_BEGIN = '\x1b[?2026h';
export const SYNC_OUTPUT_END = '\x1b[?2026l';

export interface DiffRenderOptions {
  readonly syncOutput?: boolean;
  readonly forceFull?: boolean;
  /** When true, use relative cursor moves for main-screen scrollback preservation instead of `\x1b[row;1H`. */
  readonly relative?: boolean;
  /** Maximum rows currently visible in the viewport so relative moveUp never crosses past row 1. */
  readonly maxVisibleRows?: number;
}

export function supportsSynchronizedOutput(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.LIGULE_NO_SYNC_OUTPUT === '1') return false;
  const term = (env.TERM ?? '').toLowerCase();
  if (term === 'dumb') return false;
  if (env.TERM_PROGRAM === 'Apple_Terminal') return false;
  return true;
}

function stylesOf(lines: readonly string[]): string {
  return lines.map(line => line.match(/\x1b\[[0-9;:]*m/g)?.join('') ?? '').join('');
}

function visibleTail(lines: readonly string[], limit?: number): readonly string[] {
  if (limit === undefined || limit <= 0 || lines.length <= limit) return lines;
  const visible = lines.slice(-limit);
  visible[0] = stylesOf(lines.slice(0, -limit)) + visible[0]!;
  return visible;
}

/**
 * Emit minimal ANSI sequences updating only lines that changed between `prev` and `next`.
 * Never clears the whole screen on single-line updates.
 */
export function diffLines(
  prev: readonly string[],
  next: readonly string[],
  options: DiffRenderOptions = {},
): string {
  const sync = options.syncOutput ?? true;
  const forceFull = options.forceFull ?? false;
  const relative = options.relative ?? false;
  const chunks: string[] = [];

  if (relative) {
    const firstPaint = prev.length === 0;
    prev = visibleTail(prev, options.maxVisibleRows);
    // The initial paint can scroll naturally: every line must be emitted.
    // Subsequent relative updates can only address the visible rows.
    if (!firstPaint) next = visibleTail(next, options.maxVisibleRows);
    if (prev.length === 0 && next.length === 0) return '';
    if (!forceFull && prev.length === next.length && prev.every((line, i) => line === next[i])) {
      return '';
    }
    let firstDiff = 0;
    if (!forceFull) {
      const commonLimit = Math.min(prev.length, next.length);
      while (firstDiff < commonLimit && prev[firstDiff] === next[firstDiff]) {
        firstDiff += 1;
      }
    }
    let lastDiff = next.length - 1;
    if (!forceFull && prev.length === next.length) {
      while (lastDiff > firstDiff && prev[lastDiff] === next[lastDiff]) {
        lastDiff -= 1;
      }
    }
    // Changed SGR sequences can alter the appearance of an otherwise identical suffix.
    if (lastDiff < next.length - 1 && stylesOf(prev.slice(firstDiff, lastDiff + 1)) !== stylesOf(next.slice(firstDiff, lastDiff + 1))) {
      lastDiff = next.length - 1;
    }
    const moveRows = prev.length - firstDiff;
    const moveUp = moveRows > 0 ? `\x1b[${moveRows}F` : '';
    const body = next.slice(firstDiff, lastDiff + 1).map((line) => `\x1b[2K${line}\n`).join('');
    const moveDownRows = !forceFull && prev.length === next.length ? Math.max(0, next.length - 1 - lastDiff) : 0;
    const moveDown = moveDownRows > 0 ? `\x1b[${moveDownRows}E` : '';
    const writtenRows = next.length - firstDiff;
    const clearBelow = moveDownRows === 0 && moveRows > writtenRows ? '\x1b[J' : '';
    const prefixStyle = stylesOf(next.slice(0, firstDiff));
    const suffixStyle = stylesOf(next.slice(lastDiff + 1));
    const payload = `${moveUp}${prefixStyle}${body}${suffixStyle}${moveDown}${clearBelow}`;
    return sync ? `${SYNC_OUTPUT_BEGIN}${payload}${SYNC_OUTPUT_END}` : payload;
  }

  if (forceFull) {
    chunks.push('\x1b[H');
    for (let i = 0; i < next.length; i += 1) {
      chunks.push(`${i > 0 ? '\n' : ''}\x1b[${i + 1};1H\x1b[2K${next[i]!}`);
    }
    if (prev.length > next.length) {
      for (let i = next.length; i < prev.length; i += 1) {
        chunks.push(`${i > 0 ? '\n' : ''}\x1b[${i + 1};1H\x1b[2K`);
      }
    }
  } else {
    const maxLen = Math.max(prev.length, next.length);
    for (let i = 0; i < maxLen; i += 1) {
      const oldLine = prev[i];
      const newLine = next[i];
      if (oldLine === newLine) continue;
      chunks.push(`${chunks.length > 0 ? '\n' : ''}\x1b[${i + 1};1H\x1b[2K${newLine ?? ''}`);
    }
  }

  if (chunks.length === 0) return '';
  const body = chunks.join('');
  return sync ? `${SYNC_OUTPUT_BEGIN}${body}${SYNC_OUTPUT_END}` : body;
}
