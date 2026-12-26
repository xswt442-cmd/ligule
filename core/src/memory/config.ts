/**
 * Configuration schema and validation for Ligule cross-session memory pipeline.
 *
 * @experimental Introduced in v0.1.6; contract may evolve before v0.2.0.
 */
import { KernelError } from '../errors.js';

export interface MemoryConfig {
  readonly enabled: boolean;
  readonly idleDelayMs: number;
  readonly maxUnusedDays: number;
  readonly maxIndexBytes: number;
  readonly extractBatchLimit: number;
}

export const DEFAULT_MEMORY_CONFIG: MemoryConfig = Object.freeze({
  enabled: false,
  idleDelayMs: 60_000,
  maxUnusedDays: 30,
  maxIndexBytes: 4_096,
  extractBatchLimit: 4,
});

const MEMORY_CONFIG_FIELDS = new Set([
  'enabled',
  'idleDelayMs',
  'maxUnusedDays',
  'maxIndexBytes',
  'extractBatchLimit',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function intInRange(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new KernelError('memory_config_invalid', {
      detail: `memory.${field} must be an integer between ${min} and ${max}`,
    });
  }
  return value;
}

/** Parse and validate `[memory]` configuration with safe defaults (`enabled: false`). */
export function parseMemoryConfig(value: unknown): MemoryConfig {
  if (value === undefined) return DEFAULT_MEMORY_CONFIG;
  if (!isPlainRecord(value)) {
    throw new KernelError('memory_config_invalid', { detail: 'memory configuration must be a table' });
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (!MEMORY_CONFIG_FIELDS.has(key)) {
      throw new KernelError('memory_config_invalid', { detail: `unsupported memory field: ${key}` });
    }
  }
  const enabled = value.enabled === undefined ? DEFAULT_MEMORY_CONFIG.enabled : value.enabled;
  if (typeof enabled !== 'boolean') {
    throw new KernelError('memory_config_invalid', { detail: 'memory.enabled must be a boolean' });
  }
  const idleDelayMs = value.idleDelayMs === undefined
    ? DEFAULT_MEMORY_CONFIG.idleDelayMs
    : intInRange(value.idleDelayMs, 'idleDelayMs', 1_000, 86_400_000);
  const maxUnusedDays = value.maxUnusedDays === undefined
    ? DEFAULT_MEMORY_CONFIG.maxUnusedDays
    : intInRange(value.maxUnusedDays, 'maxUnusedDays', 1, 3650);
  const maxIndexBytes = value.maxIndexBytes === undefined
    ? DEFAULT_MEMORY_CONFIG.maxIndexBytes
    : intInRange(value.maxIndexBytes, 'maxIndexBytes', 512, 16_384);
  const extractBatchLimit = value.extractBatchLimit === undefined
    ? DEFAULT_MEMORY_CONFIG.extractBatchLimit
    : intInRange(value.extractBatchLimit, 'extractBatchLimit', 1, 16);
  return Object.freeze({
    enabled,
    idleDelayMs,
    maxUnusedDays,
    maxIndexBytes,
    extractBatchLimit,
  });
}

/** Extract and validate `[memory]` from a merged ConfigSnapshot. */
export function memoryConfigOf(config: Readonly<Record<string, unknown>>): MemoryConfig {
  return parseMemoryConfig(config.memory);
}
