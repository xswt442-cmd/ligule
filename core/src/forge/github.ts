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
  stripTrailingSlashes,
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
  readonly graphqlUrl?: string;
  readonly tokenEnv?: string;
  readonly resolveToken?: () => string | undefined | Promise<string | undefined>;
  readonly timeoutMs?: number;
}

const DEFAULT_GITHUB_HOST = 'github.com';
const DEFAULT_GITHUB_API_BASE = 'https://api.github.com';
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_GRAPHQL_PAGES = 20;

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

interface GitHubGraphqlPageInfo {
  readonly hasNextPage?: boolean;
  readonly endCursor?: string | null;
}

interface GitHubGraphqlCommentNode {
  readonly id: string;
  readonly body: string;
  readonly path?: string | null;
  readonly line?: number | null;
  readonly createdAt: string;
  readonly author?: { readonly login?: string | null } | null;
}

interface GitHubGraphqlThreadsPayload {
  readonly data?: {
    readonly repository?: {
      readonly pullRequest?: {
        readonly headRefOid?: string;
        readonly reviewThreads?: {
          readonly pageInfo?: GitHubGraphqlPageInfo;
          readonly nodes?: readonly {
            readonly id: string;
            readonly isResolved: boolean;
            readonly comments?: {
              readonly pageInfo?: GitHubGraphqlPageInfo;
              readonly nodes?: readonly GitHubGraphqlCommentNode[];
            };
          }[];
        };
      } | null;
    } | null;
  };
  readonly errors?: readonly { readonly message?: string }[];
}

interface GitHubGraphqlThreadCommentsPayload {
  readonly data?: {
    readonly node?: {
      readonly comments?: {
        readonly pageInfo?: GitHubGraphqlPageInfo;
        readonly nodes?: readonly GitHubGraphqlCommentNode[];
      };
    } | null;
  };
  readonly errors?: readonly { readonly message?: string }[];
}

