/**
 * Core runtime capability seam contracts and typed service tokens.
 *
 * @experimental Introduced in v0.1.5; contract may evolve before v0.2.0.
 */
import { access, realpath } from 'node:fs/promises';
import type { ConfigSnapshot } from '../kernel/config.js';
import type { ModelRole } from '../kernel/model-services.js';
import type { ModelProvider } from '../kernel/loop.js';
import type { PermissionContext, PermissionProfile, PermissionNetwork, PermissionCapabilities, PermissionContextOptions } from '../kernel/permission.js';
import type { createFiniteCommandRegistry } from '../capability/finite-command.js';
import type { createManagedProcessRegistry } from '../capability/managed-process.js';
import type { runManagedExec } from '../capability/exec.js';
import type { isWithin, resolveWithin } from '../capability/paths.js';
import type {
  createInteractivePermissionContext,
  detectPermissionCapabilities,
} from '../capability/permission-capabilities.js';
import type { discoverModels } from '../model/discovery.js';
import type { ProviderCapabilities } from '../model/http.js';
import type { DeepSeekThinkingEffort, ThinkingCapability } from '../model/thinking.js';
import type { createCompaction } from '../session/compaction.js';
import type { listSessions, listWorkspaceSessions, sessionDirectory } from '../session/list.js';
import type { readSessionRecord } from '../session/record.js';
import type { createSessionLog } from '../session/session.js';
import { createServiceToken, type ServiceToken } from './container.js';

/**
 * Per-request generation tuning passed to `ModelService`.
 *
 * @experimental
 */
export interface RuntimeGenerationOptions {
  readonly outputTokens?: number;
  readonly outputTokensCeiling?: number;
  readonly thinkingEffort?: DeepSeekThinkingEffort;
}

/**
 * Provider contract returned by `ModelService.resolveProvider`.
 * Compatible with `HostProvider` without importing `core/src/host/`.
 *
 * @experimental
 */
export interface RuntimeModelProvider extends ModelProvider {
  readonly name: string;
  readonly model: string | null;
  readonly pending?: true;
  readonly capabilities?: ProviderCapabilities;
  readonly outputTokens?: number;
  readonly contextTokens?: number;
  readonly thinkingCapability?: ThinkingCapability;
  readonly thinkingEffort?: DeepSeekThinkingEffort;
  readonly responsesWebSocket?: boolean;
  readonly lastResponseId?: string;
  close?(): void;
  withModel(model: string): RuntimeModelProvider;
  withGeneration(options: RuntimeGenerationOptions): RuntimeModelProvider;
}

/**
 * 1. Model resolution and discovery seam.
 *
 * @experimental
 */
export interface ModelService {
  resolveProvider(config: ConfigSnapshot, generation?: RuntimeGenerationOptions): RuntimeModelProvider;
  resolveRoleProvider(config: ConfigSnapshot, role: ModelRole, generation?: RuntimeGenerationOptions): RuntimeModelProvider;
  discoverModels: typeof discoverModels;
}

/**
 * 2. Boundary-checked filesystem path resolution seam.
 *
 * @experimental
 */
export interface FsService {
  resolveWithin: typeof resolveWithin;
  isWithin: typeof isWithin;
  access: typeof access;
  realpath: typeof realpath;
}

/**
 * 3. Managed command execution and process registry seam.
 *
 * @experimental
 */
export interface ExecService {
  runManagedExec: typeof runManagedExec;
  createFiniteCommandRegistry: typeof createFiniteCommandRegistry;
  createManagedProcessRegistry: typeof createManagedProcessRegistry;
}

/**
 * 4. Platform isolation probing and permission context construction seam.
 *
 * @experimental
 */
export interface SandboxService {
  detectCapabilities: typeof detectPermissionCapabilities;
  createPermissionContext(
    profile?: PermissionProfile,
    network?: PermissionNetwork,
    capabilities?: PermissionCapabilities,
    options?: PermissionContextOptions,
  ): PermissionContext;
  createInteractivePermissionContext: typeof createInteractivePermissionContext;
}

/**
 * 5. Session storage, listing, and read-only record access seam.
 *
 * @experimental
 */
export interface SessionStoreService {
  sessionDirectory: typeof sessionDirectory;
  openLog: typeof createSessionLog;
  readRecord: typeof readSessionRecord;
  listSessions: typeof listSessions;
  listWorkspaceSessions: typeof listWorkspaceSessions;
}

/**
 * 6. Context compaction construction seam.
 *
 * @experimental
 */
