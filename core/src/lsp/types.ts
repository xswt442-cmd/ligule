/**
 * Contracts for the LSP capability seam (`LSP_SERVICE`) and stdio language server manager.
 * All positions and ranges inside this module use 0-based UTF-16 LSP coordinates.
 *
 * @experimental Introduced in v0.1.7; contract may evolve before v0.2.0.
 */

/**
 * Closed set of semantic LSP navigation/inspection operations.
 *
 * @experimental
 */
export type LspOperation = 'goToDefinition' | 'findReferences' | 'goToImplementation' | 'hover';

/**
 * 0-based UTF-16 line and character position (LSP protocol coordinate space).
 *
 * @experimental
 */
export interface LspPosition {
  readonly line: number;
  readonly character: number;
}

/**
 * 0-based UTF-16 half-open range (LSP protocol coordinate space).
 *
 * @experimental
 */
export interface LspRange {
  readonly start: LspPosition;
  readonly end: LspPosition;
}

/**
 * Workspace-relative location returned by definition, references, or implementation queries.
 *
 * @experimental
 */
export interface LspLocation {
  readonly path: string;
  readonly range: LspRange;
}

/**
 * Diagnostic severity mapped from LSP numeric values (1=error, 2=warning, 3=info, 4=hint).
 *
 * @experimental
 */
export type LspDiagnosticSeverity = 'error' | 'warning' | 'information' | 'hint';

/**
 * Normalized diagnostic entry cached from `textDocument/publishDiagnostics`.
 *
 * @experimental
 */
export interface LspDiagnostic {
  readonly severity: LspDiagnosticSeverity;
  readonly message: string;
  readonly range: LspRange;
  readonly source?: string;
  readonly code?: string | number;
}

/**
 * Definition of a single configured stdio language server.
 *
 * @experimental
 */
export interface LspServerConfig {
  readonly languageId: string;
  readonly extensions: readonly string[];
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

/**
 * Validated `[lsp]` runtime configuration (sourced from trusted layers only).
 *
 * @experimental
 */
export interface LspConfig {
  readonly enabled: boolean;
  readonly requestTimeoutMs: number;
  readonly initTimeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly maxDiagnosticsPerFile: number;
  readonly postEditTimeoutMs: number;
  readonly servers: readonly LspServerConfig[];
}

/**
 * Input for a semantic LSP query (0-based UTF-16 coordinates).
 *
 * @experimental
 */
export interface LspQueryInput {
  readonly operation: LspOperation;
  readonly filePath: string;
  readonly position: LspPosition;
  readonly workspaceRoot: string;
  readonly boundary: string;
  readonly signal?: AbortSignal;
  readonly requestTimeoutMs?: number;
  readonly initTimeoutMs?: number;
}

/**
 * Result returned by `LspService.query()`.
 *
 * @experimental
 */
export type LspQueryResult =
  | {
    readonly operation: 'goToDefinition' | 'findReferences' | 'goToImplementation';
    readonly languageId: string;
    readonly locations: readonly LspLocation[];
  }
  | {
    readonly operation: 'hover';
    readonly languageId: string;
    readonly contents: string | null;
    readonly range?: LspRange;
  };

/**
 * Input for synchronizing an opened or edited file with an LSP server.
 *
 * @experimental
 */
export interface LspSyncFileInput {
  readonly filePath: string;
  readonly workspaceRoot: string;
  readonly boundary: string;
  readonly text?: string;
  readonly signal?: AbortSignal;
  readonly requestTimeoutMs?: number;
  readonly initTimeoutMs?: number;
}

/**
 * Options for reading diagnostics from `LspService.getDiagnostics()`.
 *
 * @experimental
 */
export interface LspDiagnosticsOptions {
  readonly workspaceRoot?: string;
  readonly boundary?: string;
  readonly timeoutMs?: number;
  readonly maxItems?: number;
  readonly waitForUpdateAfterVersion?: number;
  readonly signal?: AbortSignal;
}

/**
 * Diagnostics snapshot returned for a file.
 *
 * @experimental
 */
export interface LspDiagnosticsResult {
  readonly available: boolean;
  readonly path: string;
  readonly languageId?: string;
  readonly version?: number;
  readonly total?: number;
  readonly diagnostics: readonly LspDiagnostic[];
  readonly truncated: boolean;
  readonly unavailableReason?: string;
}

/**
 * Capability seam contract for stdio language server management.
 *
 * @experimental
 */
export interface LspService {
  readonly enabled: boolean;
  query(input: LspQueryInput): Promise<LspQueryResult>;
  syncFile(input: LspSyncFileInput): Promise<{ readonly languageId: string; readonly version: number; readonly started: boolean }>;
  hasActiveSession(workspaceRoot: string, filePath: string): boolean;
  getDiagnostics(filePath: string, options?: LspDiagnosticsOptions): Promise<LspDiagnosticsResult>;
  retainWorkspace?(workspaceRoot: string, ownerId: string): void;
  releaseWorkspace?(workspaceRoot: string, ownerId: string): Promise<void>;
  closeWorkspace(workspaceRoot: string): Promise<void>;
  close(): Promise<void>;
}
