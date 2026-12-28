/**
 * Forge capability seam contracts for GitHub and GitLab change requests.
 * Merge operations are intentionally excluded so human approval remains mandatory.
 *
 * @experimental Introduced in v0.1.9; contract may evolve before v0.2.0.
 */
import { requestNetworkTarget, resolveTarget, type NetworkTarget } from '../capability/network.js';
import { resolveCredential } from '../kernel/credentials.js';
import { KernelError } from '../kernel/error.js';

export type ForgeKind = 'github' | 'gitlab';

export interface ForgeRepository {
  readonly forge: ForgeKind;
  readonly host: string;
  readonly owner: string;
  readonly name: string;
}

export interface ChangeRequestRef {
  readonly repository: ForgeRepository;
  readonly number: number;
}

export interface ChangeRequest {
  readonly ref: ChangeRequestRef;
  readonly title: string;
  readonly body: string;
  readonly state: 'open' | 'closed' | 'merged';
  readonly headRef: string;
  readonly baseRef: string;
  readonly headSha: string;
  readonly url: string;
}

export interface ReviewThreadComment {
  readonly id: string;
  readonly author: string;
  readonly body: string;
  readonly path?: string;
  readonly line?: number;
  readonly createdAt: string;
}

export interface ReviewThread {
  readonly id: string;
  readonly headSha: string;
  readonly resolved: boolean;
  readonly comments: readonly ReviewThreadComment[];
}

export interface CreateChangeRequestInput {
  readonly repository: ForgeRepository;
  readonly title: string;
  readonly body: string;
  readonly headRef: string;
  readonly baseRef: string;
}

export interface CommentOnChangeRequestInput {
  readonly ref: ChangeRequestRef;
  readonly body: string;
}

export interface ReplyToReviewThreadInput {
  readonly ref: ChangeRequestRef;
  readonly threadId: string;
  readonly expectedHeadSha: string;
  readonly body: string;
}

export interface ResolveReviewThreadInput {
  readonly ref: ChangeRequestRef;
  readonly threadId: string;
  readonly expectedHeadSha: string;
  readonly resolved: boolean;
}

export interface ForgeCallOptions {
  readonly signal?: AbortSignal;
  readonly target?: NetworkTarget;
}

export interface ForgeProvider {
  readonly forge: ForgeKind;
  readonly host: string;
  readonly apiBaseUrl: string;
  getChangeRequest(ref: ChangeRequestRef, options?: ForgeCallOptions): Promise<ChangeRequest>;
  getChangeRequestDiff(ref: ChangeRequestRef, options?: ForgeCallOptions): Promise<{ readonly headSha: string; readonly diff: string }>;
  listReviewThreads(ref: ChangeRequestRef, options?: ForgeCallOptions): Promise<readonly ReviewThread[]>;
  createChangeRequest(input: CreateChangeRequestInput, options?: ForgeCallOptions): Promise<ChangeRequest>;
  commentOnChangeRequest(input: CommentOnChangeRequestInput, options?: ForgeCallOptions): Promise<{ readonly id: string; readonly url?: string }>;
  replyToReviewThread(input: ReplyToReviewThreadInput, options?: ForgeCallOptions): Promise<{ readonly id: string; readonly headSha: string }>;
  resolveReviewThread(input: ResolveReviewThreadInput, options?: ForgeCallOptions): Promise<{ readonly id: string; readonly resolved: boolean; readonly headSha: string }>;
}

