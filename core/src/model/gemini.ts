// 原生 Gemini API 适配器：`POST <base>/v1beta/models/<model>:streamGenerateContent?alt=sse` 与 `:generateContent`。
// 鉴权统一使用 `x-goog-api-key` 请求头，严禁将密钥拼入 URL query string。
import { randomUUID } from 'node:crypto';
import { KernelError } from '../kernel/error.js';
import type { ModelMessage, ModelRequest, ProviderEvent } from '../kernel/loop.js';
import type { ImageReference } from '../media.js';
import { isRecord } from '../shared/guards.js';
import {
  asRecord,
  booleanCapability,
  numberCapability,
  tokenCount,
  toolNameMapping,
  type JsonRecord,
  type ModelProvider,
  type ToolNameMapping,
} from './common.js';
import {
  apiRoot,
  assertAllAnswered,
  assertSecureTransport,
  DEFAULT_RETRY,
  open,
  parseSse,
  readCredential,
  readJson,
  resolveCapabilities,
  resultText,
  type ProviderCapabilities,
  type RetryPolicy,
} from './http.js';
import { imageInputOf, resolveRequestImages } from './images.js';
import { outputTokenCeiling, resolveOutputTokens } from './output-budget.js';

/** @experimental Introduced in v0.1.6; contract may evolve before v0.2.0. */
export interface GeminiCapabilities extends ProviderCapabilities {
  readonly streaming: boolean;
  readonly parallelToolCalls: boolean;
  readonly maxOutputTokens: number;
}

/** @experimental Introduced in v0.1.6; contract may evolve before v0.2.0. */
export interface GeminiProviderOptions {
  readonly imageInput?: boolean;
  readonly baseUrl?: unknown;
  readonly model?: unknown;
  readonly apiKeyEnv?: string;
  readonly capabilities?: Readonly<Record<string, unknown>>;
  readonly outputTokens?: unknown;
  readonly declaredOutputLimit?: unknown;
  readonly contextTokens?: unknown;
  readonly retry?: RetryPolicy;
}

export const GEMINI_CAPABILITIES: GeminiCapabilities = Object.freeze({
  streaming: true,
  parallelToolCalls: true,
  maxOutputTokens: 8192,
});

export function geminiCapabilities(requested: Readonly<Record<string, unknown>> = {}): GeminiCapabilities {
  const resolved = resolveCapabilities(GEMINI_CAPABILITIES, requested);
  return Object.freeze({
    streaming: booleanCapability(resolved.streaming, 'streaming'),
    parallelToolCalls: booleanCapability(resolved.parallelToolCalls, 'parallelToolCalls'),
    maxOutputTokens: numberCapability(resolved.maxOutputTokens, 'maxOutputTokens'),
  });
}

function geminiRoot(baseUrl: unknown): string {
  const root = apiRoot(baseUrl);
  assertSecureTransport(root);
  return root.endsWith('/v1beta') ? root : `${root}/v1beta`;
}

type GeminiPart =
  | { readonly text: string }
  | { readonly inlineData: { readonly mimeType: string; readonly data: string } }
  | { readonly functionCall: { readonly id?: string; readonly name: string; readonly args: unknown }; readonly thoughtSignature?: string }
  | { readonly functionResponse: { readonly id?: string; readonly name: string; readonly response: Record<string, unknown> } };

interface GeminiContent {
  readonly role: 'user' | 'model';
  readonly parts: GeminiPart[];
}

