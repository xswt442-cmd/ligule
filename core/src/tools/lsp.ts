/**
 * `lsp` tool exposing semantic navigation/hover/diagnostics via `LSP_SERVICE`,
 * plus the bounded post-edit incremental diagnostics helper for `edit`/`write`.
 * Translates between model-facing 1-based line/column numbers and LSP 0-based UTF-16 coordinates.
 *
 * @experimental Introduced in v0.1.7; contract may evolve before v0.2.0.
 */
import type { Plugin } from '../kernel/assembly.js';
import { KernelError } from '../kernel/error.js';
import type { Kernel, PostEditDiagnosticsResult, ToolContext, ToolDefinition } from '../kernel/kernel.js';
import { resultLimit } from '../kernel/result.js';
import { boundaryOf, workingDirectoryOf } from '../capability/limits.js';
import { DEFAULT_LSP_CONFIG } from '../lsp/config.js';
import type {
  LspConfig,
  LspDiagnostic,
  LspDiagnosticSeverity,
  LspLocation,
  LspOperation,
  LspService,
} from '../lsp/types.js';

const LSP_TOOL_OPERATIONS = ['goToDefinition', 'findReferences', 'goToImplementation', 'hover', 'diagnostics'] as const;
const MAX_DISPLAY_REFERENCES = 50;
const SEVERITY_RANK: Readonly<Record<LspDiagnosticSeverity, number>> = {
  error: 0,
  warning: 1,
  information: 2,
  hint: 3,
};

export interface LspToolDeps {
  readonly lspService: LspService;
  readonly lspConfig?: LspConfig;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffix = '\n...[truncated]';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let sliced = Buffer.from(text, 'utf8').subarray(0, budget).toString('utf8');
  while (Buffer.byteLength(sliced, 'utf8') > budget) {
    sliced = sliced.slice(0, -1);
  }
  return `${sliced}${suffix}`;
}

function requirePositiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new KernelError('tool_args_invalid', {
      detail: `${field} must be a 1-based integer >= 1`,
    });
  }
  return value;
}

function formatLocationLine(location: LspLocation): string {
  const line = location.range.start.line + 1;
  const column = location.range.start.character + 1;
  return `${location.path}:${line}:${column}`;
}

function sortDiagnostics(items: readonly LspDiagnostic[]): LspDiagnostic[] {
  return [...items].sort((left, right) => {
    const rankDiff = SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity];
    if (rankDiff !== 0) return rankDiff;
    const lineDiff = left.range.start.line - right.range.start.line;
    if (lineDiff !== 0) return lineDiff;
    return left.range.start.character - right.range.start.character;
  });
}

function formatDiagnosticItem(item: LspDiagnostic): {
  readonly severity: LspDiagnosticSeverity;
  readonly line: number;
  readonly column: number;
  readonly message: string;
  readonly code?: string | number;
  readonly source?: string;
} {
  return {
    severity: item.severity,
    line: item.range.start.line + 1,
    column: item.range.start.character + 1,
    message: item.message,
    ...(item.code === undefined ? {} : { code: item.code }),
    ...(item.source === undefined ? {} : { source: item.source }),
  };
}

/**
 * Format post-edit diagnostics into a compact human/model-readable text block.
 *
 * @experimental
 */
export function formatPostEditDiagnosticsText(diagnostics: PostEditDiagnosticsResult): string {
  if (diagnostics.status === 'unavailable') {
    return `\nDiagnostics unavailable (${diagnostics.reason ?? 'unknown'}).`;
  }
  if (diagnostics.items.length === 0) {
    return '\nDiagnostics: clean (0 issues).';
  }
  const header = diagnostics.truncated
    ? `\nDiagnostics (${diagnostics.shown} of ${diagnostics.total} shown, truncated):`
    : `\nDiagnostics (${diagnostics.total}):`;
  const lines = diagnostics.items.map((item) => {
    const codePart = item.code === undefined ? '' : ` [${item.code}]`;
    return `- ${item.severity}${codePart} line ${item.line}, col ${item.column}: ${item.message}`;
  });
  return `${header}\n${lines.join('\n')}`;
}

