/**
 * Deferred tool search (`tool_search`) for keeping initial tool manifests compact
 * and prefix-cache (`tools_hash`) stable when many MCP or custom tools are mounted.
 *
 * @experimental Introduced in v0.1.7; contract may evolve before v0.2.0.
 */
import type { Plugin } from '../kernel/assembly.js';
import { KernelError } from '../kernel/error.js';
import type { Kernel, KernelSession, ToolDefinition, ToolManifestEntry } from '../kernel/kernel.js';

export const TOOL_SEARCH_NAME = 'tool_search';

/**
 * Core tools always exposed directly without deferred search when active in the current Mode.
 *
 * @experimental
 */
export const CORE_DIRECT_TOOLS: ReadonlySet<string> = Object.freeze(new Set([
  'exec',
  'exec_control',
  'find',
  'search',
  'read',
  'create',
  'write',
  'edit',
  'delete',
  'run_code',
  'lsp',
  'managed_process',
  'open_resource',
  'present',
  'todo_write',
  'read_image',
  'read_document',
  'screenshot',
  'subagent',
  'subagent_start',
  'subagent_wait',
  'subagent_cancel',
  'subagent_status',
  'subagent_message',
  TOOL_SEARCH_NAME,
]));

const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 50;
const MAX_DESCRIPTION_PREVIEW = 140;

/**
 * Mutable per-session record of deferred tool names activated via `tool_search`.
 * Always yields names in deterministic lexicographic order to preserve `tools_hash`.
 *
 * @experimental
 */
export interface DeferredToolState {
  isActivated(name: string): boolean;
  activate(names: readonly string[]): string[];
  list(): string[];
  hydrateFromEvents(events: readonly Record<string, unknown>[]): void;
}

/**
 * Create a fresh per-session deferred tool activation tracker.
 *
 * @experimental
 */
export function createDeferredToolState(): DeferredToolState {
  const activated = new Set<string>();
  return {
    isActivated(name) {
      return activated.has(name);
    },
    activate(names) {
      const added: string[] = [];
      for (const name of names) {
        if (typeof name === 'string' && name !== '' && !activated.has(name)) {
          activated.add(name);
          added.push(name);
        }
      }
      return added.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    },
    list() {
      return [...activated].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    },
    hydrateFromEvents(events) {
      for (const event of events) {
        if (event.kind !== 'toolSearchActivated' || !Array.isArray(event.names)) continue;
        for (const name of event.names) {
          if (typeof name === 'string' && name !== '') {
            activated.add(name);
          }
        }
      }
    },
  };
}

export interface ToolSearchDeps {
  readonly kernel: Kernel;
  readonly state: DeferredToolState;
  readonly session?: Pick<KernelSession, 'append'>;
}

function previewDescription(description: string): string {
  const singleLine = description.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= MAX_DESCRIPTION_PREVIEW) return singleLine;
  return `${singleLine.slice(0, MAX_DESCRIPTION_PREVIEW - 3)}...`;
}

function scoreTool(entry: ToolManifestEntry, normalizedQuery: string, terms: readonly string[]): number {
  const nameLower = entry.name.toLowerCase();
  const descLower = entry.description.toLowerCase();
  const combined = `${nameLower} ${descLower}`;

  if (terms.length === 0) return 0;
  let score = 0;
  if (nameLower === normalizedQuery) score += 100;
  else if (nameLower.includes(normalizedQuery)) score += 40;

  let matchedTerms = 0;
  for (const term of terms) {
    if (nameLower.includes(term)) {
      score += 12;
      matchedTerms += 1;
    } else if (descLower.includes(term)) {
      score += 4;
      matchedTerms += 1;
    } else if (combined.includes(term)) {
      score += 1;
      matchedTerms += 1;
    }
  }
  if (matchedTerms === 0) return 0;
  if (matchedTerms === terms.length) score += 15;
  return score;
}

/**
 * Create the fixed-disclosure `tool_search` tool for discovering and activating deferred tools.
 *
 * @experimental
 */