function toGeminiContents(
  view: readonly ModelMessage[],
  images: ReadonlyMap<ImageReference, string>,
  toolNames: ToolNameMapping,
): GeminiContent[] {
  assertAllAnswered(view);
  const contents: GeminiContent[] = [];
  const callNames = new Map<string, string>();
  for (const entry of view) {
    if (entry.role === 'user') {
      contents.push({ role: 'user', parts: [{ text: entry.text }] });
      continue;
    }
    if (entry.role === 'assistant') {
      const parts: GeminiPart[] = [];
      if (entry.text !== '') parts.push({ text: entry.text });
      for (const call of entry.toolCalls ?? []) {
        const wireName = toolNames.encode(call.name);
        callNames.set(call.id, wireName);
        parts.push({
          functionCall: {
            ...(call.id === '' ? {} : { id: call.id }),
            name: wireName,
            args: call.args ?? {},
          },
          ...(call.thoughtSignature === undefined ? {} : { thoughtSignature: call.thoughtSignature }),
        });
      }
      if (parts.length > 0) contents.push({ role: 'model', parts });
      continue;
    }
    const name = (entry.id !== undefined ? callNames.get(entry.id) : undefined) ?? toolNames.encode(entry.tool ?? 'tool');
    const raw = resultText(entry.content) ?? '';
    let responsePayload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      responsePayload = isRecord(parsed) ? parsed : { result: parsed };
    } catch {
      responsePayload = { result: raw };
    }
    const parts: GeminiPart[] = [{
      functionResponse: {
        ...(entry.id === undefined || entry.id === '' ? {} : { id: entry.id }),
        name,
        response: responsePayload,
      },
    }];
    for (const reference of entry.images ?? []) {
      const image = images.get(reference);
      if (image === undefined) throw new KernelError('image_reference_invalid');
      parts.push({ inlineData: { mimeType: reference.mimeType, data: image } });
    }
    const last = contents[contents.length - 1];
    if (last?.role === 'user' && last.parts.some((part) => 'functionResponse' in part)) {
      last.parts.push(...parts);
    } else {
      contents.push({ role: 'user', parts });
    }
  }
  return contents;
}

function geminiUsageEvent(usage: JsonRecord): ProviderEvent | undefined {
  const promptPresent = Object.hasOwn(usage, 'promptTokenCount');
  const candidatesPresent = Object.hasOwn(usage, 'candidatesTokenCount');
  const cachedPresent = Object.hasOwn(usage, 'cachedContentTokenCount');
  const input = tokenCount(usage.promptTokenCount);
  const output = tokenCount(usage.candidatesTokenCount);
  const cached = cachedPresent ? tokenCount(usage.cachedContentTokenCount) : null;
  if (!cachedPresent && input === null && output === null) return undefined;
  const consistent = input !== null && cached !== null ? cached <= input : null;
  const miss = input !== null && cached !== null && cached <= input ? input - cached : null;
  const sourceFields = [
    ...(promptPresent ? [{ field: 'promptTokenCount', tokens: input }] : []),
    ...(candidatesPresent ? [{ field: 'candidatesTokenCount', tokens: output }] : []),
    ...(cachedPresent ? [{ field: 'cachedContentTokenCount', tokens: cached }] : []),
  ];
  return {
    type: 'usage',
    input,
    output,
    ...(cachedPresent ? {
      cache: {
        source: 'gemini' as const,
        sourceFields,
        hitInputTokens: cached,
        missInputTokens: miss,
        creationInputTokens: null,
        uncachedInputTokens: null,
        providerInputIncludesCache: true,
        consistent,
      },
    } : {}),
  };
}

interface ParsedGeminiToolCall {
  readonly id: string;
  readonly name: string;
  readonly args: unknown;
  readonly thoughtSignature?: string;
}

interface ParsedGeminiChunk {
  readonly events: ProviderEvent[];
  readonly toolCalls: ParsedGeminiToolCall[];
  readonly usage?: JsonRecord;
  readonly finishReason?: string;
}

