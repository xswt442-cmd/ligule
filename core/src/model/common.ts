import { createHash } from 'node:crypto';
import { KernelError } from '../kernel/error.js';
import type { ModelRequest, ProviderEvent } from '../kernel/loop.js';
import { isRecord } from '../shared/guards.js';
import type { ProviderCapabilities } from './http.js';

export const WIRE_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/u;
export const WIRE_TOOL_ALIAS_PREFIX = 'ligule_';

export interface ToolNameMapping {
  encode(name: string): string;
  decode(name: string): string;
}

export function toolNameMapping(request: ModelRequest): ToolNameMapping {
  const names = new Set<string>();
  for (const tool of request.tools ?? []) names.add(tool.name);
  for (const message of request.messages ?? []) {
    if (message.role === 'assistant') {
      for (const call of message.toolCalls ?? []) names.add(call.name);
    }
  }
  const encoded = new Set([...names].filter((name) => !WIRE_TOOL_NAME.test(name)));
  const aliasOf = (name: string) => `${WIRE_TOOL_ALIAS_PREFIX}${createHash('sha256').update(name).digest('hex').slice(0, 48)}`;
  // Invalid tool name aliases may collide with another valid name; keep encoding until disjoint.
  while (true) {
    const aliases = new Map<string, string>();
    for (const name of encoded) {
      const alias = aliasOf(name);
      const previous = aliases.get(alias);
      if (previous !== undefined && previous !== name) {
        throw new KernelError('provider_tool_name_collision', { detail: `${previous} and ${name} share a wire alias` });
      }
      aliases.set(alias, name);
    }
    const collisions = [...names].filter((name) => !encoded.has(name) && aliases.has(name));
    if (collisions.length === 0) break;
    for (const name of collisions) encoded.add(name);
  }
  const toWire = new Map<string, string>();
  const fromWire = new Map<string, string>();
  for (const name of names) {
    const wireName = encoded.has(name) ? aliasOf(name) : name;
    const previous = fromWire.get(wireName);
    if (previous !== undefined && previous !== name) {
      throw new KernelError('provider_tool_name_collision', { detail: `${previous} and ${name} share wire name ${wireName}` });
    }
    toWire.set(name, wireName);
    fromWire.set(wireName, name);
  }
  return {
    encode(name: string) {
      const mapped = toWire.get(name);
      if (mapped !== undefined) return mapped;
      if (WIRE_TOOL_NAME.test(name) && !fromWire.has(name)) return name;
      const alias = aliasOf(name);
      if (fromWire.has(alias) && fromWire.get(alias) !== name) {
        throw new KernelError('provider_tool_name_collision', { detail: `${fromWire.get(alias)} and ${name} share wire name ${alias}` });
      }
      return alias;
    },
    decode(name: string) {
      return fromWire.get(name) ?? name;
    },
  };
}

export type JsonRecord = Record<string, unknown>;

export interface ModelProvider<Capabilities extends ProviderCapabilities = ProviderCapabilities> {
  readonly imageInput: boolean;
  readonly requiresCompletion: true;
  readonly name: string;
  readonly model: string;
  readonly capabilities: Capabilities;
  readonly outputTokens: number;
  stream(request: ModelRequest, options?: { readonly signal?: AbortSignal | null }): AsyncGenerator<ProviderEvent>;
  withModel(model: string): ModelProvider<Capabilities>;
}

export function asRecord(value: unknown, detail: string): JsonRecord {
  if (!isRecord(value)) {
    throw new KernelError('provider_stream_invalid', { detail });
  }
  return value;
}

export function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function booleanCapability(value: boolean | number, name: string): boolean {
  if (typeof value !== 'boolean') {
    throw new KernelError('provider_capability_invalid', { detail: `${name} must be a boolean` });
  }
  return value;
}

export function numberCapability(value: boolean | number, name: string): number {
  if (typeof value !== 'number') {
    throw new KernelError('provider_capability_invalid', { detail: `${name} must be a number` });
  }
  return value;
}

// 参数无法解析时立即报错。空参数片段表示无参数调用，不等同于参数缺失。
export function parseArgs(json: string): unknown {
  if (json === '') return {};
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed;
  } catch {
    throw new KernelError('provider_tool_args_invalid', { detail: 'tool arguments are not valid JSON' });
  }
}
