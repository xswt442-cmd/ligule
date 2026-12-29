/**
 * Fixed-disclosure `memory` tool for reading, searching, pinning, and forgetting long-term memories.
 *
 * @experimental Introduced in v0.1.6; contract may evolve before v0.2.0.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { KernelError } from '../kernel/error.js';
import { permissionDenial, type PermissionContext } from '../kernel/permission.js';
import type { MemoryConfig } from '../memory/config.js';
import {
  defaultMemoriesRoot,
  forgetMemoryItem,
  listMemoryItems,
  readMemoryItemAndTouch,
  setMemoryItemPinned,
} from '../memory/consolidate.js';
import type { SqliteDatabase } from '../storage/sqlite.js';

const MEMORY_ACTIONS = ['status', 'search', 'read', 'pin', 'forget'] as const;

export interface MemoryToolDeps {
  readonly config: MemoryConfig | (() => MemoryConfig);
  readonly sqlite?: SqliteDatabase;
  readonly workspaceIdentity: string;
  readonly memoriesDir?: string;
  readonly currentPermission: () => PermissionContext;
}

export function createMemoryTool(deps: MemoryToolDeps) {
  const memoriesDir = deps.memoriesDir ?? defaultMemoriesRoot();
  const currentConfig = (): MemoryConfig => (typeof deps.config === 'function' ? deps.config() : deps.config);
  return {
    name: 'memory',
    access: 'read' as const,
    disclosure: true,
    description: 'Access cross-session long-term memories. action "status" shows counts and Git baseline state; '
      + '"search" finds matching memories by keyword; "read" returns the body of a scope/slug item and updates usage count; '
      + '"pin" toggles protection from decay; "forget" deletes an item and updates the Markdown/Git baseline.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'One of status, search, read, pin, forget.' },
        query: { type: 'string', description: 'Keyword for action "search".' },
        scope: { type: 'string', description: 'Memory scope (workspace identity or "global").' },
        slug: { type: 'string', description: 'Memory item slug.' },
        pinned: { type: 'boolean', description: 'Pin state for action "pin".' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Max items for "search".' },
      },
      required: ['action'],
    },
    async run(args: { action?: string; query?: string; scope?: string; slug?: string; pinned?: boolean; limit?: number }) {
      const action = args.action;
      if (typeof action !== 'string' || !(MEMORY_ACTIONS as readonly string[]).includes(action)) {
        throw new KernelError('memory_action_invalid', { detail: `action must be one of ${MEMORY_ACTIONS.join(', ')}` });
      }
      if (!currentConfig().enabled || deps.sqlite === undefined) {
        return { text: 'long-term memory is disabled for this session' };
      }
      const db = deps.sqlite;

      if (action === 'status') {
        const items = listMemoryItems(db, { scope: deps.workspaceIdentity, limit: 500 });
        const pinnedCount = items.filter((item) => item.pinned).length;
        const latestUpdated = items.length === 0 ? 'never' : new Date(Math.max(...items.map((item) => item.updatedAt))).toISOString();
        const gitPresent = existsSync(join(memoriesDir, '.git'));
        return {
          text: `memory enabled: true\nitems: ${items.length} (pinned: ${pinnedCount})\ngit baseline: ${gitPresent ? 'initialized' : 'not initialized'}\nlast updated: ${latestUpdated}`,
        };
      }

      if (action === 'search') {
        const items = listMemoryItems(db, { scope: deps.workspaceIdentity, query: args.query, limit: args.limit ?? 20 });
        if (items.length === 0) return { text: 'no matching memory items found' };
        return {
          text: items.map((item) => `- ${item.scope}/${item.slug}${item.pinned ? ' [pinned]' : ''} (used ${item.usageCount}x): ${item.title} — ${item.summary}`).join('\n'),
        };
      }

      const scope = typeof args.scope === 'string' && args.scope.trim() !== '' ? args.scope.trim() : deps.workspaceIdentity;
      if (scope !== deps.workspaceIdentity && scope !== 'global') {
        throw new KernelError('memory_scope_forbidden', {
          detail: `scope "${scope}" is outside this session workspace and global scope`,
        });
      }
      const slug = typeof args.slug === 'string' ? args.slug.trim() : '';
      if (slug === '') {
        throw new KernelError('memory_slug_required', { detail: `action "${action}" requires slug` });
      }

      if (action === 'read') {
        const item = readMemoryItemAndTouch(db, scope, slug);
        if (item === null) throw new KernelError('memory_not_found', { detail: `${scope}/${slug}` });
        return {
          text: `# ${item.title} (${item.scope}/${item.slug})\npinned: ${item.pinned}\nusage_count: ${item.usageCount}\n\n${item.body}`,
        };
      }

      const writeDenial = permissionDenial(deps.currentPermission(), 'write');
      if (writeDenial !== undefined) {
        throw new KernelError(writeDenial.code, { detail: writeDenial.reason });
      }

      if (action === 'pin') {
        const updated = setMemoryItemPinned(db, scope, slug, args.pinned !== false);
        if (updated === null) throw new KernelError('memory_not_found', { detail: `${scope}/${slug}` });
        return { text: `memory ${updated.scope}/${updated.slug} pinned=${updated.pinned}` };
      }

      const forgotten = await forgetMemoryItem({ db, memoriesDir, scope, slug });
      return {
        text: forgotten.removed
          ? `forgot memory ${scope}/${slug} (gitCommitted=${forgotten.gitCommitted}${forgotten.warning ? `, warning=${forgotten.warning}` : ''})`
          : `memory ${scope}/${slug} not found`,
      };
    },
  };
}

export function createMemoryPlugin(deps: MemoryToolDeps) {
  return {
    name: 'ligule-memory',
    setup(kernel: { register(tool: unknown): () => void }) {
      return kernel.register(createMemoryTool(deps));
    },
  };
}