export interface ForgeService {
  registerProvider(provider: ForgeProvider): void;
  listProviders(): readonly { readonly forge: ForgeKind; readonly host: string }[];
  resolveProvider(host: string): ForgeProvider;
  getChangeRequest(ref: ChangeRequestRef, options?: ForgeCallOptions): Promise<ChangeRequest>;
  getChangeRequestDiff(ref: ChangeRequestRef, options?: ForgeCallOptions): Promise<{ readonly headSha: string; readonly diff: string }>;
  listReviewThreads(ref: ChangeRequestRef, options?: ForgeCallOptions): Promise<readonly ReviewThread[]>;
  createChangeRequest(input: CreateChangeRequestInput, options?: ForgeCallOptions): Promise<ChangeRequest>;
  commentOnChangeRequest(input: CommentOnChangeRequestInput, options?: ForgeCallOptions): Promise<{ readonly id: string; readonly url?: string }>;
  replyToReviewThread(input: ReplyToReviewThreadInput, options?: ForgeCallOptions): Promise<{ readonly id: string; readonly headSha: string }>;
  resolveReviewThread(input: ResolveReviewThreadInput, options?: ForgeCallOptions): Promise<{ readonly id: string; readonly resolved: boolean; readonly headSha: string }>;
}

export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export function assertExpectedHeadSha(actualHeadSha: string, expectedHeadSha: string): void {
  if (actualHeadSha !== expectedHeadSha) {
    throw new KernelError('forge_head_sha_stale', {
      detail: `expected headSha ${expectedHeadSha}, remote is ${actualHeadSha}`,
    });
  }
}

const FORBIDDEN_TOKEN_QUERY_KEYS = new Set([
  'access_token',
  'private_token',
  'token',
  'api_key',
  'apikey',
]);

export function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]' || lower === '::1';
}

export function assertSafeForgeUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (cause) {
    throw new KernelError('forge_url_invalid', { cause, detail: rawUrl });
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new KernelError('forge_url_userinfo_forbidden', {
      detail: 'Forge URLs must not contain embedded userinfo credentials',
    });
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
    throw new KernelError('forge_https_required', {
      detail: `remote Forge endpoints must use HTTPS (received ${parsed.protocol}//${parsed.hostname})`,
    });
  }
  for (const key of parsed.searchParams.keys()) {
    if (FORBIDDEN_TOKEN_QUERY_KEYS.has(key.toLowerCase())) {
      throw new KernelError('forge_token_in_url_forbidden', {
        detail: 'Forge authentication tokens must be sent in HTTP headers, never in URL query strings',
      });
    }
  }
  return parsed;
}

export async function resolveForgeToken(
  tokenEnv: string,
  customResolver?: () => string | undefined | Promise<string | undefined>,
  forgeLabel = 'Forge',
): Promise<string> {
  const resolved = customResolver !== undefined
    ? await customResolver()
    : await resolveCredential(tokenEnv);
  if (typeof resolved !== 'string' || resolved.trim() === '') {
    throw new KernelError('forge_credential_missing', {
      detail: `missing ${forgeLabel} Personal Access Token (reference: ${tokenEnv})`,
    });
  }
  return resolved.trim();
}

export interface ForgeHttpRequestOptions {
  readonly forgeLabel: string;
  readonly url: string;
  readonly method: 'GET' | 'POST' | 'PUT';
  readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly body?: unknown;
  readonly expectText?: boolean;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
  readonly target?: NetworkTarget;
  readonly redactSecrets?: readonly string[];
}

const DEFAULT_FORGE_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const PRE_SEND_ERROR_CODES = new Set([
  'network_target_invalid',
  'network_target_denied',
  'network_insecure_auth_denied',
  'network_limits_invalid',
  'network_body_invalid',
  'network_body_too_large',
  'network_redirect_denied',
  'forge_target_denied',
  'forge_url_invalid',
  'forge_https_required',
  'forge_token_in_url_forbidden',
  'forge_url_userinfo_forbidden',
  'forge_credential_missing',
]);

