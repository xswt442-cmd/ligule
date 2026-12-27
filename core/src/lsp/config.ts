/**
 * Trusted `[lsp]` configuration loader and built-in known language server manifest.
 * Never downloads executables from the network; project-layer executable commands are forbidden.
 *
 * @experimental Introduced in v0.1.7; contract may evolve before v0.2.0.
 */
import { extname } from 'node:path';
import { KernelError } from '../errors.js';
import type { LspConfig, LspServerConfig } from './types.js';

/**
 * Known built-in server descriptors probed strictly by local executable name.
 *
 * @experimental
 */
export const DEFAULT_LSP_SERVERS: readonly LspServerConfig[] = Object.freeze([
  Object.freeze({
    languageId: 'typescript',
    extensions: Object.freeze(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']),
    command: 'typescript-language-server',
    args: Object.freeze(['--stdio']),
  }),
  Object.freeze({
    languageId: 'python',
    extensions: Object.freeze(['.py', '.pyi']),
    command: 'pyright-langserver',
    args: Object.freeze(['--stdio']),
  }),
  Object.freeze({
    languageId: 'rust',
    extensions: Object.freeze(['.rs']),
    command: 'rust-analyzer',
    args: Object.freeze([]),
  }),
  Object.freeze({
    languageId: 'go',
    extensions: Object.freeze(['.go']),
    command: 'gopls',
    args: Object.freeze([]),
  }),
]);

/**
 * Default `[lsp]` limits and timeouts.
 *
 * @experimental
 */
export const DEFAULT_LSP_CONFIG: LspConfig = Object.freeze({
  enabled: true,
  requestTimeoutMs: 10_000,
  initTimeoutMs: 15_000,
  idleTimeoutMs: 300_000,
  maxDiagnosticsPerFile: 20,
  postEditDiagnosticsTimeoutMs: 2_000,
  servers: DEFAULT_LSP_SERVERS,
});

const LSP_FIELDS = new Set([
  'enabled',
  'requestTimeoutMs',
  'initTimeoutMs',
  'idleTimeoutMs',
  'maxDiagnosticsPerFile',
  'postEditDiagnosticsTimeoutMs',
  'servers',
]);

const SERVER_FIELDS = new Set(['languageId', 'extensions', 'command', 'args', 'env']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function intInRange(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new KernelError('lsp_config_invalid', {
      detail: `lsp.${field} must be an integer between ${min} and ${max}`,
    });
  }
  return value;
}

function parseServerConfig(raw: unknown): LspServerConfig {
  if (!isPlainRecord(raw)) {
    throw new KernelError('lsp_config_invalid', { detail: 'lsp server entry must be a table' });
  }
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (!SERVER_FIELDS.has(key)) {
      throw new KernelError('lsp_config_invalid', { detail: `unsupported lsp server field: ${key}` });
    }
  }
  if (typeof raw.languageId !== 'string' || raw.languageId.trim() === '') {
    throw new KernelError('lsp_config_invalid', { detail: 'lsp server languageId must be a non-empty string' });
  }
  if (typeof raw.command !== 'string' || raw.command.trim() === '') {
    throw new KernelError('lsp_config_invalid', { detail: `lsp server ${raw.languageId} command must be a non-empty string` });
  }
  if (!Array.isArray(raw.extensions) || raw.extensions.length === 0
    || raw.extensions.some((ext) => typeof ext !== 'string' || !ext.startsWith('.') || ext.length < 2)) {
    throw new KernelError('lsp_config_invalid', {
      detail: `lsp server ${raw.languageId} extensions must be a non-empty array of dot-prefixed extensions`,
    });
  }
  const args = raw.args === undefined ? [] : raw.args;
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    throw new KernelError('lsp_config_invalid', {
      detail: `lsp server ${raw.languageId} args must be an array of strings`,
    });
  }
  let env: Record<string, string> | undefined;
  if (raw.env !== undefined) {
    if (!isPlainRecord(raw.env)) {
      throw new KernelError('lsp_config_invalid', {
        detail: `lsp server ${raw.languageId} env must be a string map`,
      });
    }
    env = {};
    for (const [k, v] of Object.entries(raw.env)) {
      if (typeof v !== 'string') {
        throw new KernelError('lsp_config_invalid', {
          detail: `lsp server ${raw.languageId} env.${k} must be a string`,
        });
      }
      env[k] = v;
    }
  }
  return Object.freeze({
    languageId: raw.languageId.trim(),
    extensions: Object.freeze(raw.extensions.map((ext) => (ext as string).toLowerCase())),
    command: raw.command.trim(),
    args: Object.freeze([...args] as string[]),
    ...(env === undefined ? {} : { env: Object.freeze(env) }),
  });
}

