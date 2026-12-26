// OpenAI Responses API 适配器：支持 `POST <base>/responses`（HTTP SSE / JSON）
// 以及 `responsesWebSocket === true` 时的 Node.js 24 原生 WebSocket（`<ws-base>/responses`）。
// 地址校验、重试策略、SSE 解析与凭据读取统一复用 `model/http.ts`。
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { KernelError } from '../kernel/error.js';
import type { ModelMessage, ModelRequest, ProviderEvent } from '../kernel/loop.js';
import type { ImageReference } from '../media.js';
import { isRecord } from '../shared/guards.js';
import {
  asRecord,
  booleanCapability,
  numberCapability,
  parseArgs,
  tokenCount,
  type JsonRecord,
  type ModelProvider as BaseModelProvider,
} from './common.js';
import {
  apiRoot,
  assertAllAnswered,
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

export interface ResponsesCapabilities extends ProviderCapabilities {
  readonly streaming: boolean;
  readonly parallelToolCalls: boolean;
  readonly maxOutputTokens: number;
  readonly webSocket: boolean;
}

export interface ResponsesProviderOptions {
  readonly imageInput?: boolean;
  readonly baseUrl?: unknown;
  readonly model?: unknown;
  readonly apiKeyEnv?: string;
  readonly capabilities?: Readonly<Record<string, unknown>>;
  readonly outputTokens?: unknown;
  readonly declaredOutputLimit?: unknown;
  readonly contextTokens?: unknown;
  readonly responsesWebSocket?: boolean;
  readonly retry?: RetryPolicy;
}

export interface ResponsesStreamOptions {
  readonly signal?: AbortSignal | null;
  readonly previousResponseId?: string;
  readonly previousResponseBaseUrl?: string;
  readonly previousResponseModel?: string;
}

export interface ResponsesModelProvider extends BaseModelProvider<ResponsesCapabilities> {
  readonly maxOutputTokens: number;
  readonly lastResponseId: string | undefined;
  readonly responsesWebSocket: boolean;
  stream(request: ModelRequest, options?: ResponsesStreamOptions): AsyncGenerator<ProviderEvent>;
  withModel(model: string): ResponsesModelProvider;
  close(): void;
}

export const RESPONSES_CAPABILITIES: ResponsesCapabilities = Object.freeze({
  streaming: true,
  parallelToolCalls: true,
  maxOutputTokens: 16384,
  webSocket: true,
});

export function responsesCapabilities(requested: Readonly<Record<string, unknown>> = {}): ResponsesCapabilities {
  const resolved = resolveCapabilities(RESPONSES_CAPABILITIES, requested);
  return Object.freeze({
    streaming: booleanCapability(resolved.streaming, 'streaming'),
    parallelToolCalls: booleanCapability(resolved.parallelToolCalls, 'parallelToolCalls'),
    maxOutputTokens: numberCapability(resolved.maxOutputTokens, 'maxOutputTokens'),
    webSocket: booleanCapability(resolved.webSocket, 'webSocket'),
  });
}

const WIRE_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/u;
const WIRE_TOOL_ALIAS_PREFIX = 'ligule_';

interface ToolNameMapping {
  encode(name: string): string;
  decode(name: string): string;
}

function toolNameMapping(request: ModelRequest): ToolNameMapping {
  const names = new Set<string>();
  for (const tool of request.tools ?? []) names.add(tool.name);
  for (const message of request.messages ?? []) {
    if (message.role === 'assistant') {
      for (const call of message.toolCalls ?? []) names.add(call.name);
    }
  }
  const encoded = new Set([...names].filter((name) => !WIRE_TOOL_NAME.test(name)));
  const aliasOf = (name: string) => `${WIRE_TOOL_ALIAS_PREFIX}${createHash('sha256').update(name).digest('hex').slice(0, 48)}`;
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
    encode: (name) => toWire.get(name) ?? name,
    decode: (name) => fromWire.get(name) ?? name,
  };
}

type ResponsesContentPart =
  | { readonly type: 'input_text'; readonly text: string }
  | { readonly type: 'input_image'; readonly image_url: string };

