/**
 * Public entry point for Ligule's stdio LSP client and workspace server manager.
 *
 * @experimental Introduced in v0.1.7; contract may evolve before v0.2.0.
 */
export { DEFAULT_LSP_CONFIG, DEFAULT_LSP_SERVERS, lspConfigOf, matchLspServer, parseLspConfig } from './config.js';
export { createLspService, type LspServiceOptions } from './manager.js';
export {
  createLspFrameDecoder,
  createLspStdioClient,
  encodeLspFrame,
  MAX_LSP_FRAME_BYTES,
  type LspFrameDecoder,
  type LspStdioClient,
  type LspStdioClientOptions,
} from './stdio-client.js';
export type {
  LspConfig,
  LspDiagnostic,
  LspDiagnosticSeverity,
  LspDiagnosticsOptions,
  LspDiagnosticsResult,
  LspLocation,
  LspOperation,
  LspPosition,
  LspQueryInput,
  LspQueryResult,
  LspRange,
  LspServerConfig,
  LspService,
  LspSyncFileInput,
} from './types.js';
