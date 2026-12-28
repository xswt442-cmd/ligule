/**
 * Minimal GitHub REST v3 Forge provider.
 * Personal Access Tokens are resolved per request via `resolveCredential()` (env or OS keyring)
 * and sent only in Authorization headers with redirects blocked (`redirect: 'manual'`).
 * Non-idempotent writes NEVER retry automatically and report `forge_write_uncertain` on failure.
 *
 * @experimental Introduced in v0.1.9; contract may evolve before v0.2.0.
 */
import { KernelError } from '../kernel/error.js';
import {
  assertSafeForgeUrl,
  forgeHttpRequest,
  resolveForgeToken,
  type ChangeRequest,
  type ChangeRequestRef,
  type CommentOnChangeRequestInput,
  type CreateChangeRequestInput,
  type ForgeProvider,
  type ReplyToReviewThreadInput,
  type ResolveReviewThreadInput,
  type ReviewThread,
} from './types.js';

export interface GitHubForgeProviderOptions {
  readonly host?: string;
  readonly baseUrl?: string;
  readonly tokenEnv?: string;
  readonly resolveToken?: () => string | undefined | Promise<string | undefined>;
  readonly timeoutMs?: number;
}

const DEFAULT_GITHUB_HOST = 'github.com';
const DEFAULT_GITHUB_API_BASE = 'https://api.github.com';
const DEFAULT_TIMEOUT_MS = 15_000;

interface GitHubPrPayload {
  readonly number: number;
  readonly title: string;
  readonly body: string | null;
  readonly state: string;
  readonly merged?: boolean;
  readonly html_url: string;
  readonly head: { readonly ref: string; readonly sha: string };
  readonly base: { readonly ref: string };
}

interface GitHubCommentPayload {
  readonly id: number;
  readonly body: string;
  readonly html_url?: string;
  readonly path?: string;
  readonly line?: number;
  readonly created_at: string;
  readonly user?: { readonly login?: string };
}

function mapPr(ref: ChangeRequestRef, payload: GitHubPrPayload): ChangeRequest {
  const state = payload.merged === true ? 'merged' : payload.state === 'open' ? 'open' : 'closed';
  return Object.freeze({
    ref: Object.freeze({ repository: ref.repository, number: payload.number }),
    title: payload.title,
    body: payload.body ?? '',
    state,
    headRef: payload.head.ref,
    baseRef: payload.base.ref,
    headSha: payload.head.sha,
    url: payload.html_url,
  });
}

