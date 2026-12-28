/**
 * Minimal GitLab REST v4 Forge provider.
 * Personal Access Tokens are resolved per request via `resolveCredential()` (env or OS keyring)
 * and sent only in PRIVATE-TOKEN headers with DNS-pinned requests and redirects blocked.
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

export interface GitLabForgeProviderOptions {
  readonly host?: string;
  readonly baseUrl?: string;
  readonly tokenEnv?: string;
  readonly resolveToken?: () => string | undefined | Promise<string | undefined>;
  readonly timeoutMs?: number;
}

const DEFAULT_GITLAB_HOST = 'gitlab.com';
const DEFAULT_GITLAB_API_BASE = 'https://gitlab.com/api/v4';
const DEFAULT_TIMEOUT_MS = 15_000;

interface GitLabMrPayload {
  readonly iid: number;
  readonly title: string;
  readonly description: string | null;
  readonly state: string;
  readonly source_branch: string;
  readonly target_branch: string;
  readonly sha: string;
  readonly web_url: string;
}

interface GitLabNotePayload {
  readonly id: number;
  readonly body: string;
  readonly created_at: string;
  readonly author?: { readonly username?: string };
}

interface GitLabDiscussionPayload {
  readonly id: string;
  readonly resolved?: boolean;
  readonly notes: readonly (GitLabNotePayload & { readonly resolved?: boolean; readonly resolvable?: boolean })[];
}

interface GitLabChangePayload {
  readonly overflow?: boolean;
  readonly sha?: string;
  readonly diff_refs?: { readonly head_sha?: string };
  readonly changes?: readonly { readonly old_path?: string; readonly new_path?: string; readonly diff?: string }[];
}

const MAX_GITLAB_DISCUSSION_PAGES = 20;
const GITLAB_PAGE_SIZE = 100;

function isGitLabDiscussionResolved(discussion: GitLabDiscussionPayload): boolean {
  const resolvable = discussion.notes.filter((note) => note.resolvable !== false && typeof note.resolved === 'boolean');
  if (resolvable.length > 0) return resolvable.every((note) => note.resolved === true);
  return discussion.resolved === true;
}

function projectPath(ref: ChangeRequestRef['repository']): string {
  return encodeURIComponent(`${ref.owner}/${ref.name}`);
}

function mapMr(ref: ChangeRequestRef, payload: GitLabMrPayload): ChangeRequest {
  const state = payload.state === 'merged' ? 'merged' : payload.state === 'opened' ? 'open' : 'closed';
  return Object.freeze({
    ref: Object.freeze({ repository: ref.repository, number: payload.iid }),
    title: payload.title,
    body: payload.description ?? '',
    state,
    headRef: payload.source_branch,
    baseRef: payload.target_branch,
    headSha: payload.sha,
    url: payload.web_url,
  });
}

export function createGitLabForgeProvider(options: GitLabForgeProviderOptions = {}): ForgeProvider {
  const host = (options.host ?? DEFAULT_GITLAB_HOST).trim().toLowerCase();
  const baseUrl = stripTrailingSlashes(options.baseUrl ?? DEFAULT_GITLAB_API_BASE);
  assertSafeForgeUrl(baseUrl);
  const tokenEnv = options.tokenEnv ?? 'GITLAB_TOKEN';
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const headersOf = (token: string) => ({
    accept: 'application/json',
    'private-token': token,
  });

  const requireToken = () => resolveForgeToken(tokenEnv, options.resolveToken, 'GitLab');

  async function requestWithToken<T>(
    token: string,
    params: {
      readonly url: string;
      readonly method: 'GET' | 'POST' | 'PUT';
      readonly body?: unknown;
      readonly callOptions?: ForgeCallOptions;
    },
  ): Promise<T> {
    return forgeHttpRequest<T>({
      forgeLabel: 'GitLab',
      url: params.url,
      method: params.method,
      headers: headersOf(token),
      timeoutMs,
      ...(params.body === undefined ? {} : { body: params.body }),
      ...(params.callOptions?.signal === undefined ? {} : { signal: params.callOptions.signal }),
      ...(params.callOptions?.target === undefined ? {} : { target: params.callOptions.target }),
      redactSecrets: [token],
    });
  }

  async function fetchMrWithToken(token: string, ref: ChangeRequestRef, callOptions?: ForgeCallOptions): Promise<ChangeRequest> {
    const url = `${baseUrl}/projects/${projectPath(ref.repository)}/merge_requests/${ref.number}`;
    const payload = await requestWithToken<GitLabMrPayload>(token, { url, method: 'GET', callOptions });
    return mapMr(ref, payload);
  }

  return Object.freeze({
    forge: 'gitlab' as const,
    host,
    apiBaseUrl: baseUrl,

    async getChangeRequest(ref: ChangeRequestRef, callOptions?: ForgeCallOptions): Promise<ChangeRequest> {
      const token = await requireToken();
      return fetchMrWithToken(token, ref, callOptions);
    },

    async getChangeRequestDiff(ref: ChangeRequestRef, callOptions?: ForgeCallOptions): Promise<{ readonly headSha: string; readonly diff: string }> {
      const token = await requireToken();
      const mr = await fetchMrWithToken(token, ref, callOptions);
      const url = `${baseUrl}/projects/${projectPath(ref.repository)}/merge_requests/${ref.number}/changes`;
      const payload = await requestWithToken<GitLabChangePayload>(token, { url, method: 'GET', callOptions });
      if (payload.overflow === true) {
        throw new KernelError('forge_diff_truncated', { detail: 'GitLab /changes response overflowed server diff limit' });
      }
      const snapshotSha = payload.diff_refs?.head_sha ?? payload.sha;
      if (snapshotSha === undefined) {
        const after = await fetchMrWithToken(token, ref, callOptions);
        assertExpectedHeadSha(after.headSha, mr.headSha);
      }
      const diff = (payload.changes ?? [])
        .map((change) => `--- a/${change.old_path ?? change.new_path ?? 'unknown'}\n+++ b/${change.new_path ?? change.old_path ?? 'unknown'}\n${change.diff ?? ''}`)
        .join('\n');
      return Object.freeze({ headSha: snapshotSha ?? mr.headSha, diff });
    },

    async listReviewThreads(ref: ChangeRequestRef, callOptions?: ForgeCallOptions): Promise<readonly ReviewThread[]> {
      const token = await requireToken();
      const mr = await fetchMrWithToken(token, ref, callOptions);
      const results: ReviewThread[] = [];
      for (let page = 1; page <= MAX_GITLAB_DISCUSSION_PAGES; page += 1) {
        if (callOptions?.signal?.aborted === true) {
          throw new KernelError('network_cancelled', { detail: 'GitLab discussion listing cancelled' });
        }
        const url = `${baseUrl}/projects/${projectPath(ref.repository)}/merge_requests/${ref.number}/discussions?per_page=${GITLAB_PAGE_SIZE}&page=${page}`;
        const discussions = await requestWithToken<readonly GitLabDiscussionPayload[]>(token, { url, method: 'GET', callOptions });
        for (const item of discussions) {
          results.push(Object.freeze({
            id: item.id,
            headSha: mr.headSha,
            resolved: isGitLabDiscussionResolved(item),
            comments: Object.freeze(item.notes.map((note) => Object.freeze({
              id: String(note.id),
              author: note.author?.username ?? 'unknown',
              body: note.body,
              createdAt: note.created_at,
            }))),
          }));
        }
        if (discussions.length < GITLAB_PAGE_SIZE) return results;
      }
      throw new KernelError('forge_pagination_truncated', { detail: `GitLab discussions for MR !${ref.number} exceeded ${MAX_GITLAB_DISCUSSION_PAGES} pages` });
    },

    async createChangeRequest(input: CreateChangeRequestInput, callOptions?: ForgeCallOptions): Promise<ChangeRequest> {
      const token = await requireToken();
      const url = `${baseUrl}/projects/${projectPath(input.repository)}/merge_requests`;
      const payload = await requestWithToken<GitLabMrPayload>(token, {
        url,
        method: 'POST',
        body: {
          title: input.title,
          description: input.body,
          source_branch: input.headRef,
          target_branch: input.baseRef,
        },
        callOptions,
      });
      return mapMr({ repository: input.repository, number: payload.iid }, payload);
    },

    async commentOnChangeRequest(input: CommentOnChangeRequestInput, callOptions?: ForgeCallOptions): Promise<{ readonly id: string; readonly url?: string }> {
      const token = await requireToken();
      const url = `${baseUrl}/projects/${projectPath(input.ref.repository)}/merge_requests/${input.ref.number}/notes`;
      const payload = await requestWithToken<GitLabNotePayload>(token, {
        url,
        method: 'POST',
        body: { body: input.body },
        callOptions,
      });
      return Object.freeze({ id: String(payload.id) });
    },

    async replyToReviewThread(input: ReplyToReviewThreadInput, callOptions?: ForgeCallOptions): Promise<{ readonly id: string; readonly headSha: string }> {
      const token = await requireToken();
      const mr = await fetchMrWithToken(token, input.ref, callOptions);
      assertExpectedHeadSha(mr.headSha, input.expectedHeadSha);
      const url = `${baseUrl}/projects/${projectPath(input.ref.repository)}/merge_requests/${input.ref.number}/discussions/${encodeURIComponent(input.threadId)}/notes`;
      const payload = await requestWithToken<GitLabNotePayload>(token, {
        url,
        method: 'POST',
        body: { body: input.body },
        callOptions,
      });
      return Object.freeze({ id: String(payload.id), headSha: mr.headSha });
    },

    async resolveReviewThread(input: ResolveReviewThreadInput, callOptions?: ForgeCallOptions): Promise<{ readonly id: string; readonly resolved: boolean; readonly headSha: string }> {
      const token = await requireToken();
      const mr = await fetchMrWithToken(token, input.ref, callOptions);
      assertExpectedHeadSha(mr.headSha, input.expectedHeadSha);
      const url = `${baseUrl}/projects/${projectPath(input.ref.repository)}/merge_requests/${input.ref.number}/discussions/${encodeURIComponent(input.threadId)}`;
      const payload = await requestWithToken<GitLabDiscussionPayload>(token, {
        url,
        method: 'PUT',
        body: { resolved: input.resolved },
        callOptions,
      });
      return Object.freeze({ id: payload.id, resolved: isGitLabDiscussionResolved(payload), headSha: mr.headSha });
    },
  });
}