type ResponsesInputItem =
  | { readonly role: 'user'; readonly content: string | readonly ResponsesContentPart[] }
  | { readonly type: 'message'; readonly role: 'assistant'; readonly content: readonly { readonly type: 'output_text'; readonly text: string }[] }
  | { readonly type: 'function_call'; readonly call_id: string; readonly name: string; readonly arguments: string }
  | { readonly type: 'function_call_output'; readonly call_id: string; readonly output: string };

function toWireInput(
  view: readonly ModelMessage[],
  toolNames: ToolNameMapping,
  images: ReadonlyMap<ImageReference, string>,
): ResponsesInputItem[] {
  assertAllAnswered(view);
  const input: ResponsesInputItem[] = [];
  let pendingImages: ResponsesContentPart[] = [];
  const flushImages = () => {
    if (pendingImages.length === 0) return;
    input.push({ role: 'user', content: pendingImages });
    pendingImages = [];
  };
  for (const entry of view) {
    if (entry.role !== 'tool') flushImages();
    if (entry.role === 'user') {
      input.push({ role: 'user', content: entry.text });
    } else if (entry.role === 'assistant') {
      if (entry.text !== '') {
        input.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: entry.text }],
        });
      }
      for (const call of entry.toolCalls ?? []) {
        input.push({
          type: 'function_call',
          call_id: call.id,
          name: toolNames.encode(call.name),
          arguments: JSON.stringify(call.args ?? {}),
        });
      }
    } else {
      input.push({
        type: 'function_call_output',
        call_id: entry.id ?? '',
        output: resultText(entry.content) ?? '',
      });
      for (const reference of entry.images ?? []) {
        const image = images.get(reference);
        if (image === undefined) throw new KernelError('image_reference_invalid');
        pendingImages.push(
          { type: 'input_text', text: `Image from tool call ${entry.id ?? ''}: ${reference.id}` },
          { type: 'input_image', image_url: `data:${reference.mimeType};base64,${image}` },
        );
      }
    }
  }
  flushImages();
  return input;
}