export function createGitHubForgeProvider(options: GitHubForgeProviderOptions = {}): ForgeProvider {
  const host = (options.host ?? DEFAULT_GITHUB_HOST).trim().toLowerCase();
  const baseUrl = (options.baseUrl ?? DEFAULT_GITHUB_API_BASE).replace(/\/+$/u, '');
  assertSafeForgeUrl(baseUrl);
  const tokenEnv = options.tokenEnv ?? 'GITHUB_TOKEN';
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const headersOf = (token: string, accept = 'application/vnd.github+json') => ({
    accept,
    authorization: `Bearer ${token}`,
  });

  const requireToken = () => resolveForgeToken(tokenEnv, options.resolveToken, 'GitHub');

  return Object.freeze({
    forge: 'github' as const,
    host,

    async getChangeRequest(ref: ChangeRequestRef): Promise<ChangeRequest> {
      const token = await requireToken();
      const url = `${baseUrl}/repos/${encodeURIComponent(ref.repository.owner)}/${encodeURIComponent(ref.repository.name)}/pulls/${ref.number}`;
      const payload = await forgeHttpRequest<GitHubPrPayload>({
        forgeLabel: 'GitHub',
        url,
        method: 'GET',
        headers: headersOf(token),
        timeoutMs,
      });
      return mapPr(ref, payload);
    },

    async getChangeRequestDiff(ref: ChangeRequestRef): Promise<{ readonly headSha: string; readonly diff: string }> {
      const pr = await this.getChangeRequest(ref);
      const token = await requireToken();
      const url = `${baseUrl}/repos/${encodeURIComponent(ref.repository.owner)}/${encodeURIComponent(ref.repository.name)}/pulls/${ref.number}`;
      const diff = await forgeHttpRequest<string>({
        forgeLabel: 'GitHub',
        url,
        method: 'GET',
        headers: headersOf(token, 'application/vnd.github.v3.diff'),
        timeoutMs,
        expectText: true,
      });
      return Object.freeze({ headSha: pr.headSha, diff });
    },

    async listReviewThreads(ref: ChangeRequestRef): Promise<readonly ReviewThread[]> {
      const pr = await this.getChangeRequest(ref);
      const token = await requireToken();
      const url = `${baseUrl}/repos/${encodeURIComponent(ref.repository.owner)}/${encodeURIComponent(ref.repository.name)}/pulls/${ref.number}/comments`;
      const comments = await forgeHttpRequest<readonly GitHubCommentPayload[]>({
        forgeLabel: 'GitHub',
        url,
        method: 'GET',
        headers: headersOf(token),
        timeoutMs,
      });
      return comments.map((item) => Object.freeze({
        id: String(item.id),
        headSha: pr.headSha,
        resolved: false,
        comments: Object.freeze([
          Object.freeze({
            id: String(item.id),
            author: item.user?.login ?? 'unknown',
            body: item.body,
            ...(item.path === undefined ? {} : { path: item.path }),
            ...(item.line === undefined ? {} : { line: item.line }),
            createdAt: item.created_at,
          }),
        ]),
      }));
    },

    async createChangeRequest(input: CreateChangeRequestInput): Promise<ChangeRequest> {
      const token = await requireToken();
      const url = `${baseUrl}/repos/${encodeURIComponent(input.repository.owner)}/${encodeURIComponent(input.repository.name)}/pulls`;
      const payload = await forgeHttpRequest<GitHubPrPayload>({
        forgeLabel: 'GitHub',
        url,
        method: 'POST',
        headers: headersOf(token),
        timeoutMs,
        body: {
          title: input.title,
          body: input.body,
          head: input.headRef,
          base: input.baseRef,
        },
      });
      return mapPr({ repository: input.repository, number: payload.number }, payload);
    },

    async commentOnChangeRequest(input: CommentOnChangeRequestInput): Promise<{ readonly id: string; readonly url?: string }> {
      const token = await requireToken();
      const url = `${baseUrl}/repos/${encodeURIComponent(input.ref.repository.owner)}/${encodeURIComponent(input.ref.repository.name)}/issues/${input.ref.number}/comments`;
      const payload = await forgeHttpRequest<GitHubCommentPayload>({
        forgeLabel: 'GitHub',
        url,
        method: 'POST',
        headers: headersOf(token),
        timeoutMs,
        body: { body: input.body },
      });
      return Object.freeze({
        id: String(payload.id),
        ...(payload.html_url === undefined ? {} : { url: payload.html_url }),
      });
    },

    async replyToReviewThread(input: ReplyToReviewThreadInput): Promise<{ readonly id: string; readonly headSha: string }> {
      const pr = await this.getChangeRequest(input.ref);
      if (pr.headSha !== input.expectedHeadSha) {
        throw new KernelError('forge_head_sha_stale', {
          detail: `expected headSha ${input.expectedHeadSha}, remote is ${pr.headSha}`,
        });
      }
      const token = await requireToken();
      const url = `${baseUrl}/repos/${encodeURIComponent(input.ref.repository.owner)}/${encodeURIComponent(input.ref.repository.name)}/pulls/${input.ref.number}/comments/${encodeURIComponent(input.threadId)}/replies`;
      const payload = await forgeHttpRequest<GitHubCommentPayload>({
        forgeLabel: 'GitHub',
        url,
        method: 'POST',
        headers: headersOf(token),
        timeoutMs,
        body: { body: input.body },
      });
      return Object.freeze({ id: String(payload.id), headSha: pr.headSha });
    },

    async resolveReviewThread(input: ResolveReviewThreadInput): Promise<{ readonly id: string; readonly resolved: boolean; readonly headSha: string }> {
      const pr = await this.getChangeRequest(input.ref);
      if (pr.headSha !== input.expectedHeadSha) {
        throw new KernelError('forge_head_sha_stale', {
          detail: `expected headSha ${input.expectedHeadSha}, remote is ${pr.headSha}`,
        });
      }
      const token = await requireToken();
      const query = input.resolved
        ? 'mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id isResolved } } }'
        : 'mutation($id: ID!) { unresolveReviewThread(input: { threadId: $id }) { thread { id isResolved } } }';
      const payload = await forgeHttpRequest<{
        readonly data?: {
          readonly resolveReviewThread?: { readonly thread: { readonly id: string; readonly isResolved: boolean } };
          readonly unresolveReviewThread?: { readonly thread: { readonly id: string; readonly isResolved: boolean } };
        };
      }>({
        forgeLabel: 'GitHub',
        url: `${baseUrl}/graphql`,
        method: 'POST',
        headers: headersOf(token),
        timeoutMs,
        body: { query, variables: { id: input.threadId } },
      });
      const thread = payload.data?.resolveReviewThread?.thread ?? payload.data?.unresolveReviewThread?.thread;
      if (thread === undefined) {
        throw new KernelError('forge_http_error', { detail: 'GitHub GraphQL did not return resolved thread state' });
      }
      return Object.freeze({ id: thread.id, resolved: thread.isResolved, headSha: pr.headSha });
    },
  });
}
