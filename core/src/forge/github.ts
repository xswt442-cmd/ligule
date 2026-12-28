/**
 * Minimal GitHub REST v3 / GraphQL Forge provider.
 * Personal Access Tokens are resolved per request via `resolveCredential()` (env or OS keyring)
 * and sent only in Authorization headers with DNS-pinned requests and redirects blocked.
 * Review threads, replies, and resolution all use GitHub GraphQL ReviewThread Node IDs (`PRRT_...`).
 * Non-idempotent writes NEVER retry automatically and report `forge_write_uncertain` on failure.
 *
 * @experimental Introduced in v0.1.9; contract may evolve before v0.2.0.
 */
import { KernelError } from '../kernel/error.js';
import {
  assertExpectedHeadSha,
  assertSafeForgeUrl,
  forgeHttpRequest,
  resolveForgeToken,
  type ChangeRequest,
  type ChangeRequestRef,
  type CommentOnChangeRequestInput,
  type CreateChangeRequestInput,
  type ForgeCallOptions,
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
}

interface GitHubGraphqlThreadsPayload {
  readonly data?: {
    readonly repository?: {
      readonly pullRequest?: {
        readonly headRefOid?: string;
        readonly reviewThreads?: {
          readonly nodes?: readonly {
            readonly id: string;
            readonly isResolved: boolean;
            readonly comments?: {
              readonly nodes?: readonly {
                readonly id: string;
                readonly body: string;
                readonly path?: string | null;
                readonly line?: number | null;
                readonly createdAt: string;
                readonly author?: { readonly login?: string | null } | null;
              }[];
            };
          }[];
        };
      } | null;
    } | null;
  };
  readonly errors?: readonly { readonly message?: string }[];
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

  async function requestWithToken<T>(
    token: string,
    params: {
      readonly url: string;
      readonly method: 'GET' | 'POST' | 'PUT';
      readonly accept?: string;
      readonly body?: unknown;
      readonly expectText?: boolean;
      readonly callOptions?: ForgeCallOptions;
    },
  ): Promise<T> {
    return forgeHttpRequest<T>({
      forgeLabel: 'GitHub',
      url: params.url,
      method: params.method,
      headers: headersOf(token, params.accept),
      timeoutMs,
      ...(params.body === undefined ? {} : { body: params.body }),
      ...(params.expectText === undefined ? {} : { expectText: params.expectText }),
      ...(params.callOptions?.signal === undefined ? {} : { signal: params.callOptions.signal }),
      ...(params.callOptions?.target === undefined ? {} : { target: params.callOptions.target }),
      redactSecrets: [token],
    });
  }

  async function fetchPrWithToken(token: string, ref: ChangeRequestRef, callOptions?: ForgeCallOptions): Promise<ChangeRequest> {
    const url = `${baseUrl}/repos/${encodeURIComponent(ref.repository.owner)}/${encodeURIComponent(ref.repository.name)}/pulls/${ref.number}`;
    const payload = await requestWithToken<GitHubPrPayload>(token, { url, method: 'GET', callOptions });
    return mapPr(ref, payload);
  }

