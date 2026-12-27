/**
 * Lazy-starting, boundary-enforced stdio LSP server manager.
 *
 * @experimental Introduced in v0.1.7; contract may evolve before v0.2.0.
 */
import { readFile, realpath } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isWithin, resolveWithin } from '../capability/paths.js';
import { KernelError } from '../errors.js';
import { isTrusted } from '../kernel/workspace-trust.js';
import { DEFAULT_LSP_CONFIG, matchLspServer } from './config.js';
import { createLspStdioClient, type LspStdioClient } from './stdio-client.js';
import type {
  LspConfig,
  LspDiagnostic,
  LspDiagnosticSeverity,
  LspDiagnosticsOptions,
  LspDiagnosticsResult,
  LspLocation,
  LspPosition,
  LspQueryInput,
  LspQueryResult,
  LspRange,
  LspServerConfig,
  LspService,
  LspSyncFileInput,
} from './types.js';

export interface LspServiceOptions {
  readonly config?: LspConfig;
  readonly isTrusted?: (workspaceRoot: string) => Promise<boolean>;
}

interface DiagnosticsWaiter {
  readonly targetVersion: number;
  readonly resolve: () => void;
}

interface ManagedServer {
  readonly key: string;
  readonly workspaceRoot: string;
  readonly realWorkspaceRoot: string;
  readonly languageId: string;
  readonly config: LspServerConfig;
  readonly client: LspStdioClient;
  readonly docVersions: Map<string, number>;
  readonly diagnostics: Map<string, { readonly diagnostics: LspDiagnostic[]; readonly version: number }>;
  readonly waiters: Map<string, DiagnosticsWaiter[]>;
  lastUsedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizePos(raw: unknown): LspPosition {
  if (!isObjectRecord(raw)) return { line: 0, character: 0 };
  const line = typeof raw.line === 'number' && Number.isSafeInteger(raw.line) && raw.line >= 0 ? raw.line : 0;
  const character = typeof raw.character === 'number' && Number.isSafeInteger(raw.character) && raw.character >= 0
    ? raw.character
    : 0;
  return { line, character };
}

function normalizeRange(raw: unknown): LspRange {
  if (!isObjectRecord(raw)) return { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
  return {
    start: normalizePos(raw.start),
    end: normalizePos(raw.end),
  };
}

function normalizeSeverity(raw: unknown): LspDiagnosticSeverity {
  if (raw === 1) return 'error';
  if (raw === 2) return 'warning';
  if (raw === 3) return 'information';
  return 'hint';
}

function normalizeDiagnostic(raw: unknown): LspDiagnostic | null {
  if (!isObjectRecord(raw) || typeof raw.message !== 'string') return null;
  const diag: {
    severity: LspDiagnosticSeverity;
    message: string;
    range: LspRange;
    source?: string;
    code?: string | number;
  } = {
    severity: normalizeSeverity(raw.severity),
    message: raw.message,
    range: normalizeRange(raw.range),
  };
  if (typeof raw.source === 'string' && raw.source !== '') diag.source = raw.source;
  if (typeof raw.code === 'string' || typeof raw.code === 'number') diag.code = raw.code;
  return diag;
}

function normalizeHoverContents(contents: unknown): string | null {
  if (contents === null || contents === undefined) return null;
  if (typeof contents === 'string') return contents;
  if (Array.isArray(contents)) {
    const parts = contents
      .map((item) => normalizeHoverContents(item))
      .filter((part): part is string => part !== null && part.trim() !== '');
    return parts.length === 0 ? null : parts.join('\n\n');
  }
  if (isObjectRecord(contents) && typeof contents.value === 'string') {
    if (typeof contents.language === 'string' && contents.language !== '') {
      return `\`\`\`${contents.language}\n${contents.value}\n\`\`\``;
    }
    return contents.value;
  }
  return null;
}

function normalizeRelativePath(baseDir: string, absolutePath: string): string {
  const rel = relative(baseDir, absolutePath);
  return rel.split(sep).join('/');
}

async function normalizeLocationList(
  raw: unknown,
  realWorkspaceRoot: string,
  realBoundary: string,
): Promise<LspLocation[]> {
  if (raw === null || raw === undefined) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const locations: LspLocation[] = [];

  for (const item of items) {
    if (!isObjectRecord(item)) continue;
    const uri = typeof item.uri === 'string'
      ? item.uri
      : typeof item.targetUri === 'string'
        ? item.targetUri
        : undefined;
    const rangeRaw = item.range ?? item.targetSelectionRange ?? item.targetRange;
    if (uri === undefined || !uri.startsWith('file://')) continue;
    let targetPath: string;
    try {
      targetPath = await realpath(fileURLToPath(uri));
    } catch {
      continue;
    }
    // Drop locations outside boundary/workspaceRoot to prevent symlink escape.
    if (!isWithin(realBoundary, targetPath) && !isWithin(realWorkspaceRoot, targetPath)) {
      continue;
    }
    locations.push({
      path: normalizeRelativePath(realWorkspaceRoot, targetPath),
      range: normalizeRange(rangeRaw),
    });
  }
  return locations;
}

/**
 * Create the runtime `LspService` managing stdio language servers by `(workspaceRoot, languageId)`.
 *
 * @experimental
 */
export function createLspService(options: LspServiceOptions = {}): LspService {
  const config = options.config ?? DEFAULT_LSP_CONFIG;
  const checkTrust = options.isTrusted ?? isTrusted;
  const servers = new Map<string, ManagedServer>();
  const starting = new Map<string, Promise<ManagedServer>>();
  let closed = false;

  const serverKey = (realWorkspaceRoot: string, languageId: string): string => {
    const normalized = process.platform === 'win32' ? realWorkspaceRoot.toLowerCase() : realWorkspaceRoot;
    return `${normalized}\0${languageId}`;
  };

  const resetIdleTimer = (entry: ManagedServer): void => {
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
    }
    entry.lastUsedAt = Date.now();
    entry.idleTimer = setTimeout(() => {
      if (servers.get(entry.key) === entry) {
        servers.delete(entry.key);
        void entry.client.close();
      }
    }, config.idleTimeoutMs);
    entry.idleTimer.unref?.();
  };

  const resolveUri = (realPath: string): string => pathToFileURL(realPath).toString();

  const validatePaths = async (workspaceRoot: string, boundary: string, filePath: string) => {
    const realWorkspaceRoot = await realpath(resolve(workspaceRoot));
    const realBoundary = await realpath(resolve(boundary));
    const resolvedFile = await resolveWithin(realBoundary, filePath, { cwd: realWorkspaceRoot });
    const realFile = await realpath(resolvedFile);
    if (!isWithin(realBoundary, realFile)) {
      throw new KernelError('path_outside_boundary', { detail: filePath });
    }
    return { realWorkspaceRoot, realBoundary, realFile, uri: resolveUri(realFile) };
  };

  const getOrStartServer = async (
    workspaceRoot: string,
    realWorkspaceRoot: string,
    serverConfig: LspServerConfig,
    signal?: AbortSignal,
  ): Promise<{ readonly server: ManagedServer; readonly started: boolean }> => {
    if (closed) {
      throw new KernelError('lsp_service_closed', { detail: 'LSP service has been closed' });
    }
    const key = serverKey(realWorkspaceRoot, serverConfig.languageId);
    const existing = servers.get(key);
    if (existing !== undefined && existing.client.alive) {
      resetIdleTimer(existing);
      return { server: existing, started: false };
    }
    if (existing !== undefined) {
      servers.delete(key);
      if (existing.idleTimer !== undefined) clearTimeout(existing.idleTimer);
    }

    const inFlight = starting.get(key);
    if (inFlight !== undefined) {
      return { server: await inFlight, started: false };
    }

    const trusted = await checkTrust(workspaceRoot);
    if (!trusted) {
      throw new KernelError('lsp_workspace_untrusted', {
        detail: `workspace "${workspaceRoot}" must be trusted before starting LSP server "${serverConfig.languageId}"`,
      });
    }

    const launchPromise = (async () => {
      const diagnostics = new Map<string, { readonly diagnostics: LspDiagnostic[]; readonly version: number }>();
      const waiters = new Map<string, DiagnosticsWaiter[]>();
      const docVersions = new Map<string, number>();

      const client = await createLspStdioClient({
        command: serverConfig.command,
        args: serverConfig.args,
        cwd: realWorkspaceRoot,
        ...(serverConfig.env === undefined ? {} : { env: serverConfig.env }),
        requestTimeoutMs: config.requestTimeoutMs,
        onNotification(method, params) {
          if (method !== 'textDocument/publishDiagnostics' || !isObjectRecord(params)) return;
          if (typeof params.uri !== 'string') return;
          const items = Array.isArray(params.diagnostics)
            ? params.diagnostics.map(normalizeDiagnostic).filter((d): d is LspDiagnostic => d !== null)
            : [];
          const docVer = typeof params.version === 'number' && Number.isSafeInteger(params.version)
            ? params.version
            : (docVersions.get(params.uri) ?? 0);
          diagnostics.set(params.uri, { diagnostics: items, version: docVer });
          const pendingWaiters = waiters.get(params.uri);
          if (pendingWaiters !== undefined) {
            const remaining: DiagnosticsWaiter[] = [];
            for (const waiter of pendingWaiters) {
              if (docVer >= waiter.targetVersion) waiter.resolve();
              else remaining.push(waiter);
            }
            if (remaining.length === 0) waiters.delete(params.uri);
            else waiters.set(params.uri, remaining);
          }
        },
        onFatalError() {
          const current = servers.get(key);
          if (current?.client === client) {
            if (current.idleTimer !== undefined) clearTimeout(current.idleTimer);
            servers.delete(key);
          }
        },
      });

      const entry: ManagedServer = {
        key,
        workspaceRoot,
        realWorkspaceRoot,
        languageId: serverConfig.languageId,
        config: serverConfig,
        client,
        docVersions,
        diagnostics,
        waiters,
        lastUsedAt: Date.now(),
        idleTimer: undefined,
      };

      try {
        await client.request(
          'initialize',
          {
            processId: process.pid,
            rootUri: resolveUri(realWorkspaceRoot),
            rootPath: realWorkspaceRoot,
            capabilities: {
              textDocument: {
                synchronization: { didSave: true },
                definition: { linkSupport: true },
                references: {},
                implementation: { linkSupport: true },
                hover: { contentFormat: ['markdown', 'plaintext'] },
                publishDiagnostics: { relatedInformation: false },
              },
            },
          },
          { timeoutMs: config.initTimeoutMs, signal },
        );
        client.notify('initialized', {});
      } catch (error) {
        await client.close();
        throw error;
      }

      if (closed) {
        await client.close();
        throw new KernelError('lsp_service_closed', { detail: 'LSP service closed during initialization' });
      }
      servers.set(key, entry);
      resetIdleTimer(entry);
      return entry;
    })();

    starting.set(key, launchPromise);
    try {
      return { server: await launchPromise, started: true };
    } finally {
      starting.delete(key);
    }
  };

  const syncDocumentOnServer = async (
    server: ManagedServer,
    uri: string,
    realFile: string,
    explicitText?: string,
  ): Promise<number> => {
    const text = explicitText ?? (await readFile(realFile, 'utf8'));
    const prevVersion = server.docVersions.get(uri);
    if (prevVersion === undefined) {
      server.docVersions.set(uri, 1);
      server.client.notify('textDocument/didOpen', {
        textDocument: {
          uri,
          languageId: server.languageId,
          version: 1,
          text,
        },
      });
      return 1;
    }
    const nextVersion = prevVersion + 1;
    server.docVersions.set(uri, nextVersion);
    server.client.notify('textDocument/didChange', {
      textDocument: { uri, version: nextVersion },
      contentChanges: [{ text }],
    });
    return nextVersion;
  };

  const findActiveServerForFile = (realWorkspaceRoot: string, filePath: string): ManagedServer | undefined => {
    const matched = matchLspServer(filePath, config.servers);
    if (matched === undefined) return undefined;
    const key = serverKey(realWorkspaceRoot, matched.languageId);
    const entry = servers.get(key);
    return entry !== undefined && entry.client.alive ? entry : undefined;
  };

  return {
    get enabled() {
      return config.enabled;
    },

    async syncFile(input: LspSyncFileInput) {
      if (!config.enabled) {
        throw new KernelError('lsp_disabled', { detail: 'LSP service is disabled by configuration' });
      }
      const serverConfig = matchLspServer(input.filePath, config.servers);
      if (serverConfig === undefined) {
        throw new KernelError('lsp_server_unavailable', { detail: `no LSP server configured for "${input.filePath}"` });
      }
      const { realWorkspaceRoot, realFile, uri } = await validatePaths(input.workspaceRoot, input.boundary, input.filePath);
      const { server, started } = await getOrStartServer(input.workspaceRoot, realWorkspaceRoot, serverConfig, input.signal);
      const version = await syncDocumentOnServer(server, uri, realFile, input.text);
      resetIdleTimer(server);
      return { languageId: server.languageId, version, started };
    },

    async query(input: LspQueryInput): Promise<LspQueryResult> {
      if (!config.enabled) {
        throw new KernelError('lsp_disabled', { detail: 'LSP service is disabled by configuration' });
      }
      const serverConfig = matchLspServer(input.filePath, config.servers);
      if (serverConfig === undefined) {
        throw new KernelError('lsp_server_unavailable', { detail: `no LSP server configured for "${input.filePath}"` });
      }
      const { realWorkspaceRoot, realBoundary, realFile, uri } = await validatePaths(
        input.workspaceRoot,
        input.boundary,
        input.filePath,
      );
      const { server } = await getOrStartServer(input.workspaceRoot, realWorkspaceRoot, serverConfig, input.signal);
      await syncDocumentOnServer(server, uri, realFile);
      resetIdleTimer(server);

      const textDocument = { uri };
      const position = { line: input.position.line, character: input.position.character };

      if (input.operation === 'goToDefinition') {
        const raw = await server.client.request('textDocument/definition', { textDocument, position }, {
          timeoutMs: config.requestTimeoutMs,
          signal: input.signal,
        });
        return {
          operation: 'goToDefinition',
          languageId: server.languageId,
          locations: await normalizeLocationList(raw, realWorkspaceRoot, realBoundary),
        };
      }

      if (input.operation === 'findReferences') {
        const raw = await server.client.request(
          'textDocument/references',
          {
            textDocument,
            position,
            context: { includeDeclaration: true },
          },
          {
            timeoutMs: config.requestTimeoutMs,
            signal: input.signal,
          },
        );
        return {
          operation: 'findReferences',
          languageId: server.languageId,
          locations: await normalizeLocationList(raw, realWorkspaceRoot, realBoundary),
        };
      }

      if (input.operation === 'goToImplementation') {
        const raw = await server.client.request('textDocument/implementation', { textDocument, position }, {
          timeoutMs: config.requestTimeoutMs,
          signal: input.signal,
        });
        return {
          operation: 'goToImplementation',
          languageId: server.languageId,
          locations: await normalizeLocationList(raw, realWorkspaceRoot, realBoundary),
        };
      }

      const raw = await server.client.request('textDocument/hover', { textDocument, position }, {
        timeoutMs: config.requestTimeoutMs,
        signal: input.signal,
      });
      if (!isObjectRecord(raw)) {
        return { operation: 'hover', languageId: server.languageId, contents: null };
      }
      const range = raw.range === undefined ? undefined : normalizeRange(raw.range);
      return {
        operation: 'hover',
        languageId: server.languageId,
        contents: normalizeHoverContents(raw.contents),
        ...(range === undefined ? {} : { range }),
      };
    },

    hasActiveSession(workspaceRoot: string, filePath: string): boolean {
      const matched = matchLspServer(filePath, config.servers);
      if (matched === undefined) return false;
      const normalized = process.platform === 'win32' ? resolve(workspaceRoot).toLowerCase() : resolve(workspaceRoot);
      const entry = servers.get(`${normalized}\0${matched.languageId}`);
      if (entry !== undefined && entry.client.alive) return true;
      for (const candidate of servers.values()) {
        const candidateRoot = process.platform === 'win32' ? candidate.realWorkspaceRoot.toLowerCase() : candidate.realWorkspaceRoot;
        if (candidate.languageId === matched.languageId && candidate.client.alive && candidateRoot === normalized) {
          return true;
        }
      }
      return false;
    },

    async getDiagnostics(filePath: string, diagOptions: LspDiagnosticsOptions = {}): Promise<LspDiagnosticsResult> {
      const workspaceRoot = diagOptions.workspaceRoot ?? process.cwd();
      const boundary = diagOptions.boundary ?? workspaceRoot;
      const maxItems = diagOptions.maxItems ?? config.maxDiagnosticsPerFile;

      let realWorkspaceRoot: string;
      let realFile: string;
      let uri: string;
      try {
        const resolved = await validatePaths(workspaceRoot, boundary, filePath);
        realWorkspaceRoot = resolved.realWorkspaceRoot;
        realFile = resolved.realFile;
        uri = resolved.uri;
      } catch (error) {
        return {
          available: false,
          path: filePath,
          diagnostics: [],
          truncated: false,
          unavailableReason: error instanceof KernelError ? error.code : String(error),
        };
      }

      const relPath = normalizeRelativePath(realWorkspaceRoot, realFile);
      const server = findActiveServerForFile(realWorkspaceRoot, realFile);
      if (server === undefined) {
        return {
          available: false,
          path: relPath,
          diagnostics: [],
          truncated: false,
          unavailableReason: 'lsp_session_not_running',
        };
      }

      const targetVersion = diagOptions.waitForUpdateAfterVersion;
      if (targetVersion !== undefined) {
        const existing = server.diagnostics.get(uri);
        if (existing === undefined || existing.version < targetVersion) {
          const timeoutMs = diagOptions.timeoutMs ?? config.postEditDiagnosticsTimeoutMs;
          const gotUpdate = await new Promise<boolean>((resolveWait) => {
            let settled = false;
            const waiter: DiagnosticsWaiter = {
              targetVersion,
              resolve: () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                diagOptions.signal?.removeEventListener('abort', onAbort);
                resolveWait(true);
              },
            };
            const timer = setTimeout(() => {
              if (settled) return;
              settled = true;
              diagOptions.signal?.removeEventListener('abort', onAbort);
              const list = server.waiters.get(uri);
              if (list !== undefined) {
                const next = list.filter((w) => w !== waiter);
                if (next.length === 0) server.waiters.delete(uri);
                else server.waiters.set(uri, next);
              }
              resolveWait(false);
            }, timeoutMs);
            timer.unref?.();
            const onAbort = (): void => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              const list = server.waiters.get(uri);
              if (list !== undefined) {
                const next = list.filter((w) => w !== waiter);
                if (next.length === 0) server.waiters.delete(uri);
                else server.waiters.set(uri, next);
              }
              resolveWait(false);
            };
            diagOptions.signal?.addEventListener('abort', onAbort, { once: true });
            const list = server.waiters.get(uri) ?? [];
            list.push(waiter);
            server.waiters.set(uri, list);
          });

          if (!gotUpdate) {
            return {
              available: false,
              path: relPath,
              languageId: server.languageId,
              diagnostics: [],
              truncated: false,
              unavailableReason: 'diagnostics_timeout',
            };
          }
        }
      }

      const cached = server.diagnostics.get(uri);
      if (cached === undefined) {
        return {
          available: true,
          path: relPath,
          languageId: server.languageId,
          diagnostics: [],
          truncated: false,
        };
      }
      const truncated = cached.diagnostics.length > maxItems;
      return {
        available: true,
        path: relPath,
        languageId: server.languageId,
        version: cached.version,
        diagnostics: truncated ? cached.diagnostics.slice(0, maxItems) : [...cached.diagnostics],
        truncated,
      };
    },

    async closeWorkspace(workspaceRoot: string): Promise<void> {
      let realRoot: string;
      try {
        realRoot = await realpath(resolve(workspaceRoot));
      } catch {
        realRoot = resolve(workspaceRoot);
      }
      const target = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
      const toClose: ManagedServer[] = [];
      for (const [key, entry] of servers.entries()) {
        const entryRoot = process.platform === 'win32' ? entry.realWorkspaceRoot.toLowerCase() : entry.realWorkspaceRoot;
        if (entryRoot === target) {
          if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer);
          servers.delete(key);
          toClose.push(entry);
        }
      }
      await Promise.all(toClose.map((entry) => entry.client.close()));
    },

    async close(): Promise<void> {
      closed = true;
      const toClose = [...servers.values()];
      servers.clear();
      for (const entry of toClose) {
        if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer);
      }
      await Promise.all(toClose.map((entry) => entry.client.close()));
    },
  };
}