export async function forgeHttpRequest<T>(options: ForgeHttpRequestOptions): Promise<T> {
  const safeUrl = assertSafeForgeUrl(options.url);
  const isWrite = options.method !== 'GET';
  try {
    const resolvedTarget = await resolveTarget(safeUrl.href);
    if (options.target !== undefined) {
      if (options.target.failure !== undefined || options.target.host !== resolvedTarget.host) {
        throw new KernelError('forge_target_denied', {
          detail: `${options.forgeLabel} API host ${resolvedTarget.host} does not match approved target ${options.target.host}`,
        });
      }
      if (resolvedTarget.class !== options.target.class) {
        throw new KernelError('forge_target_denied', {
          detail: `${options.forgeLabel} API host ${resolvedTarget.host} resolved to ${resolvedTarget.class}, differing from approved ${options.target.class}`,
        });
      }
      const approvedAddresses = new Set(options.target.addresses);
      if (resolvedTarget.addresses.some((address) => !approvedAddresses.has(address))) {
        throw new KernelError('forge_target_denied', {
          detail: `${options.forgeLabel} API host ${resolvedTarget.host} resolved to addresses outside the approved target set`,
        });
      }
    }
    const answer = await requestNetworkTarget(resolvedTarget, {
      method: options.method,
      headers: options.headers,
      ...(options.body === undefined ? {} : { body: options.body }),
      maxBytes: options.maxBytes ?? DEFAULT_FORGE_MAX_RESPONSE_BYTES,
      timeoutMs: options.timeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      requireHttpsForRemote: true,
      ...(options.redactSecrets === undefined ? {} : { redactSecrets: options.redactSecrets }),
    });
    if (answer.status < 200 || answer.status >= 300) {
      if (isWrite && answer.status >= 500) {
        throw new KernelError('forge_write_uncertain', {
          detail: `${options.forgeLabel} write returned HTTP ${answer.status}; verify remote state before retrying`,
        });
      }
      throw new KernelError('forge_http_error', {
        detail: `${options.forgeLabel} ${options.method} failed with HTTP ${answer.status}`,
      });
    }
    if (options.expectText === true) {
      return answer.text as T;
    }
    return JSON.parse(answer.text) as T;
  } catch (cause) {
    if (cause instanceof KernelError) {
      if (cause.code === 'network_redirect_denied') {
        throw new KernelError('forge_redirect_blocked', {
          cause,
          detail: `${options.forgeLabel} ${options.method} refused HTTP redirect to protect credentials and write idempotency`,
        });
      }
      if (isWrite && !PRE_SEND_ERROR_CODES.has(cause.code) && cause.code !== 'forge_http_error' && cause.code !== 'forge_write_uncertain' && cause.code !== 'forge_redirect_blocked') {
        throw new KernelError('forge_write_uncertain', {
          cause,
          detail: `${options.forgeLabel} write failed after dispatch (${cause.code}); verify remote state before retrying`,
        });
      }
      throw cause;
    }
    if (isWrite) {
      throw new KernelError('forge_write_uncertain', {
        cause,
        detail: `${options.forgeLabel} write failed due to transport error or timeout; verify remote state before retrying`,
      });
    }
    throw new KernelError('forge_request_failed', {
      cause,
      detail: `${options.forgeLabel} read request failed`,
    });
  }
}