function responsesUsageEvent(usage: JsonRecord): ProviderEvent | undefined {
  const inputPresent = Object.hasOwn(usage, 'input_tokens');
  const outputPresent = Object.hasOwn(usage, 'output_tokens');
  const details = isRecord(usage.input_tokens_details) ? usage.input_tokens_details : undefined;
  const cachedPresent = details !== undefined && Object.hasOwn(details, 'cached_tokens');
  const input = tokenCount(usage.input_tokens);
  const output = tokenCount(usage.output_tokens);
  const cached = cachedPresent ? tokenCount(details?.cached_tokens) : null;
  if (!cachedPresent && input === null && output === null) return undefined;
  const consistent = input !== null && cached !== null ? cached <= input : null;
  const miss = input !== null && cached !== null && cached <= input ? input - cached : null;
  const sourceFields = [
    ...(inputPresent ? [{ field: 'input_tokens', tokens: input }] : []),
    ...(outputPresent ? [{ field: 'output_tokens', tokens: output }] : []),
    ...(cachedPresent ? [{ field: 'input_tokens_details.cached_tokens', tokens: cached }] : []),
  ];
  return {
    type: 'usage',
    input,
    output,
    ...(cachedPresent ? {
      cache: {
        source: 'openai-responses' as const,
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

interface PendingCall {
  callId: string;
  name: string;
  json: string;
  index: number;
}

function wsUrlOf(root: string): string {
  const parsed = new URL(`${root}/responses`);
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  return parsed.toString();
}

function backoffMs(baseDelayMs: number, attempt: number): number {
  return baseDelayMs * 2 ** (attempt - 1) * (0.9 + Math.random() * 0.2);
}

function safeErrorDetail(value: unknown, fallback: string): string {
  if (!isRecord(value)) return fallback;
  const code = typeof value.code === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/u.test(value.code) ? value.code : undefined;
  const type = typeof value.type === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/u.test(value.type) ? value.type : undefined;
  return code ?? type ?? fallback;
}

class ResponsesStreamState {
  readonly callsByKey = new Map<string, PendingCall>();
  responseId: string | undefined;
  usage: JsonRecord | undefined;
  terminal: 'completed' | 'incomplete' | undefined;
  incompleteReason: string | undefined;
  nextIndex = 0;

  private ensureCall(key: string, outputIndex?: number): PendingCall {
    let call = this.callsByKey.get(key);
    if (call === undefined) {
      call = { callId: '', name: '', json: '', index: outputIndex ?? this.nextIndex++ };
      this.callsByKey.set(key, call);
    } else if (outputIndex !== undefined) {
      call.index = outputIndex;
    }
    return call;
  }

  private captureResponse(value: unknown): void {
    if (!isRecord(value)) return;
    if (typeof value.id === 'string' && value.id !== '') this.responseId = value.id;
    if (value.usage !== undefined && value.usage !== null) {
      this.usage = asRecord(value.usage, 'response usage is not an object');
    }
    if (isRecord(value.incomplete_details) && typeof value.incomplete_details.reason === 'string') {
      this.incompleteReason = value.incomplete_details.reason;
    }
  }

  handle(rawEvent: unknown): ProviderEvent[] {
    const event = asRecord(rawEvent, 'a responses event is not an object');
    const type = event.type;
    if (typeof type !== 'string') {
      throw new KernelError('provider_stream_invalid', { detail: 'responses event missing type' });
    }
    if (type === 'response.created' || type === 'response.in_progress') {
      this.captureResponse(event.response);
      return [];
    }
    if (type === 'response.output_text.delta') {
      if (typeof event.delta !== 'string') throw new KernelError('provider_stream_invalid', { detail: 'output_text delta is not a string' });
      return event.delta === '' ? [] : [{ type: 'text', text: event.delta }];
    }
    if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
      if (typeof event.delta !== 'string') throw new KernelError('provider_stream_invalid', { detail: 'reasoning delta is not a string' });
      return event.delta === '' ? [] : [{ type: 'reasoning', text: event.delta }];
    }
    if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      const item = isRecord(event.item) ? event.item : undefined;
      if (item === undefined || item.type !== 'function_call') return [];
      const outputIndex = typeof event.output_index === 'number' && Number.isInteger(event.output_index) ? event.output_index : undefined;
      const key = typeof item.id === 'string' && item.id !== ''
        ? item.id
        : outputIndex !== undefined ? `idx:${outputIndex}` : `idx:${this.nextIndex}`;
      const call = this.ensureCall(key, outputIndex);
      if (typeof item.call_id === 'string' && item.call_id !== '') call.callId = item.call_id;
      if (typeof item.name === 'string' && item.name !== '') call.name = item.name;
      if (typeof item.arguments === 'string' && item.arguments !== '' && call.json === '') {
        call.json = item.arguments;
      }
      return [];
    }
    if (type === 'response.function_call_arguments.delta') {
      const outputIndex = typeof event.output_index === 'number' && Number.isInteger(event.output_index) ? event.output_index : undefined;
      const key = typeof event.item_id === 'string' && event.item_id !== ''
        ? event.item_id
        : outputIndex !== undefined ? `idx:${outputIndex}` : 'idx:0';
      const call = this.ensureCall(key, outputIndex);
      if (typeof event.delta === 'string') call.json += event.delta;
      return [];
    }
    if (type === 'response.function_call_arguments.done') {
      const outputIndex = typeof event.output_index === 'number' && Number.isInteger(event.output_index) ? event.output_index : undefined;
      const key = typeof event.item_id === 'string' && event.item_id !== ''
        ? event.item_id
        : outputIndex !== undefined ? `idx:${outputIndex}` : 'idx:0';
      const call = this.ensureCall(key, outputIndex);
      if (typeof event.name === 'string' && event.name !== '') call.name = event.name;
      if (typeof event.arguments === 'string' && call.json === '') call.json = event.arguments;
      return [];
    }
    if (type === 'response.completed') {
      if (this.terminal !== undefined) throw new KernelError('provider_stream_invalid', { detail: 'duplicate terminal response event' });
      this.captureResponse(event.response);
      this.terminal = 'completed';
      return [];
    }
    if (type === 'response.incomplete') {
      if (this.terminal !== undefined) throw new KernelError('provider_stream_invalid', { detail: 'duplicate terminal response event' });
      this.captureResponse(event.response);
      this.terminal = 'incomplete';
      return [];
    }
    if (type === 'response.failed') {
      this.captureResponse(event.response);
      const errObj = isRecord(event.response) ? event.response.error : undefined;
      throw new KernelError('provider_stream_invalid', { detail: `response failed: ${safeErrorDetail(errObj, 'unknown')}` });
    }
    if (type === 'error') {
      throw new KernelError('provider_stream_invalid', { detail: `responses error: ${safeErrorDetail(event.error ?? event, 'unknown')}` });
    }
    return [];
  }

  finalize(toolNames: ToolNameMapping): ProviderEvent[] {
    if (this.terminal === undefined) throw new KernelError('provider_stream_incomplete');
    const events: ProviderEvent[] = [];
    if (this.terminal === 'incomplete') {
      if (this.incompleteReason !== 'max_output_tokens') {
        throw new KernelError('provider_finish_reason_invalid', {
          detail: this.incompleteReason ?? 'incomplete',
        });
      }
      if (this.usage !== undefined) {
        const usageEvent = responsesUsageEvent(this.usage);
        if (usageEvent !== undefined) events.push(usageEvent);
      }
      events.push({
        type: 'finish',
        reason: 'length',
        ...(this.responseId === undefined ? {} : { responseId: this.responseId }),
      });
      return events;
    }

    const callIds = new Set<string>();
    const calls = [...this.callsByKey.values()].sort((left, right) => left.index - right.index);
    for (const call of calls) {
      if (call.callId === '' || call.name === '' || callIds.has(call.callId)) {
        throw new KernelError('provider_tool_call_invalid');
      }
      callIds.add(call.callId);
      events.push({
        type: 'tool-call',
        id: call.callId,
        name: toolNames.decode(call.name),
        args: parseArgs(call.json),
      });
    }
    if (this.usage !== undefined) {
      const usageEvent = responsesUsageEvent(this.usage);
      if (usageEvent !== undefined) events.push(usageEvent);
    }
    events.push({
      type: 'finish',
      reason: calls.length > 0 ? 'tool_calls' : 'stop',
      ...(this.responseId === undefined ? {} : { responseId: this.responseId }),
    });
    return events;
  }
}

interface WsQueueItem {
  readonly kind: 'message' | 'error' | 'close';
  readonly data?: string;
  readonly reason?: string;
}

class WsSocketSession {
  socket: WebSocket | undefined;
  apiKey: string | undefined;
  active = false;

  close(): void {
    const current = this.socket;
    this.socket = undefined;
    this.apiKey = undefined;
    if (current !== undefined && (current.readyState === WebSocket.CONNECTING || current.readyState === WebSocket.OPEN)) {
      try { current.close(1000, 'client closed'); } catch { /* Socket teardown must not mask caller errors. */ }
    }
  }

  private async openOnce(
    url: string,
    apiKey: string,
    attempt: number,
    signal?: AbortSignal | null,
  ): Promise<WebSocket> {
    if (signal?.aborted) {
      throw new KernelError('provider_cancelled', {
        diagnostics: { category: 'cancelled', attempts: attempt, responseReceived: false, streamReceived: false, recoverable: false },
      });
    }
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${apiKey}` } } as unknown as string[]);
    return await new Promise<WebSocket>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onError);
        ws.removeEventListener('close', onClose);
        signal?.removeEventListener('abort', onAbort);
      };
      const fail = (error: KernelError) => {
        if (settled) return;
        settled = true;
        cleanup();
        try { ws.close(); } catch { /* Ignore close error after failed handshake. */ }
        reject(error);
      };
      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(ws);
      };
      const onError = () => {
        fail(new KernelError('provider_transport_failed', {
          detail: 'responses websocket handshake failed',
          diagnostics: { category: 'transport', attempts: attempt, responseReceived: false, streamReceived: false, recoverable: true },
        }));
      };
      const onClose = (event: CloseEvent) => {
        fail(new KernelError('provider_transport_failed', {
          detail: `responses websocket closed during handshake (${event.code})`,
          diagnostics: { category: 'transport', attempts: attempt, responseReceived: false, streamReceived: false, recoverable: true },
        }));
      };
      const onAbort = () => {
        fail(new KernelError('provider_cancelled', {
          diagnostics: { category: 'cancelled', attempts: attempt, responseReceived: false, streamReceived: false, recoverable: false },
        }));
      };
      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async ensureOpen(
    url: string,
    apiKey: string,
    retry: RetryPolicy,
    signal?: AbortSignal | null,
  ): Promise<{ readonly ws: WebSocket; readonly attempts: number }> {
    if (this.socket !== undefined && this.socket.readyState === WebSocket.OPEN && this.apiKey === apiKey) {
      return { ws: this.socket, attempts: 1 };
    }
    this.close();
    for (let attempt = 1; ; attempt += 1) {
      try {
        const ws = await this.openOnce(url, apiKey, attempt, signal);
        this.socket = ws;
        this.apiKey = apiKey;
        return { ws, attempts: attempt };
      } catch (error) {
        if (error instanceof KernelError && error.code === 'provider_cancelled') throw error;
        if (!retry.retryTransport || attempt >= retry.maxAttempts) throw error;
        try {
          await sleep(backoffMs(retry.baseDelayMs, attempt), undefined, { signal: signal ?? undefined });
        } catch {
          throw new KernelError('provider_cancelled', {
            diagnostics: { category: 'cancelled', attempts: attempt, responseReceived: false, streamReceived: false, recoverable: false },
          });
        }
      }
    }
  }
}

export function createResponsesProvider({
  baseUrl,
  model,
  apiKeyEnv = 'LIGULE_API_KEY',
  capabilities,
  outputTokens,
  declaredOutputLimit,
  contextTokens,
  imageInput: declaredImageInput,
  responsesWebSocket = false,
  retry = DEFAULT_RETRY,
}: ResponsesProviderOptions = {}): ResponsesModelProvider {
  const root = apiRoot(baseUrl);
  if (typeof model !== 'string' || model === '') throw new KernelError('provider_model_required');
  if (typeof responsesWebSocket !== 'boolean') {
    throw new KernelError('model_service_invalid', { detail: 'responsesWebSocket must be a boolean' });
  }
  const effective = responsesCapabilities(capabilities);
  if (responsesWebSocket && !effective.webSocket) {
    throw new KernelError('provider_capability_invalid', { detail: 'webSocket capability is disabled' });
  }
  const imageInput = imageInputOf(root, model, declaredImageInput, 'responses');
  const budgetLimits = {
    defaultTokens: effective.maxOutputTokens,
    configuredLimit: capabilities?.maxOutputTokens === undefined ? undefined : effective.maxOutputTokens,
    ...(declaredOutputLimit === undefined ? {} : { declaredOutputLimit }),
  };
  const maxOutputTokens = outputTokenCeiling({ baseUrl: root, model, ...budgetLimits });
  const budget = resolveOutputTokens({ baseUrl: root, model, requested: outputTokens, ...budgetLimits, contextLimit: contextTokens });

  const wsSession = new WsSocketSession();
  let lastResponseId: string | undefined;

  function resolvePreviousResponseId(request: ModelRequest, options?: ResponsesStreamOptions): string | undefined {
    const candidate = options?.previousResponseId ?? request.previousResponseId;
    if (typeof candidate !== 'string' || candidate === '') return undefined;
    const scopeBase = options?.previousResponseBaseUrl ?? request.previousResponseScope?.baseUrl;
    const scopeModel = options?.previousResponseModel ?? request.previousResponseScope?.model;
    if (scopeBase !== undefined && apiRoot(scopeBase) !== root) return undefined;
    if (scopeModel !== undefined && scopeModel !== model) return undefined;
    return candidate;
  }

  async function* streamWebSocket(
    payload: Record<string, unknown>,
    toolNames: ToolNameMapping,
    signal?: AbortSignal | null,
  ): AsyncGenerator<ProviderEvent> {
    if (wsSession.active) {
      throw new KernelError('provider_transport_failed', {
        detail: 'concurrent responses websocket requests are not supported on one connection',
        diagnostics: { category: 'transport', attempts: 1, responseReceived: false, streamReceived: false, recoverable: false },
      });
    }
    wsSession.active = true;
    let streamReceived = false;
    let attempts = 1;
    let queue: WsQueueItem[] = [];
    let notify: (() => void) | undefined;
    const push = (item: WsQueueItem) => {
      queue.push(item);
      const wake = notify;
      notify = undefined;
      wake?.();
    };
    const nextItem = async (): Promise<WsQueueItem> => {
      while (queue.length === 0) {
        await new Promise<void>((resolve) => { notify = resolve; });
      }
      return queue.shift()!;
    };
    let ws: WebSocket | undefined;
    let completedCleanly = false;
    const onMessage = (event: MessageEvent) => {
      if (typeof event.data === 'string') {
        push({ kind: 'message', data: event.data });
      } else {
        push({ kind: 'error', reason: 'non-text websocket frame received' });
      }
    };
    const onError = () => push({ kind: 'error', reason: 'responses websocket transport error' });
    const onClose = (event: CloseEvent) => push({ kind: 'close', reason: `websocket closed (${event.code})` });
    const onAbort = () => push({ kind: 'error', reason: '__aborted__' });
    try {
      const apiKey = await readCredential(apiKeyEnv);
      const opened = await wsSession.ensureOpen(wsUrlOf(root), apiKey, retry, signal);
      ws = opened.ws;
      attempts = opened.attempts;
      ws.addEventListener('message', onMessage);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) {
        throw new KernelError('provider_cancelled', {
          diagnostics: { category: 'cancelled', attempts, responseReceived: false, streamReceived, recoverable: false },
        });
      }
      const wsPayload: Record<string, unknown> = { type: 'response.create', ...payload };
      delete wsPayload.stream;
      ws.send(JSON.stringify(wsPayload));

      const state = new ResponsesStreamState();
      while (state.terminal === undefined) {
        const item = await nextItem();
        if (item.kind === 'error') {
          if (item.reason === '__aborted__' || signal?.aborted) {
            throw new KernelError('provider_cancelled', {
              diagnostics: { category: 'cancelled', attempts, responseReceived: streamReceived, streamReceived, recoverable: false },
            });
          }
          throw new KernelError('provider_stream_interrupted', {
            detail: item.reason ?? 'responses websocket error',
            diagnostics: { category: streamReceived ? 'stream' : 'transport', attempts, responseReceived: streamReceived, streamReceived, recoverable: !streamReceived },
          });
        }
        if (item.kind === 'close') {
          throw new KernelError('provider_stream_interrupted', {
            detail: item.reason ?? 'responses websocket closed before completion',
            diagnostics: { category: streamReceived ? 'stream' : 'transport', attempts, responseReceived: streamReceived, streamReceived, recoverable: !streamReceived },
          });
        }
        streamReceived = true;
        let parsed: unknown;
        try {
          parsed = JSON.parse(item.data ?? '');
        } catch {
          throw new KernelError('provider_stream_invalid', {
            detail: 'invalid responses websocket JSON frame',
            diagnostics: { category: 'invalid_response', attempts, responseReceived: true, streamReceived: true, recoverable: false },
          });
        }
        for (const event of state.handle(parsed)) yield event;
      }
      const finalEvents = state.finalize(toolNames);
      if (state.responseId !== undefined) lastResponseId = state.responseId;
      for (const event of finalEvents) yield event;
      completedCleanly = true;
    } finally {
      if (ws !== undefined) {
        ws.removeEventListener('message', onMessage);
        ws.removeEventListener('error', onError);
        ws.removeEventListener('close', onClose);
      }
      signal?.removeEventListener('abort', onAbort);
      if (!completedCleanly) wsSession.close();
      wsSession.active = false;
    }
  }

  async function* stream(request: ModelRequest, options?: ResponsesStreamOptions): AsyncGenerator<ProviderEvent> {
    const signal = options?.signal;
    const toolNames = toolNameMapping(request);
    assertAllAnswered(request.messages ?? []);
    const images = await resolveRequestImages(request, imageInput, signal);
    const previousResponseId = resolvePreviousResponseId(request, options);
    const body: Record<string, unknown> = {
      model,
      input: toWireInput(request.messages ?? [], toolNames, images),
      max_output_tokens: budget,
      parallel_tool_calls: effective.parallelToolCalls,
      ...(typeof request.cacheAffinityKey === 'string' && request.cacheAffinityKey !== '' ? { prompt_cache_key: request.cacheAffinityKey } : {}),
      ...(request.system ? { instructions: request.system } : {}),
      ...(previousResponseId === undefined ? {} : { previous_response_id: previousResponseId }),
      ...(request.tools === undefined || request.tools.length === 0 ? {} : {
        tools: request.tools.map((tool) => ({
          type: 'function',
          name: toolNames.encode(tool.name),
          description: tool.description,
          parameters: tool.parameters,
        })),
      }),
    };

    if (responsesWebSocket) {
      yield* streamWebSocket(body, toolNames, signal);
      return;
    }

    body.stream = effective.streaming;
    const response = await open(`${root}/responses`, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        'content-type': 'application/json',
        'accept': effective.streaming ? 'text/event-stream' : 'application/json',
        'authorization': `Bearer ${await readCredential(apiKeyEnv)}`,
      },
      body: JSON.stringify(body),
    }, retry);
    if (response.body === null) throw new KernelError('provider_stream_missing');

    if (!effective.streaming) {
      const payload = asRecord(await readJson(response, signal), 'a responses payload is not an object');
      const state = new ResponsesStreamState();
      if (typeof payload.id === 'string' && payload.id !== '') state.responseId = payload.id;
      if (payload.usage !== undefined && payload.usage !== null) {
        state.usage = asRecord(payload.usage, 'response usage is not an object');
      }
      if (isRecord(payload.incomplete_details) && typeof payload.incomplete_details.reason === 'string') {
        state.incompleteReason = payload.incomplete_details.reason;
      }
      if (payload.status === 'failed') {
        throw new KernelError('provider_stream_invalid', { detail: `response failed: ${safeErrorDetail(payload.error, 'unknown')}` });
      }
      if (payload.status !== 'completed' && payload.status !== 'incomplete') {
        throw new KernelError('provider_stream_incomplete');
      }
      state.terminal = payload.status;
      if (Array.isArray(payload.output)) {
        for (let index = 0; index < payload.output.length; index += 1) {
          const item = asRecord(payload.output[index], 'a response output item is not an object');
          if (item.type === 'message' && Array.isArray(item.content)) {
            for (const rawPart of item.content) {
              const part = asRecord(rawPart, 'a response message content part is not an object');
              if (part.type === 'output_text' && typeof part.text === 'string' && part.text !== '') {
                yield { type: 'text', text: part.text };
              }
            }
          } else if (item.type === 'reasoning' && Array.isArray(item.summary)) {
            for (const rawSummary of item.summary) {
              const summary = asRecord(rawSummary, 'a response reasoning summary is not an object');
              if (typeof summary.text === 'string' && summary.text !== '') {
                yield { type: 'reasoning', text: summary.text };
              }
            }
          } else if (item.type === 'function_call') {
            state.handle({ type: 'response.output_item.done', output_index: index, item });
          }
        }
      }
      const finalEvents = state.finalize(toolNames);
      if (state.responseId !== undefined) lastResponseId = state.responseId;
      for (const event of finalEvents) yield event;
      return;
    }

    const state = new ResponsesStreamState();
    for await (const rawEvent of parseSse(response.body, { signal })) {
      for (const event of state.handle(rawEvent)) yield event;
    }
    const finalEvents = state.finalize(toolNames);
    if (state.responseId !== undefined) lastResponseId = state.responseId;
    for (const event of finalEvents) yield event;
  }

  const provider: ResponsesModelProvider = {
    imageInput,
    name: 'responses',
    requiresCompletion: true as const,
    model,
    capabilities: effective,
    maxOutputTokens,
    outputTokens: budget,
    responsesWebSocket,
    get lastResponseId() {
      return lastResponseId;
    },
    stream,
    close() {
      wsSession.close();
    },
    withModel(next: string) {
      return createResponsesProvider({
        baseUrl,
        model: next,
        apiKeyEnv,
        capabilities,
        outputTokens,
        responsesWebSocket,
        ...(next === model ? { declaredOutputLimit, contextTokens, imageInput: declaredImageInput } : {}),
        retry,
      });
    },
  };
  return Object.freeze(provider);
}