/**
 * Parse and validate `[lsp]` configuration from trusted layers.
 *
 * @experimental
 */
export function parseLspConfig(value: unknown): LspConfig {
  if (value === undefined) return DEFAULT_LSP_CONFIG;
  if (!isPlainRecord(value)) {
    throw new KernelError('lsp_config_invalid', { detail: 'lsp configuration must be a table' });
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (!LSP_FIELDS.has(key)) {
      throw new KernelError('lsp_config_invalid', { detail: `unsupported lsp field: ${key}` });
    }
  }
  const enabled = value.enabled === undefined ? DEFAULT_LSP_CONFIG.enabled : value.enabled;
  if (typeof enabled !== 'boolean') {
    throw new KernelError('lsp_config_invalid', { detail: 'lsp.enabled must be a boolean' });
  }
  const requestTimeoutMs = value.requestTimeoutMs === undefined
    ? DEFAULT_LSP_CONFIG.requestTimeoutMs
    : intInRange(value.requestTimeoutMs, 'requestTimeoutMs', 500, 120_000);
  const initTimeoutMs = value.initTimeoutMs === undefined
    ? DEFAULT_LSP_CONFIG.initTimeoutMs
    : intInRange(value.initTimeoutMs, 'initTimeoutMs', 500, 120_000);
  const idleTimeoutMs = value.idleTimeoutMs === undefined
    ? DEFAULT_LSP_CONFIG.idleTimeoutMs
    : intInRange(value.idleTimeoutMs, 'idleTimeoutMs', 1_000, 3_600_000);
  const maxDiagnosticsPerFile = value.maxDiagnosticsPerFile === undefined
    ? DEFAULT_LSP_CONFIG.maxDiagnosticsPerFile
    : intInRange(value.maxDiagnosticsPerFile, 'maxDiagnosticsPerFile', 1, 200);
  const postEditDiagnosticsTimeoutMs = value.postEditDiagnosticsTimeoutMs === undefined
    ? DEFAULT_LSP_CONFIG.postEditDiagnosticsTimeoutMs
    : intInRange(value.postEditDiagnosticsTimeoutMs, 'postEditDiagnosticsTimeoutMs', 100, 30_000);

  let servers: readonly LspServerConfig[] = DEFAULT_LSP_SERVERS;
  if (value.servers !== undefined) {
    if (!Array.isArray(value.servers)) {
      throw new KernelError('lsp_config_invalid', { detail: 'lsp.servers must be an array of tables' });
    }
    const merged = new Map<string, LspServerConfig>();
    for (const builtin of DEFAULT_LSP_SERVERS) merged.set(builtin.languageId, builtin);
    for (const entry of value.servers) {
      const parsed = parseServerConfig(entry);
      merged.set(parsed.languageId, parsed);
    }
    servers = Object.freeze([...merged.values()]);
  }

  return Object.freeze({
    enabled,
    requestTimeoutMs,
    initTimeoutMs,
    idleTimeoutMs,
    maxDiagnosticsPerFile,
    postEditDiagnosticsTimeoutMs,
    servers,
  });
}

/**
 * Extract validated `[lsp]` config from a merged `ConfigSnapshot`.
 *
 * @experimental
 */
export function lspConfigOf(config: Readonly<Record<string, unknown>>): LspConfig {
  return parseLspConfig(config.lsp);
}

/**
 * Match a file path extension to its configured LSP server entry.
 *
 * @experimental
 */
export function matchLspServer(filePath: string, servers: readonly LspServerConfig[]): LspServerConfig | undefined {
  const ext = extname(filePath).toLowerCase();
  if (ext === '') return undefined;
  return servers.find((server) => server.extensions.includes(ext));
}