/**
 * Collect bounded incremental diagnostics ONLY if an LSP server for this file
 * is already running in the workspace (never cold-starts on `edit`/`write`).
 * Never throws or rolls back a successful file edit.
 *
 * @experimental
 */
export async function collectPostEditDiagnostics(
  lspService: LspService,
  input: {
    readonly filePath: string;
    readonly workspaceRoot: string;
    readonly boundary: string;
    readonly text: string;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
    readonly maxItems?: number;
  },
): Promise<PostEditDiagnosticsResult | undefined> {
  if (!lspService.enabled) return undefined;
  if (!lspService.hasActiveSession(input.workspaceRoot, input.filePath)) {
    return undefined;
  }

  const maxItems = input.maxItems ?? DEFAULT_LSP_CONFIG.maxDiagnosticsPerFile;
  const timeoutMs = input.timeoutMs ?? DEFAULT_LSP_CONFIG.postEditDiagnosticsTimeoutMs;

  try {
    const synced = await lspService.syncFile({
      filePath: input.filePath,
      workspaceRoot: input.workspaceRoot,
      boundary: input.boundary,
      text: input.text,
      signal: input.signal,
    });
    const diagResult = await lspService.getDiagnostics(input.filePath, {
      workspaceRoot: input.workspaceRoot,
      boundary: input.boundary,
      waitForUpdateAfterVersion: synced.version,
      timeoutMs,
      maxItems: Math.max(maxItems, 200),
      signal: input.signal,
    });
    if (!diagResult.available) {
      return {
        status: 'unavailable',
        reason: diagResult.unavailableReason ?? 'diagnostics_unavailable',
        total: 0,
        shown: 0,
        truncated: false,
        items: [],
      };
    }
    const sorted = sortDiagnostics(diagResult.diagnostics);
    const total = sorted.length;
    const shownItems = sorted.slice(0, maxItems).map(formatDiagnosticItem);
    const truncated = total > maxItems;
    return {
      status: total === 0 ? 'clean' : 'ok',
      total,
      shown: shownItems.length,
      truncated,
      items: shownItems,
    };
  } catch (error) {
    const reason = error instanceof KernelError
      ? error.code
      : error instanceof Error
        ? error.message
        : String(error);
    return {
      status: 'unavailable',
      reason,
      total: 0,
      shown: 0,
      truncated: false,
      items: [],
    };
  }
}

/**
 * Create the `lsp` tool backed by `LSP_SERVICE`.
 *
 * @experimental
 */