function parseGeminiPayload(
  raw: unknown,
  callCounter: { value: number; prefix: string },
  seenCallIds: Set<string>,
): ParsedGeminiChunk {
  const chunk = asRecord(raw, 'a Gemini response chunk is not an object');
  if (isRecord(chunk.promptFeedback) && typeof chunk.promptFeedback.blockReason === 'string' && chunk.promptFeedback.blockReason !== '') {
    throw new KernelError('provider_finish_reason_invalid', { detail: `prompt blocked: ${chunk.promptFeedback.blockReason}` });
  }
  const usage = chunk.usageMetadata === undefined || chunk.usageMetadata === null
    ? undefined
    : asRecord(chunk.usageMetadata, 'Gemini usageMetadata is not an object');
  const events: ProviderEvent[] = [];
  const toolCalls: ParsedGeminiToolCall[] = [];
  let finishReason: string | undefined;

  if (chunk.candidates !== undefined) {
    if (!Array.isArray(chunk.candidates)) {
      throw new KernelError('provider_stream_invalid', { detail: 'Gemini candidates is not an array' });
    }
    if (chunk.candidates.length > 0) {
      const candidate = asRecord(chunk.candidates[0], 'a Gemini candidate is not an object');
      if (typeof candidate.finishReason === 'string' && candidate.finishReason !== '') {
        finishReason = candidate.finishReason;
      }
      if (candidate.content !== undefined && candidate.content !== null) {
        const content = asRecord(candidate.content, 'Gemini candidate content is not an object');
        if (content.parts !== undefined) {
          if (!Array.isArray(content.parts)) {
            throw new KernelError('provider_stream_invalid', { detail: 'Gemini content.parts is not an array' });
          }
          for (const rawPart of content.parts) {
            const part = asRecord(rawPart, 'a Gemini part is not an object');
            if (typeof part.text === 'string' && part.text !== '') {
              if (part.thought === true) events.push({ type: 'reasoning', text: part.text });
              else events.push({ type: 'text', text: part.text });
            } else if (part.functionCall !== undefined) {
              const call = asRecord(part.functionCall, 'a Gemini functionCall is not an object');
              const name = typeof call.name === 'string' ? call.name : '';
              if (name === '') throw new KernelError('provider_tool_call_invalid', { detail: 'Gemini functionCall missing name' });
              const rawId = typeof call.id === 'string' && call.id !== '' ? call.id : undefined;
              const id = rawId ?? `gemini_call_${callCounter.prefix}_${++callCounter.value}`;
              if (seenCallIds.has(id)) throw new KernelError('provider_tool_call_invalid', { detail: 'duplicate Gemini tool call id' });
              seenCallIds.add(id);
              const args = call.args === undefined ? {} : call.args;
              const thoughtSignature = typeof part.thoughtSignature === 'string' && part.thoughtSignature !== ''
                ? part.thoughtSignature
                : undefined;
              toolCalls.push({ id, name, args, ...(thoughtSignature === undefined ? {} : { thoughtSignature }) });
            }
          }
        }
      }
    }
  }
  return { events, toolCalls, ...(usage === undefined ? {} : { usage }), ...(finishReason === undefined ? {} : { finishReason }) };
}

function finalizeGeminiEvents(
  finishReason: string | undefined,
  toolCalls: readonly ParsedGeminiToolCall[],
  usage: JsonRecord | undefined,
  toolNames: ToolNameMapping,
): ProviderEvent[] {
  if (finishReason === undefined) throw new KernelError('provider_stream_incomplete');
  const events: ProviderEvent[] = [];
  if (finishReason === 'MAX_TOKENS') {
    if (usage !== undefined) {
      const event = geminiUsageEvent(usage);
      if (event !== undefined) events.push(event);
    }
    events.push({ type: 'finish', reason: 'max_tokens' });
    return events;
  }
  if (finishReason !== 'STOP') {
    throw new KernelError('provider_finish_reason_invalid', { detail: finishReason });
  }
  for (const call of toolCalls) {
    events.push({
      type: 'tool-call',
      id: call.id,
      name: toolNames.decode(call.name),
      args: call.args,
      ...(call.thoughtSignature === undefined ? {} : { thoughtSignature: call.thoughtSignature }),
    });
  }
  if (usage !== undefined) {
    const event = geminiUsageEvent(usage);
    if (event !== undefined) events.push(event);
  }
  events.push({ type: 'finish', reason: toolCalls.length > 0 ? 'tool_calls' : 'stop' });
  return events;
}

/**
 * Create a native Gemini API (`v1beta`) model provider authenticating via `x-goog-api-key`.
 *
 * @experimental Introduced in v0.1.6; contract may evolve before v0.2.0.
 */