export function createToolSearchTool(deps: ToolSearchDeps): ToolDefinition {
  return {
    name: TOOL_SEARCH_NAME,
    access: 'read',
    disclosure: true,
    readOnly: true,
    execution: 'serial',
    description: 'Search additional tools that are deferred until needed and load matching tool schemas into this session. '
      + 'Set `activate: false` to inspect matches without loading them. Loaded tools remain available in deterministic order.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Keywords matching tool name, description, or MCP server prefix.',
        },
        activate: {
          type: 'boolean',
          description: 'Whether to activate matched tools for subsequent turns (default true).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_SEARCH_LIMIT,
          description: `Maximum matches to return (1-${MAX_SEARCH_LIMIT}, default ${DEFAULT_SEARCH_LIMIT}).`,
        },
      },
      required: ['query'],
    },
    async run(rawArgs: unknown) {
      const args = (typeof rawArgs === 'object' && rawArgs !== null && !Array.isArray(rawArgs)
        ? rawArgs
        : {}) as { query?: unknown; activate?: unknown; limit?: unknown };
      if (typeof args.query !== 'string' || args.query.trim() === '') {
        throw new KernelError('tool_search_query_invalid', { detail: 'query must be a non-empty string' });
      }
      const activate = args.activate === undefined ? true : args.activate === true;
      const limit = typeof args.limit === 'number' && Number.isSafeInteger(args.limit)
        ? Math.min(Math.max(1, args.limit), MAX_SEARCH_LIMIT)
        : DEFAULT_SEARCH_LIMIT;

      const normalizedQuery = args.query.trim().toLowerCase();
      const terms = normalizedQuery.split(/[\s,:/._-]+/).filter((term) => term.length > 0);
      const searchable = deps.kernel.searchable()
        .filter((entry) => entry.name !== TOOL_SEARCH_NAME);

      const exactMatches = searchable.filter((entry) => entry.name.toLowerCase() === normalizedQuery);
      const substringMatches = exactMatches.length > 0
        ? exactMatches
        : searchable.filter((entry) => entry.name.toLowerCase().includes(normalizedQuery));

      const matches = (substringMatches.length > 0
        ? substringMatches.map((entry) => ({ entry, score: scoreTool(entry, normalizedQuery, terms) }))
        : searchable
          .map((entry) => ({ entry, score: scoreTool(entry, normalizedQuery, terms) }))
          .filter((item) => item.score > 0))
        .sort((left, right) => {
          if (right.score !== left.score) return right.score - left.score;
          return left.entry.name < right.entry.name ? -1 : left.entry.name > right.entry.name ? 1 : 0;
        })
        .slice(0, limit);

      if (matches.length === 0) {
        return {
          text: `No tools matched "${args.query.trim()}".`,
          matched: [],
          activated: [],
        };
      }

      const matchedNames = matches.map((item) => item.entry.name);
      const pendingNames = activate
        ? [...new Set(matchedNames.filter((name) => typeof name === 'string' && name !== '' && !deps.state.isActivated(name)))]
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        : [];

      if (deps.session !== undefined && pendingNames.length > 0) {
        await deps.session.append({
          kind: 'toolSearchActivated',
          ignorable: true,
          query: args.query.trim(),
          names: pendingNames,
          totalActivated: deps.state.list().length + pendingNames.length,
          at: new Date().toISOString(),
        });
      }

      const newlyActivated = pendingNames.length > 0 ? deps.state.activate(pendingNames) : [];

      const newlySet = new Set(newlyActivated);
      const lines = matches.map(({ entry }) => {
        const status = newlySet.has(entry.name)
          ? 'activated'
          : deps.state.isActivated(entry.name) || CORE_DIRECT_TOOLS.has(entry.name)
            ? 'already active'
            : 'match only';
        return `- ${entry.name} [${status}]: ${previewDescription(entry.description)}`;
      });

      const header = activate
        ? `Matched ${matches.length} tool(s) (${newlyActivated.length} newly activated):`
        : `Matched ${matches.length} tool(s) (not activated):`;

      return {
        text: `${header}\n${lines.join('\n')}`,
        matched: matchedNames,
        activated: newlyActivated,
      };
    },
  };
}

/**
 * Plugin wrapper registering `tool_search` on a `Kernel`.
 *
 * @experimental
 */
export function createToolSearchPlugin(deps: ToolSearchDeps): Plugin<Kernel> {
  return {
    name: 'tool-search',
    setup(kernel) {
      return kernel.register(createToolSearchTool({ ...deps, kernel }));
    },
  };
}