interface GitHubGraphqlThreadOwnerPayload {
  readonly data?: {
    readonly node?: {
      readonly pullRequest?: {
        readonly number?: number;
        readonly repository?: {
          readonly name?: string;
          readonly owner?: { readonly login?: string | null };
        };
      };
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
  const baseUrl = stripTrailingSlashes(options.baseUrl ?? DEFAULT_GITHUB_API_BASE);
  const graphqlUrl = options.graphqlUrl !== undefined
    ? stripTrailingSlashes(options.graphqlUrl)
    : (baseUrl.endsWith('/api/v3') ? `${baseUrl.slice(0, -3)}/graphql` : `${baseUrl}/graphql`);
  assertSafeForgeUrl(baseUrl);
  assertSafeForgeUrl(graphqlUrl);
  const tokenEnv = options.tokenEnv ?? 'GITHUB_TOKEN';
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const headersOf = (token: string, accept = 'application/vnd.github+json') => ({
    accept,
    authorization: `Bearer ${token}`,
    'user-agent': 'Ligule',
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

  async function assertThreadBelongsToPr(
    token: string,
    ref: ChangeRequestRef,
    threadId: string,
    callOptions?: ForgeCallOptions,
  ): Promise<void> {
    const query = 'query($id: ID!) { node(id: $id) { ... on PullRequestReviewThread { pullRequest { number repository { name owner { login } } } } } }';
    const payload = await requestWithToken<GitHubGraphqlThreadOwnerPayload>(token, {
      url: graphqlUrl,
      method: 'POST',
      body: { query, variables: { id: threadId } },
      callOptions,
    });
    if (Array.isArray(payload.errors) && payload.errors.length > 0) {
      throw new KernelError('forge_http_error', { detail: payload.errors[0]?.message ?? 'GitHub GraphQL error' });
    }
    const pr = payload.data?.node?.pullRequest;
    const owner = pr?.repository?.owner?.login ?? undefined;
    const repoName = pr?.repository?.name;
    if (pr?.number !== ref.number
      || owner === undefined || owner.toLowerCase() !== ref.repository.owner.toLowerCase()
      || repoName === undefined || repoName.toLowerCase() !== ref.repository.name.toLowerCase()) {
      throw new KernelError('forge_thread_pr_mismatch', {
        detail: `review thread ${threadId} does not belong to ${ref.repository.owner}/${ref.repository.name}#${ref.number}`,
      });
    }
  }

  return Object.freeze({
    forge: 'github' as const,
    host,
    apiBaseUrl: baseUrl,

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
      const after = await fetchPrWithToken(token, ref, callOptions);
      assertExpectedHeadSha(after.headSha, pr.headSha);
      return Object.freeze({ headSha: pr.headSha, diff });
    },

    async listReviewThreads(ref: ChangeRequestRef, callOptions?: ForgeCallOptions): Promise<readonly ReviewThread[]> {
      const token = await requireToken();
      const threadsQuery = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
        repository(owner: $owner, name: $name) {
          pullRequest(number: $number) {
            headRefOid
            reviewThreads(first: 100, after: $after) {
              pageInfo { hasNextPage endCursor }
              nodes {
                id
                isResolved
                comments(first: 50) {
                  pageInfo { hasNextPage endCursor }
                  nodes { id body path line createdAt author { login } }
                }
              }
            }
          }
        }
      }`;
      const commentsQuery = `query($id: ID!, $after: String) {
        node(id: $id) {
          ... on PullRequestReviewThread {
            comments(first: 50, after: $after) {
              pageInfo { hasNextPage endCursor }
              nodes { id body path line createdAt author { login } }
            }
          }
        }
      }`;
      let headSha = '';
      let after: string | null = null;
      const results: ReviewThread[] = [];
      for (let page = 0; page < MAX_GRAPHQL_PAGES; page += 1) {
        const payload: GitHubGraphqlThreadsPayload = await requestWithToken<GitHubGraphqlThreadsPayload>(token, {
          url: graphqlUrl,
          method: 'POST',
          body: { query: threadsQuery, variables: { owner: ref.repository.owner, name: ref.repository.name, number: ref.number, after } },
          callOptions,
        });
        if (Array.isArray(payload.errors) && payload.errors.length > 0) {
          throw new KernelError('forge_http_error', { detail: payload.errors[0]?.message ?? 'GitHub GraphQL error' });
        }
        const pr = payload.data?.repository?.pullRequest;
        if (headSha === '') {
          headSha = pr?.headRefOid ?? '';
        } else if (pr?.headRefOid !== undefined && pr.headRefOid !== headSha) {
          assertExpectedHeadSha(pr.headRefOid, headSha);
        }
        const nodes = pr?.reviewThreads?.nodes ?? [];
        for (const thread of nodes) {
          const allComments: GitHubGraphqlCommentNode[] = [...(thread.comments?.nodes ?? [])];
          let commentPageInfo = thread.comments?.pageInfo;
          let commentPages = 0;
          while (commentPageInfo?.hasNextPage === true) {
            commentPages += 1;
            if (commentPages >= MAX_GRAPHQL_PAGES) {
              throw new KernelError('forge_pagination_truncated', { detail: `comments for thread ${thread.id} exceeded ${MAX_GRAPHQL_PAGES} pages` });
            }
            const moreComments: GitHubGraphqlThreadCommentsPayload = await requestWithToken<GitHubGraphqlThreadCommentsPayload>(token, {
              url: graphqlUrl,
              method: 'POST',
              body: { query: commentsQuery, variables: { id: thread.id, after: commentPageInfo.endCursor ?? null } },
              callOptions,
            });
            if (Array.isArray(moreComments.errors) && moreComments.errors.length > 0) {
              throw new KernelError('forge_http_error', { detail: moreComments.errors[0]?.message ?? 'GitHub GraphQL error' });
            }
            allComments.push(...(moreComments.data?.node?.comments?.nodes ?? []));
            commentPageInfo = moreComments.data?.node?.comments?.pageInfo;
          }
          results.push(Object.freeze({
            id: thread.id,
            headSha,
            resolved: thread.isResolved === true,
            comments: Object.freeze(allComments.map((comment) => Object.freeze({
              id: comment.id,
              author: comment.author?.login ?? 'unknown',
              body: comment.body,
              ...(typeof comment.path === 'string' ? { path: comment.path } : {}),
              ...(typeof comment.line === 'number' ? { line: comment.line } : {}),
              createdAt: comment.createdAt,
            }))),
          }));
        }
        const pageInfo = pr?.reviewThreads?.pageInfo;
        if (pageInfo?.hasNextPage !== true) return results;
        after = pageInfo.endCursor ?? null;
      }
      throw new KernelError('forge_pagination_truncated', { detail: `review threads for PR #${ref.number} exceeded ${MAX_GRAPHQL_PAGES} pages` });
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
      await assertThreadBelongsToPr(token, input.ref, input.threadId, callOptions);
      const query = 'mutation($threadId: ID!, $body: String!) { addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) { comment { id } } }';
      const payload = await requestWithToken<{
        readonly data?: { readonly addPullRequestReviewThreadReply?: { readonly comment?: { readonly id: string } } };
        readonly errors?: readonly { readonly message?: string }[];
      }>(token, {
        url: graphqlUrl,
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
      await assertThreadBelongsToPr(token, input.ref, input.threadId, callOptions);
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
        url: graphqlUrl,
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