export function createLspTool(deps: LspToolDeps): ToolDefinition {
  const lspConfig = deps.lspConfig ?? DEFAULT_LSP_CONFIG;

  return {
    name: 'lsp',
    access: 'read',
    readOnly: true,
    execution: 'serial',
    description: 'Query language server intelligence for a workspace file. '
      + 'Supports `goToDefinition`, `findReferences`, `goToImplementation`, `hover`, and `diagnostics`. '
      + 'Input `line` and `column` are 1-based (UTF-16 code units). Returned coordinates are also 1-based.',
    parameters: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: [...LSP_TOOL_OPERATIONS],
          description: 'LSP operation to execute.',
        },
        filePath: {
          type: 'string',
          description: 'File path relative to the workspace root (must stay inside the workspace boundary).',
        },
        line: {
          type: 'integer',
          minimum: 1,
          description: '1-based line number (required for goToDefinition, findReferences, goToImplementation, and hover).',
        },
        column: {
          type: 'integer',
          minimum: 1,
          description: '1-based UTF-16 column number (required for goToDefinition, findReferences, goToImplementation, and hover).',
        },
      },
      required: ['operation', 'filePath'],
    },
    async run(rawArgs: unknown, context: ToolContext) {
      const args = (isPlainRecord(rawArgs) ? rawArgs : {}) as {
        operation?: unknown;
        filePath?: unknown;
        line?: unknown;
        column?: unknown;
      };
      if (typeof args.operation !== 'string' || !(LSP_TOOL_OPERATIONS as readonly string[]).includes(args.operation)) {
        throw new KernelError('tool_args_invalid', {
          detail: `operation must be one of ${LSP_TOOL_OPERATIONS.join(', ')}`,
        });
      }
      if (typeof args.filePath !== 'string' || args.filePath.trim() === '') {
        throw new KernelError('tool_args_invalid', { detail: 'filePath must be a non-empty string' });
      }
      if (!deps.lspService.enabled) {
        throw new KernelError('lsp_disabled', { detail: 'LSP service is disabled by configuration' });
      }

      const workspaceRoot = workingDirectoryOf(context.config);
      const boundary = boundaryOf(context.config);
      const maxBytes = resultLimit(context.config);

      if (args.operation === 'diagnostics') {
        const synced = await deps.lspService.syncFile({
          filePath: args.filePath,
          workspaceRoot,
          boundary,
          signal: context.signal,
        });
        const diagResult = await deps.lspService.getDiagnostics(args.filePath, {
          workspaceRoot,
          boundary,
          waitForUpdateAfterVersion: synced.version,
          timeoutMs: lspConfig.postEditDiagnosticsTimeoutMs,
          maxItems: Math.max(lspConfig.maxDiagnosticsPerFile, 200),
          signal: context.signal,
        });
        if (!diagResult.available) {
          throw new KernelError('lsp_diagnostics_unavailable', {
            detail: diagResult.unavailableReason ?? 'diagnostics unavailable',
          });
        }
        const sorted = sortDiagnostics(diagResult.diagnostics);
        const total = sorted.length;
        const limit = lspConfig.maxDiagnosticsPerFile;
        const items = sorted.slice(0, limit).map(formatDiagnosticItem);
        const truncated = total > limit;
        const text = total === 0
          ? `${diagResult.path}: 0 diagnostics`
          : [
            `${diagResult.path}: ${total} diagnostic(s)${truncated ? ` (showing ${items.length})` : ''}`,
            ...items.map((item) => {
              const codePart = item.code === undefined ? '' : ` [${item.code}]`;
              return `- ${item.severity}${codePart} ${diagResult.path}:${item.line}:${item.column}: ${item.message}`;
            }),
          ].join('\n');
        return {
          text: truncateUtf8(text, maxBytes),
          total,
          truncated,
          diagnostics: items,
        };
      }

      const line = requirePositiveInt(args.line, 'line');
      const column = requirePositiveInt(args.column, 'column');
      const result = await deps.lspService.query({
        operation: args.operation as LspOperation,
        filePath: args.filePath,
        position: { line: line - 1, character: column - 1 },
        workspaceRoot,
        boundary,
        signal: context.signal,
      });

      if (result.operation === 'hover') {
        const text = result.contents === null || result.contents.trim() === ''
          ? '(no hover information)'
          : result.contents;
        const range = result.range === undefined
          ? undefined
          : {
            start: { line: result.range.start.line + 1, character: result.range.start.character + 1 },
            end: { line: result.range.end.line + 1, character: result.range.end.character + 1 },
          };
        return {
          text: truncateUtf8(text, maxBytes),
          ...(range === undefined ? {} : { range }),
        };
      }

      const total = result.locations.length;
      const truncated = total > MAX_DISPLAY_REFERENCES;
      const shownLocations = truncated ? result.locations.slice(0, MAX_DISPLAY_REFERENCES) : result.locations;
      const locations = shownLocations.map((loc) => ({
        path: loc.path,
        line: loc.range.start.line + 1,
        column: loc.range.start.character + 1,
        endLine: loc.range.end.line + 1,
        endColumn: loc.range.end.character + 1,
      }));
      const text = total === 0
        ? '(no locations found)'
        : [
          `${total} location(s)${truncated ? ` (showing first ${shownLocations.length})` : ''}:`,
          ...shownLocations.map((loc) => `- ${formatLocationLine(loc)}`),
        ].join('\n');

      return {
        text: truncateUtf8(text, maxBytes),
        total,
        truncated,
        locations,
      };
    },
  };
}

/**
 * Plugin wrapper registering `lsp` on a `Kernel`.
 *
 * @experimental
 */
export function createLspPlugin(deps: LspToolDeps): Plugin<Kernel> {
  return {
    name: 'ligule-lsp',
    setup(kernel) {
      return kernel.register(createLspTool(deps));
    },
  };
}
