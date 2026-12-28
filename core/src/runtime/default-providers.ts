/**
 * Default service providers wiring existing Ligule modules into `RuntimeContainer`.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import { access, realpath } from 'node:fs/promises';
import { KernelError } from '../kernel/error.js';
import { isRecord } from '../shared/guards.js';
import type { ConfigSnapshot } from '../kernel/config.js';
import { MODEL_SERVICE_APIS, modelSelection, resolveModel, resolveRoleSelection, type ModelRole } from '../kernel/model-services.js';
import { createPermissionContext } from '../kernel/permission.js';
import { runManagedExec } from '../capability/exec.js';
import { createFiniteCommandRegistry } from '../capability/finite-command.js';
import { createManagedProcessRegistry } from '../capability/managed-process.js';
import { isWithin, resolveWithin } from '../capability/paths.js';
import {
  createInteractivePermissionContext,
  detectPermissionCapabilities,
} from '../capability/permission-capabilities.js';
import { createChatCompletionsProvider } from '../model/chat-completions.js';
import { discoverModels } from '../model/discovery.js';
import { createGeminiProvider } from '../model/gemini.js';
import { DEFAULT_RETRY, type RetryPolicy } from '../model/http.js';
import { createMessagesProvider } from '../model/messages.js';
import { createResponsesProvider } from '../model/responses.js';
import { checkedThinkingEffort, thinkingCapabilityOf } from '../model/thinking.js';
import { createCompaction } from '../session/compaction.js';
import { runRegexSearchInWorker } from './regex-search-worker.js';
import { listSessions, listWorkspaceSessions, sessionDirectory } from '../session/list.js';
import { readSessionRecord } from '../session/record.js';
import { createSessionLog } from '../session/session.js';
import { createSqliteSessionBridge } from '../session/sqlite-bridge.js';
import { createMemoryService } from '../memory/service.js';
import { lspConfigOf } from '../lsp/config.js';
import type { LspConfig } from '../lsp/types.js';
import { createLspService } from '../lsp/manager.js';
import type { LspService } from '../lsp/types.js';
import { createWorktreeService, type WorktreeService } from '../worktree/manager.js';
import { createImService, type ImAllowlist, type ImService } from '../im/index.js';
import {
  createForgeService,
  createGitHubForgeProvider,
  createGitLabForgeProvider,
  type ForgeService,
} from '../forge/index.js';
import {
  asExecHostHandle,
  createContainerExecHost,
  createExecHostRegistry,
  createLocalExecHost,
  createSshExecHost,
  parseContainerExecHostConfigs,
  parseSshExecHostConfigs,
  type ExecHost,
} from '../exec-host/index.js';
import type { DurableEngine } from '../durable/engine.js';
import type { MemoryConfig } from '../memory/config.js';
import type { SqliteDatabase } from '../storage/sqlite.js';
import type { RuntimeContainer } from './container.js';
import {
  COMPACTION_SERVICE,
  EXEC_HOST_SERVICE,
  EXEC_SERVICE,
  FORGE_SERVICE,
  FS_SERVICE,
  IM_SERVICE,
  LSP_SERVICE,
  MEMORY_SERVICE,
  MODEL_SERVICE,
  SANDBOX_SERVICE,
  SESSION_STORE_SERVICE,
  WORKTREE_SERVICE,
  type CompactionService,
  type ExecHostService,
  type ExecService,
  type FsService,
  type MemoryService,
  type ModelService,
  type RuntimeGenerationOptions,
  type RuntimeModelProvider,
  type SandboxService,
  type SessionStoreService,
} from './seams.js';

function retryOf(model: Record<string, unknown>): RetryPolicy {
  if (model.retry !== undefined && !isRecord(model.retry)) {
    throw new KernelError('host_retry_invalid', { detail: 'retry must be an object' });
  }
  const retry = { ...DEFAULT_RETRY, ...(isRecord(model.retry) ? model.retry : {}) };
  const positiveInteger = (value: unknown, key: 'maxAttempts' | 'baseDelayMs'): number => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      throw new KernelError('host_retry_invalid', { detail: `${key} must be an integer of at least 1` });
    }
    return value;
  };
  const boolean = (value: unknown, key: 'retry429' | 'retry5xx' | 'retryTransport'): boolean => {
    if (typeof value !== 'boolean') throw new KernelError('host_retry_invalid', { detail: `${key} must be a boolean` });
    return value;
  };
  return Object.freeze({
    maxAttempts: positiveInteger(retry.maxAttempts, 'maxAttempts'),
    baseDelayMs: positiveInteger(retry.baseDelayMs, 'baseDelayMs'),
    retry429: boolean(retry.retry429, 'retry429'),
    retry5xx: boolean(retry.retry5xx, 'retry5xx'),
    retryTransport: boolean(retry.retryTransport, 'retryTransport'),
  });
}

function defaultResolveProvider(config: ConfigSnapshot, generation: RuntimeGenerationOptions = {}): RuntimeModelProvider {
  if (!isRecord(config.model)) {
    throw new KernelError('host_model_config_missing', { detail: 'config.model.baseURL and config.model.model' });
  }
  const configuredModel = config.model;
  const explicitSelection = configuredModel.selection === undefined ? undefined : modelSelection(configuredModel.selection);
  const model = resolveModel(configuredModel, explicitSelection);
  const api = model.api;
  if (typeof api !== 'string' || !(MODEL_SERVICE_APIS as readonly string[]).includes(api)) {
    throw new KernelError('provider_api_form_required', { detail: `model.api must be one of ${MODEL_SERVICE_APIS.join(', ')}` });
  }
  const apiKeyEnv = model.apiKeyEnv;
  if (apiKeyEnv !== undefined && typeof apiKeyEnv !== 'string') {
    throw new KernelError('provider_credential_missing', { detail: 'model.apiKeyEnv must be a string' });
  }
  const capabilities = model.capabilities;
  if (capabilities !== undefined && !isRecord(capabilities)) {
    throw new KernelError('provider_capability_invalid', { detail: 'model.capabilities must be a table' });
  }
  const ceiling = generation.outputTokensCeiling;
  const requestedOutput: unknown = generation.outputTokens ?? model.outputTokens;
  const outputTokens = ceiling === undefined
    ? requestedOutput
    : requestedOutput === undefined
      ? ceiling
      : typeof requestedOutput !== 'number' ? requestedOutput : Math.min(requestedOutput, ceiling);
  const options = {
    baseUrl: model.baseURL,
    model: model.model,
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
    ...(capabilities === undefined ? {} : { capabilities }),
    ...(typeof model.serviceImageInput === 'boolean' ? { imageInput: model.serviceImageInput } : {}),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(generation.thinkingEffort === undefined ? {} : { thinkingEffort: generation.thinkingEffort }),
    ...(model.serviceOutputLimit === true ? { declaredOutputLimit: model.outputTokens } : {}),
    ...(model.serviceContextTokens !== undefined
      ? { contextTokens: model.serviceContextTokens }
      : isRecord(config.limits) && config.limits.contextTokens !== undefined ? { contextTokens: config.limits.contextTokens } : {}),
    retry: retryOf(model),
  };
  const thinkingCapability = thinkingCapabilityOf(api, model.baseURL, model.model);
  if (generation.thinkingEffort !== undefined) checkedThinkingEffort(generation.thinkingEffort, thinkingCapability);
  const contextTokens = typeof model.serviceContextTokens === 'number'
    ? model.serviceContextTokens
    : isRecord(config.limits) && typeof config.limits.contextTokens === 'number' ? config.limits.contextTokens : undefined;
  const responsesWebSocket = api === 'responses' ? model.responsesWebSocket === true : false;
  if (model.responsesWebSocket !== undefined && typeof model.responsesWebSocket !== 'boolean') {
    throw new KernelError('model_service_invalid', { detail: 'responsesWebSocket must be a boolean' });
  }
  if (model.responsesWebSocket === true && api !== 'responses') {
    throw new KernelError('model_service_invalid', { detail: 'responsesWebSocket is only supported when api is responses' });
  }
  const responsesProvider = api === 'responses' ? createResponsesProvider({ ...options, responsesWebSocket }) : undefined;
  const provider = responsesProvider
    ?? (api === 'messages'
      ? createMessagesProvider(options)
      : api === 'chat-completions'
        ? createChatCompletionsProvider(options)
        : createGeminiProvider(options));
  const serviceId = model.serviceId === undefined || model.serviceId === 'legacy' ? 'legacy' : model.serviceId;
  const selectedConfig = {
    ...configuredModel,
    ...(serviceId === 'legacy' ? { model: model.model } : {}),
    selection: { provider: serviceId, model: model.model },
  };
  const runtimeProvider: RuntimeModelProvider = {
    ...provider,
    ...(contextTokens === undefined ? {} : { contextTokens }),
    ...(thinkingCapability === undefined ? {} : { thinkingCapability }),
    ...(generation.thinkingEffort === undefined ? {} : { thinkingEffort: generation.thinkingEffort }),
    ...(responsesProvider === undefined ? {} : {
      baseUrl: responsesProvider.baseUrl,
      responsesWebSocket,
      close() {
        responsesProvider.close();
      },
    }),
    withModel(next: string) {
      return defaultResolveProvider({ ...config, model: { ...selectedConfig, selection: { provider: serviceId, model: next } } }, generation);
    },
    withGeneration(next: RuntimeGenerationOptions) {
      const ceilings = [next.outputTokensCeiling, generation.outputTokensCeiling]
        .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
      const nextCeiling = ceilings.length === 0 ? undefined : Math.min(...ceilings);
      const unusable = next.outputTokensCeiling ?? generation.outputTokensCeiling;
      return defaultResolveProvider({ ...config, model: selectedConfig }, {
        ...generation,
        ...next,
        ...(nextCeiling !== undefined ? { outputTokensCeiling: nextCeiling } : unusable === undefined ? {} : { outputTokensCeiling: unusable }),
      });
    },
  };
  if (responsesProvider !== undefined) {
    Object.defineProperty(runtimeProvider, 'lastResponseId', {
      enumerable: true,
      get: () => responsesProvider.lastResponseId,
    });
  }
  return Object.freeze(runtimeProvider);
}

function defaultResolveRoleProvider(
  config: ConfigSnapshot,
  role: ModelRole,
  generation: RuntimeGenerationOptions = {},
): RuntimeModelProvider {
  if (!isRecord(config.model)) {
    throw new KernelError('host_model_config_missing', { detail: 'config.model.baseURL and config.model.model' });
  }
  const selection = resolveRoleSelection(config.model, role);
  if (selection === undefined) return defaultResolveProvider(config, generation);
  return defaultResolveProvider({ ...config, model: { ...config.model, selection } }, generation);
}

export function createDefaultModelService(): ModelService {
  return Object.freeze({
    resolveProvider: defaultResolveProvider,
    resolveRoleProvider: defaultResolveRoleProvider,
    discoverModels,
  });
}

export function createDefaultFsService(): FsService {
  return Object.freeze({
    resolveWithin,
    isWithin,
    access,
    realpath,
  });
}

export function createDefaultExecService(): ExecService {
  return Object.freeze({
    runManagedExec,
    createFiniteCommandRegistry,
    createManagedProcessRegistry,
  });
}

export function createDefaultExecHostService(
  defaultHost?: ExecHost,
  userConfigLayer?: Record<string, unknown>,
): ExecHostService {
  const defaultHandle = defaultHost?.info.handle ?? asExecHostHandle('local');
  const registry = createExecHostRegistry(defaultHost === undefined ? [] : [defaultHost]);
  for (const sshConfig of parseSshExecHostConfigs(userConfigLayer)) {
    registry.register(createSshExecHost(sshConfig));
  }
  for (const containerConfig of parseContainerExecHostConfigs(userConfigLayer)) {
    registry.register(createContainerExecHost(containerConfig));
  }
  let pending: Promise<ExecHost> | undefined;

  return Object.freeze({
    registry,
    defaultHandle,
    async getDefault(): Promise<ExecHost> {
      const existing = registry.list().find((info) => info.handle === defaultHandle);
      if (existing !== undefined) return registry.get(defaultHandle);
      pending ??= createLocalExecHost({ handle: defaultHandle }).then((host) => {
        registry.register(host);
        return host;
      });
      try {
        return await pending;
      } catch (error) {
        pending = undefined;
        throw error;
      }
    },
    async dispose(): Promise<void> {
      await registry.dispose();
    },
  });
}

export function createDefaultSandboxService(): SandboxService {
  return Object.freeze({
    detectCapabilities: detectPermissionCapabilities,
    createPermissionContext,
    createInteractivePermissionContext,
  });
}

export function createDefaultSessionStoreService(sqlite?: SqliteDatabase): SessionStoreService {
  if (sqlite !== undefined) {
    const bridge = createSqliteSessionBridge({ db: sqlite });
    return Object.freeze({
      sessionDirectory: bridge.sessionDirectory,
      openLog: bridge.openLog,
      readRecord: bridge.readRecord,
      listSessions: bridge.listSessions,
      listWorkspaceSessions: bridge.listWorkspaceSessions,
    });
  }
  return Object.freeze({
    sessionDirectory,
    openLog: createSessionLog,
    readRecord: readSessionRecord,
    listSessions,
    listWorkspaceSessions,
  });
}

export function createDefaultWorktreeService(sqlite?: SqliteDatabase, config?: ConfigSnapshot): WorktreeService {
  const worktreeCfg = config !== undefined && typeof config.worktree === 'object' && config.worktree !== null
    ? config.worktree as Record<string, unknown>
    : undefined;
  const rootDir = typeof worktreeCfg?.rootDir === 'string' && worktreeCfg.rootDir.trim() !== ''
    ? worktreeCfg.rootDir.trim()
    : undefined;
  return createWorktreeService({
    ...(sqlite === undefined ? {} : { sqlite }),
    ...(rootDir === undefined ? {} : { rootDir }),
  });
}

export function createDefaultForgeService(config?: ConfigSnapshot): ForgeService {
  const providers: ReturnType<typeof createGitHubForgeProvider>[] = [];
  const overriddenHosts = new Set<string>();
  const forgeCfg = config !== undefined && typeof config.forge === 'object' && config.forge !== null
    ? config.forge as Record<string, unknown>
    : undefined;
  const configured = Array.isArray(forgeCfg?.providers) ? forgeCfg.providers : [];
  for (const raw of configured) {
    if (typeof raw !== 'object' || raw === null) continue;
    const entry = raw as Record<string, unknown>;
    const forge = entry.forge;
    const host = typeof entry.host === 'string' ? entry.host.trim().toLowerCase() : '';
    const baseUrl = typeof entry.baseUrl === 'string' ? entry.baseUrl.trim() : '';
    const tokenEnv = typeof entry.tokenEnv === 'string' && entry.tokenEnv.trim() !== '' ? entry.tokenEnv.trim() : undefined;
    if ((forge !== 'github' && forge !== 'gitlab') || host === '' || baseUrl === '') continue;
    overriddenHosts.add(host);
    const options = { host, baseUrl, ...(tokenEnv === undefined ? {} : { tokenEnv }) };
    providers.push(forge === 'github' ? createGitHubForgeProvider(options) : createGitLabForgeProvider(options));
  }
  if (!overriddenHosts.has('github.com')) providers.push(createGitHubForgeProvider());
  if (!overriddenHosts.has('gitlab.com')) providers.push(createGitLabForgeProvider());
  return createForgeService(providers);
}

export function createDefaultCompactionService(): CompactionService {
  return Object.freeze({
    createCompaction: (options: Parameters<typeof createCompaction>[0]) => createCompaction({
      regexSearch: runRegexSearchInWorker,
      ...options,
    }),
  });
}

/**
 * Partial override map for default runtime services.
 *
 * @experimental
 */