export interface CompactionService {
  createCompaction: typeof createCompaction;
}

import type { MemoryConfig } from '../memory/config.js';
import type { LspService } from '../lsp/types.js';
import type { WorktreeService } from '../worktree/manager.js';
import type { ForgeService } from '../forge/types.js';
import type { ImService } from '../im/types.js';
import type { ExecHost, ExecHostHandle, ExecHostRegistry } from '../exec-host/types.js';
import type { MemoryExtractionRecord } from '../memory/extract.js';
import type { DurableTaskRecord } from '../durable/types.js';
import type { SessionEvent } from '../session/event-types.js';
import type { usageEvent } from '../session/usage.js';

/**
 * Record shape for cross-session long-term memory.
 *
 * @experimental
 */
export interface MemoryEntry {
  readonly key: string;
  readonly value: string;
  readonly scope: string;
  readonly updatedAt: string;
}

/**
 * 7. Cross-session long-term memory seam. Disabled by default (`[memory].enabled = false`).
 *
 * @experimental
 */
export interface MemoryService {
  readonly enabled: boolean;
  readonly config?: MemoryConfig;
  read(scope: string, query?: string): Promise<readonly MemoryEntry[]>;
  write(entry: MemoryEntry): Promise<void>;
  remove(scope: string, key: string): Promise<void>;
  readonly scheduleExtraction?: (input: {
    readonly sessionId: string;
    readonly workspaceIdentity: string;
    readonly events: readonly SessionEvent[];
    readonly ephemeral?: boolean;
    readonly isOperationSession?: boolean;
    readonly isSubagent?: boolean;
    readonly memoryConfig?: MemoryConfig;
  }) => DurableTaskRecord | null;
  readonly runDueExtractions?: (input: {
    readonly readEvents: (sessionId: string) => Promise<readonly SessionEvent[]>;
    readonly isSessionActive: (sessionId: string) => boolean;
    readonly skipResume?: boolean;
    readonly workspaceIdentity?: string;
    readonly memoryConfig?: MemoryConfig;
    readonly resolveProvider?: () => ModelProvider;
    readonly onUsage?: (sessionId: string, event: NonNullable<ReturnType<typeof usageEvent>>) => void | Promise<void>;
    readonly onUsageError?: (sessionId: string, error: unknown) => void;
    readonly signal?: AbortSignal;
    readonly onMorePending?: () => void;
  }) => Promise<number>;
  queryExtractions?(options?: { readonly workspaceIdentity?: string; readonly limit?: number }): MemoryExtractionRecord[];
}

export interface ExecHostService {
  readonly registry: ExecHostRegistry;
  readonly defaultHandle: ExecHostHandle;
  getDefault(): Promise<ExecHost>;
  dispose(): Promise<void>;
}

export const MODEL_SERVICE: ServiceToken<ModelService> = createServiceToken<ModelService>('runtime.model');
export const FS_SERVICE: ServiceToken<FsService> = createServiceToken<FsService>('runtime.fs');
export const EXEC_SERVICE: ServiceToken<ExecService> = createServiceToken<ExecService>('runtime.exec');
export const EXEC_HOST_SERVICE: ServiceToken<ExecHostService> = createServiceToken<ExecHostService>('runtime.execHost');
export const SANDBOX_SERVICE: ServiceToken<SandboxService> = createServiceToken<SandboxService>('runtime.sandbox');
export const SESSION_STORE_SERVICE: ServiceToken<SessionStoreService> = createServiceToken<SessionStoreService>('runtime.sessionStore');
export const COMPACTION_SERVICE: ServiceToken<CompactionService> = createServiceToken<CompactionService>('runtime.compaction');
export const MEMORY_SERVICE: ServiceToken<MemoryService> = createServiceToken<MemoryService>('runtime.memory');
export const LSP_SERVICE: ServiceToken<LspService> = createServiceToken<LspService>('runtime.lsp');
export const WORKTREE_SERVICE: ServiceToken<WorktreeService> = createServiceToken<WorktreeService>('runtime.worktree');
export const FORGE_SERVICE: ServiceToken<ForgeService> = createServiceToken<ForgeService>('runtime.forge');
export const IM_SERVICE: ServiceToken<ImService> = createServiceToken<ImService>('runtime.im');
export type { LspService } from '../lsp/types.js';
export type { WorktreeService } from '../worktree/manager.js';
export type { ForgeService } from '../forge/types.js';
export type { ImService } from '../im/types.js';