  return Object.freeze({
    forge: 'github' as const,
    host,

    async getChangeRequest(ref: ChangeRequestRef, callOptions?: ForgeCallOptions): Promise<ChangeRequest> {
      const token = await requireToken();
      return fetchPrWithToken(token, ref, callOptions);
    },

    async getChangeRequestDiff(ref: ChangeRequestRef, callOptions?: ForgeCallOptions): Promise<{ readonly headSha: string; readonly diff: string }> {
      const token = await requireToken();
      const pr = await fetchPrWithToken(token, ref, callOptions);
      const url = `${baseUrl}/repos/${encodeURIComponent(ref.repository.owner)}/${encodeURIComponent(ref.repository.name)}/pulls/${ref.number}`;
      const diff = await requestWithToken<string>(token, {
        url,
        method: 'GET',
        accept: 'application/vnd.github.v3.diff',
        expectText: true,
        callOptions,
      });
      return Object.freeze({ headSha: pr.headSha, diff });
    },

    async listReviewThreads(ref: ChangeRequestRef, callOptions?: ForgeCallOptions): Promise<readonly ReviewThread[]> {
      const token = await requireToken();
      const query = `query($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) {
          pullRequest(number: $number) {
            headRefOid
            reviewThreads(first: 100) {
              nodes {
                id
                isResolved
                comments(first: 50) {
                  nodes { id body path line createdAt author { login } }
                }
              }
            }
          }
        }
      }`;
      const payload = await requestWithToken<GitHubGraphqlThreadsPayload>(token, {
        url: `${baseUrl}/graphql`,
        method: 'POST',
        body: { query, variables: { owner: ref.repository.owner, name: ref.repository.name, number: ref.number } },
        callOptions,
      });
      if (Array.isArray(payload.errors) && payload.errors.length > 0) {
        throw new KernelError('forge_http_error', { detail: payload.errors[0]?.message ?? 'GitHub GraphQL error' });
      }
      const pr = payload.data?.repository?.pullRequest;
      const headSha = pr?.headRefOid ?? '';
      const nodes = pr?.reviewThreads?.nodes ?? [];
      return nodes.map((thread) => Object.freeze({
        id: thread.id,
        headSha,
        resolved: thread.isResolved === true,
        comments: Object.freeze((thread.comments?.nodes ?? []).map((comment) => Object.freeze({
          id: comment.id,
          author: comment.author?.login ?? 'unknown',
          body: comment.body,
          ...(typeof comment.path === 'string' ? { path: comment.path } : {}),
          ...(typeof comment.line === 'number' ? { line: comment.line } : {}),
          createdAt: comment.createdAt,
        }))),
      }));
    },

    async createChangeRequest(input: CreateChangeRequestInput, callOptions?: ForgeCallOptions): Promise<ChangeRequest> {
      const token = await requireToken();
      const url = `${baseUrl}/repos/${encodeURIComponent(input.repository.owner)}/${encodeURIComponent(input.repository.name)}/pulls`;
      const payload = await requestWithToken<GitHubPrPayload>(token, {
        url,
        method: 'POST',
        body: {
          title: input.title,
          body: input.body,
          head: input.headRef,
          base: input.baseRef,
        },
        callOptions,
      });
      return mapPr({ repository: input.repository, number: payload.number }, payload);
    },

    async commentOnChangeRequest(input: CommentOnChangeRequestInput, callOptions?: ForgeCallOptions): Promise<{ readonly id: string; readonly url?: string }> {
      const token = await requireToken();
      const url = `${baseUrl}/repos/${encodeURIComponent(input.ref.repository.owner)}/${encodeURIComponent(input.ref.repository.name)}/issues/${input.ref.number}/comments`;
      const payload = await requestWithToken<GitHubCommentPayload>(token, {
        url,
        method: 'POST',
        body: { body: input.body },
        callOptions,
      });
      return Object.freeze({
        id: String(payload.id),
        ...(payload.html_url === undefined ? {} : { url: payload.html_url }),
      });
    },

    async replyToReviewThread(input: ReplyToReviewThreadInput, callOptions?: ForgeCallOptions): Promise<{ readonly id: string; readonly headSha: string }> {
      const token = await requireToken();
      const pr = await fetchPrWithToken(token, input.ref, callOptions);
      assertExpectedHeadSha(pr.headSha, input.expectedHeadSha);
      const query = 'mutation($threadId: ID!, $body: String!) { addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) { comment { id } } }';
      const payload = await requestWithToken<{
        readonly data?: { readonly addPullRequestReviewThreadReply?: { readonly comment?: { readonly id: string } } };
        readonly errors?: readonly { readonly message?: string }[];
      }>(token, {
        url: `${baseUrl}/graphql`,
        method: 'POST',
        body: { query, variables: { threadId: input.threadId, body: input.body } },
        callOptions,
      });
      const commentId = payload.data?.addPullRequestReviewThreadReply?.comment?.id;
      if (commentId === undefined) {
        throw new KernelError('forge_http_error', { detail: payload.errors?.[0]?.message ?? 'GitHub GraphQL did not return reply comment ID' });
      }
      return Object.freeze({ id: commentId, headSha: pr.headSha });
    },

    async resolveReviewThread(input: ResolveReviewThreadInput, callOptions?: ForgeCallOptions): Promise<{ readonly id: string; readonly resolved: boolean; readonly headSha: string }> {
      const token = await requireToken();
      const pr = await fetchPrWithToken(token, input.ref, callOptions);
      assertExpectedHeadSha(pr.headSha, input.expectedHeadSha);
      const query = input.resolved
        ? 'mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id isResolved } } }'
        : 'mutation($id: ID!) { unresolveReviewThread(input: { threadId: $id }) { thread { id isResolved } } }';
      const payload = await requestWithToken<{
        readonly data?: {
          readonly resolveReviewThread?: { readonly thread: { readonly id: string; readonly isResolved: boolean } };
          readonly unresolveReviewThread?: { readonly thread: { readonly id: string; readonly isResolved: boolean } };
        };
        readonly errors?: readonly { readonly message?: string }[];
      }>(token, {
        url: `${baseUrl}/graphql`,
        method: 'POST',
        body: { query, variables: { id: input.threadId } },
        callOptions,
      });
      const thread = payload.data?.resolveReviewThread?.thread ?? payload.data?.unresolveReviewThread?.thread;
      if (thread === undefined) {
        throw new KernelError('forge_http_error', { detail: payload.errors?.[0]?.message ?? 'GitHub GraphQL did not return resolved thread state' });
      }
      return Object.freeze({ id: thread.id, resolved: thread.isResolved, headSha: pr.headSha });
    },
  });
}
