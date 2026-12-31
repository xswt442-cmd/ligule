/**
 * @experimental Agent Client Protocol (ACP) JSON-RPC 2.0 stdio server.
 * Reuses `core/src/host/control.ts` and Agent Control Grant ceilings without
 * introducing a second session state machine.
 */
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KernelError } from '../kernel/error.js';
import { createPermissionContext } from '../kernel/permission.js';
import { isTrusted } from '../kernel/workspace-trust.js';
import { createInteractivePermissionContext } from '../capability/permission-capabilities.js';
import { delegationPathOf, recordDelegationEvent, requireDelegationGrant } from '../host/agent-control.js';
import { controlErrorCode, createControl, type InteractionType, type McpInitialSettings } from '../host/control.js';
import { loadHostEnvironment } from '../host/environment.js';
import { createHost } from '../host/host.js';
import {
  ACP_MAX_FRAME_BYTES,
  ACP_PROTOCOL_VERSION,
  type AcpContentBlock,
  type AcpInitializeResult,
  type JsonRpcErrorObject,
  type StartAcpServerOptions,
} from './types.js';

const JSON_RPC_PARSE_ERROR = -32700;
const JSON_RPC_INVALID_REQUEST = -32600;
const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INVALID_PARAMS = -32602;
const JSON_RPC_INTERNAL_ERROR = -32603;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function permissionFields(requestId: string, interactionType: InteractionType, details?: unknown) {
  const callId = isRecord(details) ? asOptionalString(details.callId) : undefined;
  return {
    toolCall: {
      toolCallId: callId ?? requestId,
      title: interactionType === 'approval' ? 'Tool approval required' : 'User input required',
      ...(details === undefined ? {} : { rawInput: details }),
    },
    options: interactionType === 'approval'
      ? [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
      ]
      // ACP v1 selections carry only an option ID, so they cannot submit answers.
      : [{ optionId: 'cancel', name: 'Cancel', kind: 'reject_once' }],
  };
}

function emitToolUpdates(
  kind: unknown,
  event: Record<string, unknown>,
  emit: (update: Record<string, unknown>) => void,
): boolean {
  if (kind === 'assistant' && Array.isArray(event.toolCalls)) {
    for (const call of event.toolCalls) {
      if (!isRecord(call) || typeof call.id !== 'string') continue;
      emit({
        sessionUpdate: 'tool_call',
        toolCallId: call.id,
        title: typeof call.name === 'string' ? call.name : call.id,
        status: 'in_progress',
      });
    }
    return true;
  }
  if (kind === 'tool' && typeof event.callId === 'string') {
    const result = isRecord(event.result) ? event.result : event;
    emit({
      sessionUpdate: 'tool_call_update',
      toolCallId: event.callId,
      title: typeof event.tool === 'string' ? event.tool : event.callId,
      status: result.failed === true ? 'failed' : 'completed',
      ...(typeof result.code === 'string' ? { code: result.code } : {}),
    });
    return true;
  }
  return false;
}

function parsePromptBlocks(raw: unknown): string {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new AcpRpcError(JSON_RPC_INVALID_PARAMS, 'acp_prompt_invalid');
  }
  const parts: string[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.type !== 'string') {
      throw new AcpRpcError(JSON_RPC_INVALID_PARAMS, 'acp_prompt_block_invalid');
    }
    const block = item as unknown as AcpContentBlock;
    if (block.type === 'text') {
      if (typeof block.text !== 'string') {
        throw new AcpRpcError(JSON_RPC_INVALID_PARAMS, 'acp_prompt_text_invalid');
      }
      parts.push(block.text);
    } else if (block.type === 'image') {
      throw new AcpRpcError(JSON_RPC_INVALID_PARAMS, 'acp_prompt_image_unsupported');
    } else {
      throw new AcpRpcError(JSON_RPC_INVALID_PARAMS, 'acp_prompt_block_unsupported');
    }
  }
  const combined = parts.join('\n').trim();
  if (combined.length === 0) {
    throw new AcpRpcError(JSON_RPC_INVALID_PARAMS, 'acp_prompt_empty');
  }
  return combined;
}

class AcpRpcError extends Error {
  readonly rpcCode: number;
  readonly detailCode: string;