export interface DefaultRuntimeServiceOverrides {
  readonly model?: ModelService;
  readonly fs?: FsService;
  readonly exec?: ExecService;
  readonly execHost?: ExecHostService;
  readonly sandbox?: SandboxService;
  readonly sessionStore?: SessionStoreService;
  readonly compaction?: CompactionService;
  readonly memory?: MemoryService;
  readonly lsp?: LspService;
  readonly worktree?: WorktreeService;
  readonly forge?: ForgeService;
  readonly im?: ImService;
  readonly imAllowlist?: ImAllowlist;
  /** Optional SQLite database enabling the default Session JSONL + SQLite index bridge. */
  readonly sqlite?: SqliteDatabase;
  readonly durable?: DurableEngine;
  readonly memoryConfig?: MemoryConfig;
  readonly lspConfig?: LspConfig;
  readonly config?: ConfigSnapshot;
  /** User-layer config table used to register SSH and container ExecHost providers. */
  readonly userConfigLayer?: Record<string, unknown>;
  /** Skip tokens already registered on the container or an ancestor scope. */
  readonly skipExisting?: boolean;
}

/**
 * Register all seven default capability services onto the given container.
 * Returns a disposer that unwinds only the services registered by this call.
 *
 * @experimental
 */
export function registerDefaultRuntimeServices(
  container: RuntimeContainer,
  overrides: DefaultRuntimeServiceOverrides = {},
): () => void {
  const disposers: (() => void)[] = [];
  const skipExisting = overrides.skipExisting === true;
  const register = <T>(token: { readonly id: string; readonly key: symbol }, value: T): void => {
    if (skipExisting && container.has(token)) return;
    disposers.push(container.register(token, value));
  };

  try {
    register(MODEL_SERVICE, overrides.model ?? createDefaultModelService());
    register(FS_SERVICE, overrides.fs ?? createDefaultFsService());
    register(EXEC_SERVICE, overrides.exec ?? createDefaultExecService());
    const resolvedExecHost = overrides.execHost ?? createDefaultExecHostService(undefined, overrides.userConfigLayer);
    register(EXEC_HOST_SERVICE, resolvedExecHost);
    register(SANDBOX_SERVICE, overrides.sandbox ?? createDefaultSandboxService());
    register(SESSION_STORE_SERVICE, overrides.sessionStore ?? createDefaultSessionStoreService(overrides.sqlite));
    register(COMPACTION_SERVICE, overrides.compaction ?? createDefaultCompactionService());
    const resolvedModelService = overrides.model ?? createDefaultModelService();
    register(
      MEMORY_SERVICE,
      overrides.memory ?? createMemoryService({
        ...(overrides.memoryConfig === undefined ? {} : { config: overrides.memoryConfig }),
        ...(overrides.sqlite === undefined ? {} : { sqlite: overrides.sqlite }),
        ...(overrides.durable === undefined ? {} : { durable: overrides.durable }),
        ...(overrides.config === undefined ? {} : {
          resolveProvider: () => resolvedModelService.resolveRoleProvider(overrides.config!, 'memory'),
        }),
      }),
    );
    const activeExecHost = container.has(EXEC_HOST_SERVICE) ? container.resolve(EXEC_HOST_SERVICE) : resolvedExecHost;
    const lspSpawnProcess = async (spec: { readonly command: string; readonly args: readonly string[]; readonly cwd: string; readonly env?: Readonly<Record<string, string>> }) => {
      const host = await activeExecHost.getDefault();
      // Keep the native stdio-client path for local hosts so Windows Job Objects
      // and POSIX process-group cleanup remain intact.
      if (host.info.kind === 'local') return undefined;
      if (!host.capabilities.capabilities.includes('lsp')) {
        throw new Error(`ExecHost "${host.info.handle}" does not advertise the "lsp" capability`);
      }
      return host.spawnLsp({
        command: spec.command,
        args: spec.args,
        cwd: spec.cwd,
        ...(spec.env === undefined ? {} : { env: spec.env }),
        policy: { mode: 'full-access', workspaceRoot: spec.cwd },
      });
    };
    const effectiveLspConfig = overrides.lspConfig ?? (overrides.config === undefined ? undefined : lspConfigOf(overrides.config));
    register(
      LSP_SERVICE,
      overrides.lsp ?? createLspService({
        ...(effectiveLspConfig === undefined ? {} : { config: effectiveLspConfig }),
        spawnProcess: lspSpawnProcess,
      }),
    );
    register(
      WORKTREE_SERVICE,
      overrides.worktree ?? createDefaultWorktreeService(overrides.sqlite, overrides.config),
    );
    register(
      FORGE_SERVICE,
      overrides.forge ?? createDefaultForgeService(overrides.config),
    );
    register(
      IM_SERVICE,
      overrides.im ?? createImService({
        ...(overrides.sqlite === undefined ? {} : { db: overrides.sqlite }),
        ...(overrides.imAllowlist === undefined ? {} : { allowlist: overrides.imAllowlist }),
      }),
    );
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    while (disposers.length > 0) {
      try { disposers.pop()!(); } catch (cleanupError) { cleanupErrors.push(cleanupError); }
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError([error, ...cleanupErrors], 'default runtime service registration failed');
    }
    throw error;
  }

  return () => {
    const errors: unknown[] = [];
    while (disposers.length > 0) {
      try { disposers.pop()!(); } catch (error) { errors.push(error); }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'default runtime service cleanup failed');
  };
}
