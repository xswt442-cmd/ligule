/**
 * Parser for optional Code Mode leading `// @options:` directives.
 * Preserves line numbering so runtime stack traces map directly to the input script.
 *
 * @experimental Introduced in v0.1.7; contract may evolve before v0.2.0.
 */
import { KernelError } from '../errors.js';
import type { CodemodeSourceOptions, ParsedCodemodeSource } from './types.js';

const OPTIONS_DIRECTIVE_PATTERN = /^[ \t]*\/\/[ \t]*@options[ \t]*:(.*)$/;
const KNOWN_OPTION_KEYS = new Set(['max_output_tokens', 'timeout_ms']);
const MAX_OPTIONS_OUTPUT_TOKENS = 100_000;
const MAX_OPTIONS_TIMEOUT_MS = 600_000;

function rejectSource(detail: string): never {
  throw new KernelError('codemode_source_invalid', { detail });
}

function parsePositiveSafeInt(
  value: unknown,
  key: string,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
    rejectSource(`@options.${key} must be an integer between 1 and ${max}`);
  }
  return value;
}

function parseOptionsJson(rawJson: string): CodemodeSourceOptions {
  const trimmed = rawJson.trim();
  if (trimmed === '') {
    rejectSource('@options directive requires a JSON object');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new KernelError('codemode_source_invalid', {
      cause: error,
      detail: '@options directive contains invalid JSON',
    });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    rejectSource('@options directive must be a JSON object');
  }
  const record = parsed as Record<string, unknown>;
  const options: { max_output_tokens?: number; timeout_ms?: number } = {};
  for (const key of Object.keys(record)) {
    if (!KNOWN_OPTION_KEYS.has(key)) {
      rejectSource(`unknown @options field: ${key}`);
    }
    if (key === 'max_output_tokens') {
      options.max_output_tokens = parsePositiveSafeInt(record[key], key, MAX_OPTIONS_OUTPUT_TOKENS);
    } else if (key === 'timeout_ms') {
      options.timeout_ms = parsePositiveSafeInt(record[key], key, MAX_OPTIONS_TIMEOUT_MS);
    }
  }
  return Object.freeze(options);
}

/**
 * Parse a Code Mode script and extract an optional first-line `// @options:` directive.
 * Rejects non-first-line directives, unknown option keys, invalid ranges, and empty bodies.
 *
 * @experimental
 */
export function parseCodemodeSource(source: string): ParsedCodemodeSource {
  if (typeof source !== 'string') {
    rejectSource('script source must be a string');
  }
  if (source.trim() === '') {
    rejectSource('script body must not be empty');
  }

  const lines = source.split('\n');
  const firstLineRaw = lines[0] ?? '';
  const firstLine = firstLineRaw.endsWith('\r') ? firstLineRaw.slice(0, -1) : firstLineRaw;
  const firstMatch = OPTIONS_DIRECTIVE_PATTERN.exec(firstLine);

  let options: CodemodeSourceOptions = Object.freeze({});
  let hasOptionsDirective = false;
  let bodyLines = lines;

  if (firstMatch !== null) {
    hasOptionsDirective = true;
    options = parseOptionsJson(firstMatch[1] ?? '');
    // Replace the directive line with an empty line so stack trace line numbers remain exact.
    bodyLines = [firstLineRaw.endsWith('\r') ? '\r' : '', ...lines.slice(1)];
  }

  for (let index = 1; index < lines.length; index += 1) {
    const raw = lines[index] ?? '';
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (OPTIONS_DIRECTIVE_PATTERN.test(line)) {
      rejectSource(`@options directive is only allowed on the first line (found on line ${index + 1})`);
    }
  }

  const code = bodyLines.join('\n');
  if (code.trim() === '') {
    rejectSource('script body must not be empty after @options directive');
  }

  return {
    code,
    options,
    hasOptionsDirective,
  };
}
