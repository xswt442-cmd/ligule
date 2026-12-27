/**
 * Line-by-line terminal diff engine with Synchronized Output (`CSI ? 2026`).
 */

export const SYNC_OUTPUT_BEGIN = '\x1b[?2026h';
export const SYNC_OUTPUT_END = '\x1b[?2026l';

export interface DiffRenderOptions {
  readonly syncOutput?: boolean;
  readonly forceFull?: boolean;
}

export function supportsSynchronizedOutput(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.LIGULE_NO_SYNC_OUTPUT === '1') return false;
  return true;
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
  const chunks: string[] = [];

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