export function parseForgeUrl(
  rawUrl: string,
  hintForge?: ForgeKind,
): { readonly repository: ForgeRepository; readonly number?: number } {
  const trimmed = rawUrl.trim();
  // SSH remote form: git@host:owner/repo.git
  const sshMatch = /^(?:ssh:\/\/)?git@([^:/]+)[:/](.+?)(?:\.git)?$/u.exec(trimmed);
  if (sshMatch !== null) {
    const host = sshMatch[1]!.toLowerCase();
    const pathParts = sshMatch[2]!.split('/').filter(Boolean);
    if (pathParts.length < 2) {
      throw new KernelError('forge_url_invalid', { detail: `invalid repository path in ${trimmed}` });
    }
    const name = pathParts.at(-1)!;
    const owner = pathParts.slice(0, -1).join('/');
    const forge: ForgeKind = hintForge ?? (host.includes('gitlab') ? 'gitlab' : 'github');
    return { repository: Object.freeze({ forge, host, owner, name }) };
  }

  const parsed = assertSafeForgeUrl(trimmed);
  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length < 2) {
    throw new KernelError('forge_url_invalid', { detail: `invalid repository path in ${trimmed}` });
  }

  // GitHub PR URL: /owner/repo/pull/123
  const ghPrIndex = segments.indexOf('pull');
  if (ghPrIndex >= 2 && segments[ghPrIndex + 1] !== undefined && /^\d+$/u.test(segments[ghPrIndex + 1]!)) {
    const owner = segments.slice(0, ghPrIndex - 1).join('/');
    const name = segments[ghPrIndex - 1]!.replace(/\.git$/u, '');
    return {
      repository: Object.freeze({ forge: hintForge ?? 'github', host, owner, name }),
      number: Number(segments[ghPrIndex + 1]),
    };
  }

  // GitLab MR URL: /group/sub/repo/-/merge_requests/123
  const glDashIndex = segments.indexOf('-');
  if (glDashIndex >= 2 && segments[glDashIndex + 1] === 'merge_requests' && /^\d+$/u.test(segments[glDashIndex + 2] ?? '')) {
    const owner = segments.slice(0, glDashIndex - 1).join('/');
    const name = segments[glDashIndex - 1]!.replace(/\.git$/u, '');
    return {
      repository: Object.freeze({ forge: hintForge ?? 'gitlab', host, owner, name }),
      number: Number(segments[glDashIndex + 2]),
    };
  }

  const name = segments.at(-1)!.replace(/\.git$/u, '');
  const owner = segments.slice(0, -1).join('/');
  const forge: ForgeKind = hintForge ?? (host.includes('gitlab') ? 'gitlab' : 'github');
  return { repository: Object.freeze({ forge, host, owner, name }) };
}

export function createForgeService(initialProviders: readonly ForgeProvider[] = []): ForgeService {
  const providersByHost = new Map<string, ForgeProvider>();

  function registerProvider(provider: ForgeProvider): void {
    const normalizedHost = provider.host.trim().toLowerCase();
    if (normalizedHost === '') {
      throw new KernelError('forge_host_invalid', { detail: 'Forge provider host must be non-empty' });
    }
    if (providersByHost.has(normalizedHost)) {
      throw new KernelError('forge_duplicate_host', {
        detail: `Forge host "${normalizedHost}" is already registered`,
      });
    }
    providersByHost.set(normalizedHost, provider);
  }

  for (const provider of initialProviders) {
    registerProvider(provider);
  }

  function resolveProvider(host: string): ForgeProvider {
    const provider = providersByHost.get(host.trim().toLowerCase());
    if (provider === undefined) {
      throw new KernelError('forge_provider_not_found', { detail: `no Forge provider registered for host "${host}"` });
    }
    return provider;
  }

  return Object.freeze({
    registerProvider,
    listProviders() {
      return [...providersByHost.values()].map((item) => Object.freeze({ forge: item.forge, host: item.host }));
    },
    resolveProvider,
    getChangeRequest: (ref: ChangeRequestRef, options?: ForgeCallOptions) => resolveProvider(ref.repository.host).getChangeRequest(ref, options),
    getChangeRequestDiff: (ref: ChangeRequestRef, options?: ForgeCallOptions) => resolveProvider(ref.repository.host).getChangeRequestDiff(ref, options),
    listReviewThreads: (ref: ChangeRequestRef, options?: ForgeCallOptions) => resolveProvider(ref.repository.host).listReviewThreads(ref, options),
    createChangeRequest: (input: CreateChangeRequestInput, options?: ForgeCallOptions) => resolveProvider(input.repository.host).createChangeRequest(input, options),
    commentOnChangeRequest: (input: CommentOnChangeRequestInput, options?: ForgeCallOptions) => resolveProvider(input.ref.repository.host).commentOnChangeRequest(input, options),
    replyToReviewThread: (input: ReplyToReviewThreadInput, options?: ForgeCallOptions) => resolveProvider(input.ref.repository.host).replyToReviewThread(input, options),
    resolveReviewThread: (input: ResolveReviewThreadInput, options?: ForgeCallOptions) => resolveProvider(input.ref.repository.host).resolveReviewThread(input, options),
  });
}