  constructor(rpcCode: number, detailCode: string) {
    super(detailCode);
    this.name = 'AcpRpcError';
    this.rpcCode = rpcCode;
    this.detailCode = detailCode;
  }
}

function toErrorObject(error: unknown): JsonRpcErrorObject {
  if (error instanceof AcpRpcError) {
    return {
      code: error.rpcCode,
      message: error.detailCode,
      data: { code: error.detailCode },
    };
  }
  const code = controlErrorCode(error);
  return {
    code: JSON_RPC_INTERNAL_ERROR,
    message: code,
    data: { code },
  };
}

function parseInitialSettings(raw: unknown): McpInitialSettings | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new AcpRpcError(JSON_RPC_INVALID_PARAMS, 'acp_initial_invalid');
  return raw as McpInitialSettings;
}

/**
 * Starts the experimental ACP JSON-RPC 2.0 server over stdio (or caller-provided streams).
 */
export async function startAcpServer(options: StartAcpServerOptions): Promise<void> {
  const {
    projectRoot,
    version,
    flags = [],
    modeName,
    operator = false,
    grantId,
    input = process.stdin,
    output = process.stdout,
    errorOutput = process.stderr,
    signal,
  } = options;

  if (!isAbsolute(projectRoot)) throw new KernelError('control_project_required');
  let authorizedRoot: string;
  try {
    authorizedRoot = await realpath(projectRoot);
    if (!(await stat(authorizedRoot)).isDirectory()) throw new KernelError('control_project_required');
  } catch {
    throw new KernelError('control_project_required');
  }
  if (!(await isTrusted(authorizedRoot))) throw new KernelError('control_project_untrusted');

  const grantStorePath = delegationPathOf();
  const grant = grantId === undefined ? undefined : await requireDelegationGrant(grantStorePath, grantId, authorizedRoot);
  if (grant !== undefined && operator && !grant.allowOperator) {
    throw new KernelError('agent_control_operator_not_allowed');
  }
  const operatorEnabled = operator && (grant === undefined || grant.allowOperator);

  const shippedModes = fileURLToPath(new URL('../../modes/', import.meta.url));
  const { layers, ...environment } = await loadHostEnvironment(authorizedRoot, shippedModes, flags);
  const capabilities = await createInteractivePermissionContext({ shellConfig: environment.config, workspaceRoot: authorizedRoot });
  const permission = grant === undefined ? capabilities
    : createPermissionContext(grant.defaultPermissionProfile, grant.defaultNetwork, capabilities.capabilities, {
        profiles: capabilities.profiles,
        limitations: capabilities.limitations,
        partialWorkspaceWriteConfirmationRequired: capabilities.partialWorkspaceWriteConfirmationRequired,
        partialWorkspaceWriteConfirmed: grant.confirmedPartialWorkspaceWrite,
      });
  const agentControl = grant === undefined ? undefined : {
    grantId: grant.id,
    storePath: grantStorePath,
    operator: operatorEnabled,
    validate: () => requireDelegationGrant(grantStorePath, grant.id, authorizedRoot),
  };

  const host = createHost({
    ...environment,
    configLayers: layers,
    loadEnvironment: async (project) => {
      const { layers: freshLayers, ...fresh } = await loadHostEnvironment(project, shippedModes, flags);
      return { ...fresh, layers: freshLayers };
    },
    permission,
    ...(modeName === undefined ? {} : { modeName }),
    interactive: true,
    ...(agentControl === undefined ? {} : { agentControl }),
  });
  if (grant !== undefined) {
    await recordDelegationEvent(grantStorePath, { kind: 'grant.used', grantId: grant.id });
  }

  let closed = false;
  let shutdown: Promise<void> | undefined;
  let nextPermissionId = 1;
  const activeOperations = new Map<string, string>();
  const pendingClientRequests = new Map<string, {
    readonly operationId: string;
    resolve(result: unknown): void;
    reject(error: Error): void;
  }>();
  const settledClientRequests = new Set<string>();
  const MAX_SETTLED_CLIENT_REQUESTS = 256;
  function rememberSettledClientRequest(rpcId: string): void {
    settledClientRequests.add(rpcId);
    while (settledClientRequests.size > MAX_SETTLED_CLIENT_REQUESTS) {
      const oldest = settledClientRequests.values().next().value;
      if (oldest === undefined) break;
      settledClientRequests.delete(oldest);
    }
  }
  const inFlight = new Set<Promise<void>>();

  function writeFrame(payload: Record<string, unknown>): void {
    if (closed) return;
    try {
      output.write(`${JSON.stringify(payload)}\n`);
    } catch {
      errorOutput.write('acp_output_write_failed\n');
      close();
    }
  }

  function sendNotification(method: string, params: Record<string, unknown>): void {
    writeFrame({ jsonrpc: '2.0', method, params });
  }

  function sendResult(id: string | number | null, result: unknown): void {
    writeFrame({ jsonrpc: '2.0', id, result });
  }

  function sendError(id: string | number | null, error: JsonRpcErrorObject): void {
    writeFrame({ jsonrpc: '2.0', id, error });
  }

  function requestClientPermission(
    sessionId: string,
    operationId: string,
    requestId: string,
    interactionType: InteractionType,
    details?: unknown,
  ): Promise<unknown> {
    const rpcId = `acp-perm-${nextPermissionId++}`;
    return new Promise<unknown>((resolve, reject) => {
      pendingClientRequests.set(rpcId, { operationId, resolve, reject });
      writeFrame({
        jsonrpc: '2.0',
        id: rpcId,
        method: 'session/request_permission',
        params: {
          sessionId,
          operationId,
          requestId,
          interactionType,
          ...permissionFields(requestId, interactionType, details),
          ...(details === undefined ? {} : { details }),
        },
      });
    });
  }

  const control = createControl(host, authorizedRoot, {
    operator: operatorEnabled,
    denyInteractionsWithoutOperator: true,
    onEvent(event) {
      if (event.kind === 'run.completed' || event.kind === 'run.cancelled' || event.kind === 'run.failed') {
        if (activeOperations.get(event.sessionId) === event.operationId) {
          activeOperations.delete(event.sessionId);
        }
        for (const [rpcId, pending] of [...pendingClientRequests.entries()]) {
          if (pending.operationId === event.operationId) {
            pendingClientRequests.delete(rpcId);
            rememberSettledClientRequest(rpcId);
            pending.reject(new KernelError('control_operation_finished'));
          }
        }
      }
      const emitUpdate = (update: Record<string, unknown>) => {
        sendNotification('session/update', {
          sessionId: event.sessionId,
          operationId: event.operationId,
          cursor: event.cursor,
          at: event.at,
          update,
        });
      };
      if (event.kind === 'model.delta') {
        const text = typeof event.text === 'string' ? event.text : '';
        emitUpdate({
          sessionUpdate: event.type === 'reasoning' ? 'agent_thought_chunk' : 'agent_message_chunk',
          content: { type: 'text', text },
        });
        return;
      }
      if (event.kind === 'session.event' && emitToolUpdates(event.eventKind, event, emitUpdate)) return;
      emitUpdate({
        sessionUpdate: 'session_info_update',
        ...event,
      });
    },
    onInteractionRequired(interaction) {
      if (!operatorEnabled) return;
      const { sessionId, operationId, requestId, interactionType, details } = interaction;
      const forward = requestClientPermission(sessionId, operationId, requestId, interactionType, details)
        .then((clientResult) => {
          try {
            if (!isRecord(clientResult)) {
              if (interactionType === 'approval') {
                control.replyInteraction({ sessionId, requestId, type: 'approval', decision: 'deny' });
              } else {
                control.cancelInteraction(sessionId, requestId, 'acp_question_rejected');
              }
              return;
            }
            if (interactionType === 'approval') {
              let decision: 'allow' | 'deny' = 'deny';
              if (clientResult.decision === 'allow') {
                decision = 'allow';
              } else if (isRecord(clientResult.outcome)) {
                const outcomeKind = clientResult.outcome.outcome;
                const optionId = clientResult.outcome.optionId;
                if (outcomeKind === 'selected' && optionId === 'allow_once') {
                  decision = 'allow';
                }
              }
              control.replyInteraction({ sessionId, requestId, type: 'approval', decision });
            } else if (isRecord(clientResult.outcome) && (
              clientResult.outcome.outcome === 'cancelled' || clientResult.outcome.optionId === 'cancel'
            )) {
              control.cancelInteraction(sessionId, requestId, 'acp_question_rejected');
            } else {
              control.replyInteraction({
                sessionId,
                requestId,
                type: 'question',
                answers: clientResult.answers,
              });
            }
          } catch (error) {
            if (interactionType === 'question') {
              control.cancelInteraction(sessionId, requestId, controlErrorCode(error));
            }
            errorOutput.write(`acp_interaction_reply_failed: ${controlErrorCode(error)}\n`);
          }
        }, (error: unknown) => {
          if (error instanceof KernelError && error.code === 'control_operation_finished') {
            return;
          }
          try {
            if (interactionType === 'approval') {
              control.replyInteraction({ sessionId, requestId, type: 'approval', decision: 'deny' });
            } else {
              control.cancelInteraction(sessionId, requestId, 'acp_question_rejected');
            }
          } catch (error) {
            errorOutput.write(`acp_interaction_deny_failed: ${controlErrorCode(error)}\n`);
          }
        });
      inFlight.add(forward);
      void forward.finally(() => { inFlight.delete(forward); });
    },
  });

  let grantWatch: NodeJS.Timeout | undefined;
  if (agentControl !== undefined) {
    const checkGrant = () => {
      if (closed) return;
      grantWatch = setTimeout(() => {
        if (closed) return;
        void agentControl.validate().then(checkGrant, async (error: unknown) => {
          grantWatch = undefined;
          try { await control.invalidate(controlErrorCode(error)); }
          catch { errorOutput.write('acp_grant_shutdown_failed\n'); }
        });
      }, 500);
      grantWatch.unref();
    };
    checkGrant();
  }

  let finish!: () => void;
  let fail!: (error: unknown) => void;
  const done = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });

  function close(): void {
    if (shutdown !== undefined) return;
    closed = true;
    for (const pending of pendingClientRequests.values()) {
      pending.reject(new KernelError('control_closed'));
    }
    pendingClientRequests.clear();
    shutdown = (async () => {
      try {
        await control.release();
      } finally {
        await Promise.allSettled([...inFlight]);
      }
    })();
    void shutdown.then(finish, fail);
  }

  async function validateGrantIfPresent(): Promise<void> {
    if (agentControl === undefined) return;
    try {
      await agentControl.validate();
    } catch (error) {
      await control.invalidate(controlErrorCode(error));
      throw error;
    }
  }

  async function handleMethod(method: string, params: unknown): Promise<unknown> {
    await validateGrantIfPresent();
    const args = params === undefined ? {} : isRecord(params) ? params : undefined;
    if (args === undefined) {
      throw new AcpRpcError(JSON_RPC_INVALID_PARAMS, 'acp_params_invalid');
    }

    switch (method) {
      case 'initialize': {
        const result: AcpInitializeResult = {
          protocolVersion: ACP_PROTOCOL_VERSION,
          agentInfo: { name: 'ligule', version },
          agentCapabilities: {
            experimental: true,
            loadSession: true,
            promptCapabilities: { image: false, audio: false, embeddedContext: false },
            sessions: { new: true, load: true, list: true, close: true },
            prompt: { text: true, image: false, streaming: true },
            cancel: true,
            setModel: true,
            approvals: operatorEnabled ? 'bidirectional' : 'deny',
          },
        };
        return result;
      }
      case 'session/new': {
        const project = asOptionalString(args.cwd) ?? asOptionalString(args.projectRoot) ?? authorizedRoot;
        const initial = parseInitialSettings(args.initial);
        return await control.create(project, initial);
      }
      case 'session/load': {
        const project = asOptionalString(args.cwd) ?? asOptionalString(args.projectRoot) ?? authorizedRoot;
        const sessionId = asOptionalString(args.sessionId);
        if (sessionId === undefined) throw new AcpRpcError(JSON_RPC_INVALID_PARAMS, 'acp_session_id_required');
        const opened = await control.open(project, sessionId);
        try {
          const pages: Record<string, unknown>[][] = [];
          let before: number | undefined;
          let previousFirstSeq = Number.POSITIVE_INFINITY;
          let completed = false;
          const MAX_LOAD_PAGES = 500;
          for (let pageIndex = 0; pageIndex < MAX_LOAD_PAGES; pageIndex += 1) {
            const readRes = await host.handle({
              method: 'session.read',
              params: {
                projectRoot: project,
                sessionId,
                limit: 200,
                ...(before === undefined ? {} : { before }),
              },
            }, { notify() {}, request: async () => ({ decision: 'unavailable', code: 'acp_replay_readonly' }) }) as {
              events?: readonly Record<string, unknown>[];
              hasMore?: boolean;
            };
            const batch = Array.isArray(readRes?.events) ? [...readRes.events] : [];
            if (batch.length === 0) {
              completed = true;
              break;
            }
            pages.push(batch);
            const firstSeq = typeof batch[0]?.seq === 'number' ? batch[0].seq : undefined;
            if (readRes?.hasMore !== true) {
              completed = true;
              break;
            }
            if (firstSeq === undefined || firstSeq >= previousFirstSeq || firstSeq <= 0) {
              completed = firstSeq === 0 || readRes?.hasMore !== true;
              break;
            }
            previousFirstSeq = firstSeq;
            before = firstSeq;
          }
          if (!completed) {
            throw new AcpRpcError(-32002, 'acp_history_incomplete');
          }
          const allEvents = pages.reverse().flat();
          const emitReplay = (update: Record<string, unknown>) => sendNotification('session/update', { sessionId, update });
          for (const ev of allEvents) {
            if (ev.kind === 'user' && typeof ev.text === 'string') {
              emitReplay({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: ev.text } });
            } else if (ev.kind === 'assistant' && typeof ev.text === 'string' && ev.text !== '') {
              emitReplay({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ev.text } });
            }
            emitToolUpdates(ev.kind, ev, emitReplay);
          }
        } catch (replayError) {
          await control.close(sessionId).catch(() => {});
          throw replayError;
        }
        return opened;
      }
      case 'session/list': {
        const project = asOptionalString(args.projectRoot) ?? authorizedRoot;
        const limit = typeof args.limit === 'number' && Number.isSafeInteger(args.limit) ? args.limit : 20;
        return await control.list(project, limit);
      }
      case 'session/close': {
        const sessionId = asOptionalString(args.sessionId);
        if (sessionId === undefined) throw new AcpRpcError(JSON_RPC_INVALID_PARAMS, 'acp_session_id_required');
        const result = await control.close(sessionId);
        activeOperations.delete(sessionId);
        return result;
      }
      case 'session/prompt': {
        const sessionId = asOptionalString(args.sessionId);
        if (sessionId === undefined) throw new AcpRpcError(JSON_RPC_INVALID_PARAMS, 'acp_session_id_required');
        const promptText = parsePromptBlocks(args.prompt);
        const requestKey = asOptionalString(args.requestKey);
        const timeoutMs = typeof args.timeoutMs === 'number' && Number.isSafeInteger(args.timeoutMs)
          ? args.timeoutMs
          : 60_000;
        const started = await control.submit(sessionId, promptText, undefined, requestKey);
        const opId = typeof started.operationId === 'string' ? started.operationId : undefined;
        const isOwnActive = opId !== undefined && started.state === 'running';
        if (isOwnActive) activeOperations.set(sessionId, opId);
        let stillRunning = false;
        try {
          const outcome = opId === undefined ? started : await control.await(opId, timeoutMs);
          if (outcome.state === 'running') {
            stillRunning = true;
            return {
              sessionId,
              operationId: opId,
              state: 'running',
              timedOut: true,
              stopReason: 'timed_out',
              ...(outcome.code === undefined ? {} : { code: outcome.code }),
              ...(outcome.summary === undefined ? {} : { summary: outcome.summary }),
              ...(outcome.result === undefined ? {} : { result: outcome.result }),
            };
          }
          return {
            sessionId,
            operationId: opId,
            state: outcome.state,
            stopReason: outcome.state === 'done'
              ? 'end_turn'
              : outcome.state === 'cancelled'
                ? 'cancelled'
                : 'error',
            ...(outcome.code === undefined ? {} : { code: outcome.code }),
            ...(outcome.summary === undefined ? {} : { summary: outcome.summary }),
            ...(outcome.result === undefined ? {} : { result: outcome.result }),
          };
        } finally {
          if (isOwnActive && !stillRunning && activeOperations.get(sessionId) === opId) {
            activeOperations.delete(sessionId);
          }
        }
      }
      case 'session/cancel': {
        const sessionId = asOptionalString(args.sessionId);
        const explicitOpId = asOptionalString(args.operationId);
        const opId = explicitOpId ?? (sessionId === undefined ? undefined : activeOperations.get(sessionId));
        if (opId === undefined) {
          throw new AcpRpcError(JSON_RPC_INVALID_PARAMS, 'acp_operation_not_found');
        }
        return await control.cancel(opId);
      }
      case 'session/set_model': {
        const sessionId = asOptionalString(args.sessionId);
        const provider = asOptionalString(args.provider);
        const model = asOptionalString(args.model);
        if (sessionId === undefined || provider === undefined || model === undefined) {
          throw new AcpRpcError(JSON_RPC_INVALID_PARAMS, 'acp_model_params_invalid');
        }
        return await control.configure(sessionId, { model: { provider, model } });
      }
      default:
        throw new AcpRpcError(JSON_RPC_METHOD_NOT_FOUND, 'acp_method_not_found');
    }
  }

  function processLine(line: string): void {
    if (line.length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      sendError(null, { code: JSON_RPC_PARSE_ERROR, message: 'acp_parse_error' });
      close();
      return;
    }
    if (!isRecord(parsed) || parsed.jsonrpc !== '2.0') {
      sendError(null, { code: JSON_RPC_INVALID_REQUEST, message: 'acp_invalid_request' });
      close();
      return;
    }

    // Response to a server-initiated request (e.g. session/request_permission).
    if (typeof parsed.method !== 'string' && typeof parsed.id === 'string' && pendingClientRequests.has(parsed.id)) {
      const pending = pendingClientRequests.get(parsed.id)!;
      pendingClientRequests.delete(parsed.id);
      if ('error' in parsed && parsed.error !== undefined) {
        pending.reject(new KernelError('control_interaction_denied'));
      } else {
        pending.resolve(parsed.result);
      }
      return;
    }
    if (typeof parsed.method !== 'string' && typeof parsed.id === 'string' && settledClientRequests.has(parsed.id)) {
      settledClientRequests.delete(parsed.id);
      return;
    }

    if (typeof parsed.method !== 'string' || parsed.method.length === 0) {
      sendError(null, { code: JSON_RPC_INVALID_REQUEST, message: 'acp_invalid_request' });
      close();
      return;
    }

    const hasId = 'id' in parsed;
    const id = hasId && (typeof parsed.id === 'string' || typeof parsed.id === 'number' || parsed.id === null)
      ? parsed.id
      : undefined;
    const task = handleMethod(parsed.method, parsed.params).then(
      (result) => {
        if (id !== undefined) sendResult(id, result);
      },
      (error: unknown) => {
        if (id !== undefined) sendError(id, toErrorObject(error));
      },
    );
    inFlight.add(task);
    void task.finally(() => { inFlight.delete(task); });
  }

  let buffer = Buffer.alloc(0);
  function onData(chunk: Buffer | string): void {
    if (closed) return;
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    buffer = Buffer.concat([buffer, incoming]);
    while (!closed) {
      const newlineIndex = buffer.indexOf(0x0a);
      if (newlineIndex === -1) {
        if (buffer.length > ACP_MAX_FRAME_BYTES) {
          sendError(null, { code: JSON_RPC_INVALID_REQUEST, message: 'acp_frame_too_large' });
          close();
        }
        return;
      }
      const lineBuffer = buffer.subarray(0, newlineIndex);
      buffer = buffer.subarray(newlineIndex + 1);
      if (lineBuffer.length > ACP_MAX_FRAME_BYTES) {
        sendError(null, { code: JSON_RPC_INVALID_REQUEST, message: 'acp_frame_too_large' });
        close();
        return;
      }
      const line = lineBuffer.toString('utf8').replace(/\r$/, '').trim();
      processLine(line);
    }
  }

  const onEnd = () => close();
  const onOutputError = () => close();
  const onAbort = () => close();

  input.on('data', onData);
  input.once('end', onEnd);
  input.once('close', onEnd);
  output.once('error', onOutputError);
  if (signal !== undefined) {
    if (signal.aborted) close();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    await done;
  } finally {
    close();
    await shutdown;
    input.off('data', onData);
    input.off('end', onEnd);
    input.off('close', onEnd);
    output.off('error', onOutputError);
    if (signal !== undefined) signal.removeEventListener('abort', onAbort);
    if (grantWatch !== undefined) clearTimeout(grantWatch);
  }
}
