/**
 * Configuration schema and validation for Code Mode (`[codemode]`).
 *
 * @experimental Introduced in v0.1.7; contract may evolve before v0.2.0.
 */
import { KernelError } from '../errors.js';

/**
 * Validated `[codemode]` settings controlling the QuickJS-WASM `run_code` tool.
 *
 * @experimental
 */
export interface CodemodeConfig {
  readonly enabled: boolean;
  readonly maxTimeoutMs: number;
  readonly memoryLimitBytes: number;
  readonly maxCallsPerRun: number;
}

/**
 * Default `[codemode]` configuration values.
 *
 * @experimental
 */
export const DEFAULT_CODEMODE_CONFIG: CodemodeConfig = Object.freeze({
  enabled: true,
  maxTimeoutMs: 60_000,
  memoryLimitBytes: 64 * 1024 * 1024,
  maxCallsPerRun: 64,
});

const CODEMODE_FIELDS = new Set([
  'enabled',
  'maxTimeoutMs',
  'memoryLimitBytes',
  'maxCallsPerRun',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function intInRange(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new KernelError('codemode_config_invalid', {
      detail: `codemode.${field} must be an integer between ${min} and ${max}`,
    });
  }
  return value;
}

/**
 * Parse and validate a `[codemode]` table.
 *
 * @experimental
 */
export function parseCodemodeConfig(value: unknown): CodemodeConfig {
  if (value === undefined) return DEFAULT_CODEMODE_CONFIG;
  if (!isPlainRecord(value)) {
    throw new KernelError('codemode_config_invalid', { detail: 'codemode configuration must be a table' });
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (!CODEMODE_FIELDS.has(key)) {
      throw new KernelError('codemode_config_invalid', { detail: `unsupported codemode field: ${key}` });
    }
  }
  const enabled = value.enabled === undefined ? DEFAULT_CODEMODE_CONFIG.enabled : value.enabled;
  if (typeof enabled !== 'boolean') {
    throw new KernelError('codemode_config_invalid', { detail: 'codemode.enabled must be a boolean' });
  }
  const maxTimeoutMs = value.maxTimeoutMs === undefined
    ? DEFAULT_CODEMODE_CONFIG.maxTimeoutMs
    : intInRange(value.maxTimeoutMs, 'maxTimeoutMs', 1_000, 300_000);
  const memoryLimitBytes = value.memoryLimitBytes === undefined
    ? DEFAULT_CODEMODE_CONFIG.memoryLimitBytes
    : intInRange(value.memoryLimitBytes, 'memoryLimitBytes', 4 * 1024 * 1024, 512 * 1024 * 1024);
  const maxCallsPerRun = value.maxCallsPerRun === undefined
    ? DEFAULT_CODEMODE_CONFIG.maxCallsPerRun
    : intInRange(value.maxCallsPerRun, 'maxCallsPerRun', 1, 512);
  return Object.freeze({
    enabled,
    maxTimeoutMs,
    memoryLimitBytes,
    maxCallsPerRun,
  });
}

/**
 * Extract and validate `[codemode]` from a merged `ConfigSnapshot`.
 *
 * @experimental
 */
export function codemodeConfigOf(config: Readonly<Record<string, unknown>>): CodemodeConfig {
  return parseCodemodeConfig(config.codemode);
}
