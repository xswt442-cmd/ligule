/**
 * Forge capability seam contracts for GitHub and GitLab change requests.
 * Merge operations are intentionally excluded so human approval remains mandatory.
 *
 * @experimental Introduced in v0.1.9; contract may evolve before v0.2.0.
 */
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

export interface ForgeProvider {
  readonly forge: ForgeKind;
  readonly host: string;
  getChangeRequest(ref: ChangeRequestRef): Promise<ChangeRequest>;
  listReviewThreads(ref: ChangeRequestRef): Promise<readonly ReviewThread[]>;
  createChangeRequest(input: CreateChangeRequestInput): Promise<ChangeRequest>;
  commentOnChangeRequest(input: CommentOnChangeRequestInput): Promise<{ readonly id: string; readonly url?: string }>;
  replyToReviewThread(input: ReplyToReviewThreadInput): Promise<{ readonly id: string; readonly headSha: string }>;
}

export interface ForgeService {
  registerProvider(provider: ForgeProvider): void;
  listProviders(): readonly { readonly forge: ForgeKind; readonly host: string }[];
  resolveProvider(host: string): ForgeProvider;
  getChangeRequest(ref: ChangeRequestRef): Promise<ChangeRequest>;
  listReviewThreads(ref: ChangeRequestRef): Promise<readonly ReviewThread[]>;
  createChangeRequest(input: CreateChangeRequestInput): Promise<ChangeRequest>;
  commentOnChangeRequest(input: CommentOnChangeRequestInput): Promise<{ readonly id: string; readonly url?: string }>;
  replyToReviewThread(input: ReplyToReviewThreadInput): Promise<{ readonly id: string; readonly headSha: string }>;
}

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
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
    throw new KernelError('forge_https_required', {
      detail: `remote Forge endpoints must use HTTPS (received ${parsed.protocol}//${parsed.hostname})`,
    });
  }
  if (parsed.searchParams.has('access_token') || parsed.searchParams.has('private_token') || parsed.searchParams.has('token')) {
    throw new KernelError('forge_token_in_url_forbidden', {
      detail: 'Forge authentication tokens must be sent in HTTP headers, never in URL query strings',
    });
  }
  return parsed;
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

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (cause) {
    throw new KernelError('forge_url_invalid', { cause, detail: trimmed });
  }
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
    getChangeRequest: (ref: ChangeRequestRef) => resolveProvider(ref.repository.host).getChangeRequest(ref),
    listReviewThreads: (ref: ChangeRequestRef) => resolveProvider(ref.repository.host).listReviewThreads(ref),
    createChangeRequest: (input: CreateChangeRequestInput) => resolveProvider(input.repository.host).createChangeRequest(input),
    commentOnChangeRequest: (input: CommentOnChangeRequestInput) => resolveProvider(input.ref.repository.host).commentOnChangeRequest(input),
    replyToReviewThread: (input: ReplyToReviewThreadInput) => resolveProvider(input.ref.repository.host).replyToReviewThread(input),
  });
}
