/**
 * Low-noise dynamic prompt index injection mounted strictly after `PROMPT_BOUNDARY`.
 *
 * @experimental Introduced in v0.1.6; contract may evolve before v0.2.0.
 */
import type { PromptAssembly } from '../kernel/prompt.js';
import type { SqliteDatabase } from '../storage/sqlite.js';
import type { MemoryConfig } from './config.js';
import { listMemoryItems } from './consolidate.js';

/** Render a bounded one-line-per-item memory index for dynamic prompt tail injection. */
export function renderMemoryIndex(
  db: SqliteDatabase,
  workspaceIdentity: string,
  config: MemoryConfig,
): string {
  if (!config.enabled) return '';
  const items = listMemoryItems(db, { scope: workspaceIdentity, limit: 64 });
  if (items.length === 0) return '';
  const header = 'Available long-term memories (use the memory tool action "read" with scope and slug for details):';
  const lines = [header];
  let bytes = Buffer.byteLength(header, 'utf8');
  for (const item of items) {
    const pinTag = item.pinned ? ' [pinned]' : '';
    const line = `- ${item.scope}/${item.slug}${pinTag}: ${item.title} — ${item.summary}`;
    const lineBytes = Buffer.byteLength(`\n${line}`, 'utf8');
    if (bytes + lineBytes > config.maxIndexBytes) {
      const note = '\n[memory index truncated]';
      if (bytes + Buffer.byteLength(note, 'utf8') <= config.maxIndexBytes) lines.push(note.slice(1));
      break;
    }
    lines.push(line);
    bytes += lineBytes;
  }
  return lines.length <= 1 ? '' : lines.join('\n');
}

/**
 * Mount the memory index as a dynamic fragment strictly after `PROMPT_BOUNDARY`,
 * preserving static prefix hashes across sessions with or without memories.
 * Accepts a getter so runtime reloads take effect on the very next turn without re-mounting.
 */
export function mountMemoryIndexFragment(
  prompt: PromptAssembly,
  db: SqliteDatabase,
  workspaceIdentity: string,
  configOrGetter: MemoryConfig | (() => MemoryConfig),
): () => void {
  const readConfig = typeof configOrGetter === 'function' ? configOrGetter : () => configOrGetter;
  if (typeof configOrGetter !== 'function' && !configOrGetter.enabled) return () => {};
  return prompt.fragment({
    name: 'memory-index',
    anchor: 90,
    text: () => {
      const current = readConfig();
      if (!current.enabled) return '';
      return renderMemoryIndex(db, workspaceIdentity, current);
    },
    maxBytes: readConfig().maxIndexBytes,
  });
}