export function createGeminiProvider({
  baseUrl,
  model,
  apiKeyEnv = 'LIGULE_API_KEY',
  capabilities,
  outputTokens,
  declaredOutputLimit,
  contextTokens,
  imageInput: declaredImageInput,
  retry = DEFAULT_RETRY,
}: GeminiProviderOptions = {}): ModelProvider<GeminiCapabilities> {
  const root = geminiRoot(baseUrl);
  if (typeof model !== 'string' || model === '') throw new KernelError('provider_model_required');
  const modelId = model;
  const effective = geminiCapabilities(capabilities);
  const imageInput = imageInputOf(root, modelId, declaredImageInput, 'gemini');
  const budgetLimits = {
    defaultTokens: effective.maxOutputTokens,
    configuredLimit: capabilities?.maxOutputTokens === undefined ? undefined : effective.maxOutputTokens,
    ...(declaredOutputLimit === undefined ? {} : { declaredOutputLimit }),
  };
  const maxOutputTokens = outputTokenCeiling({ baseUrl: root, model: modelId, ...budgetLimits });
  const budget = resolveOutputTokens({ baseUrl: root, model: modelId, requested: outputTokens, ...budgetLimits, contextLimit: contextTokens });

  async function* stream(request: ModelRequest, { signal }: { readonly signal?: AbortSignal | null } = {}): AsyncGenerator<ProviderEvent> {
    assertAllAnswered(request.messages ?? []);
    const images = await resolveRequestImages(request, imageInput, signal);
    const toolNames = toolNameMapping(request);
    const body: Record<string, unknown> = {
      contents: toGeminiContents(request.messages ?? [], images, toolNames),
      generationConfig: { maxOutputTokens: budget },
      ...(request.system ? { systemInstruction: { parts: [{ text: request.system }] } } : {}),
      ...(request.tools === undefined || request.tools.length === 0 ? {} : {
        tools: [{
          functionDeclarations: request.tools.map((tool) => ({
            name: toolNames.encode(tool.name),
            description: tool.description,
            parametersJsonSchema: tool.parameters,
          })),
        }],
      }),
    };
    const encodedModel = encodeURIComponent(modelId);
    const endpoint = effective.streaming
      ? `${root}/models/${encodedModel}:streamGenerateContent?alt=sse`
      : `${root}/models/${encodedModel}:generateContent`;
    assertSecureTransport(endpoint);
    const response = await open(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        'content-type': 'application/json',
        'accept': effective.streaming ? 'text/event-stream' : 'application/json',
        'x-goog-api-key': await readCredential(apiKeyEnv),
      },
      body: JSON.stringify(body),
    }, retry);
    if (response.body === null) throw new KernelError('provider_stream_missing');

    const callCounter = { value: 0, prefix: randomUUID().slice(0, 8) };
    const seenCallIds = new Set<string>();
    if (!effective.streaming) {
      const parsed = parseGeminiPayload(await readJson(response, signal), callCounter, seenCallIds);
      for (const event of parsed.events) yield event;
      for (const event of finalizeGeminiEvents(parsed.finishReason, parsed.toolCalls, parsed.usage, toolNames)) yield event;
      return;
    }

    const toolCalls: ParsedGeminiToolCall[] = [];
    let usage: JsonRecord | undefined;
    let finishReason: string | undefined;
    for await (const rawEvent of parseSse(response.body, { signal })) {
      const parsed = parseGeminiPayload(rawEvent, callCounter, seenCallIds);
      for (const event of parsed.events) yield event;
      toolCalls.push(...parsed.toolCalls);
      if (parsed.usage !== undefined) usage = parsed.usage;
      if (parsed.finishReason !== undefined) finishReason = parsed.finishReason;
    }
    for (const event of finalizeGeminiEvents(finishReason, toolCalls, usage, toolNames)) yield event;
  }

  const provider = {
    imageInput,
    name: 'gemini',
    requiresCompletion: true as const,
    model: modelId,
    capabilities: effective,
    maxOutputTokens,
    outputTokens: budget,
    stream,
    withModel(next: string) {
      return createGeminiProvider({
        baseUrl,
        model: next,
        apiKeyEnv,
        capabilities,
        outputTokens,
        ...(next === modelId ? { declaredOutputLimit, contextTokens, imageInput: declaredImageInput } : {}),
        retry,
      });
    },
  };
  return Object.freeze(provider);
}
