/**
 * Minimal GitLab REST v4 Forge provider.
 * Personal Access Tokens are resolved per request via `resolveCredential()` (env or OS keyring)
 * and sent only in PRIVATE-TOKEN headers with redirects blocked (`redirect: 'manual'`).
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
  readonly notes: readonly (GitLabNotePayload & { readonly resolved?: boolean })[];
}

interface GitLabChangePayload {
  readonly changes?: readonly { readonly new_path?: string; readonly diff?: string }[];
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
  const baseUrl = (options.baseUrl ?? DEFAULT_GITLAB_API_BASE).replace(/\/+$/u, '');
  assertSafeForgeUrl(baseUrl);
  const tokenEnv = options.tokenEnv ?? 'GITLAB_TOKEN';
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const headersOf = (token: string) => ({
    accept: 'application/json',
    'private-token': token,
  });

  const requireToken = () => resolveForgeToken(tokenEnv, options.resolveToken, 'GitLab');

  return Object.freeze({
    forge: 'gitlab' as const,
    host,

    async getChangeRequest(ref: ChangeRequestRef): Promise<ChangeRequest> {
      const token = await requireToken();
      const url = `${baseUrl}/projects/${projectPath(ref.repository)}/merge_requests/${ref.number}`;
      const payload = await forgeHttpRequest<GitLabMrPayload>({
        forgeLabel: 'GitLab',
        url,
        method: 'GET',
        headers: headersOf(token),
        timeoutMs,
      });
      return mapMr(ref, payload);
    },

    async getChangeRequestDiff(ref: ChangeRequestRef): Promise<{ readonly headSha: string; readonly diff: string }> {
      const mr = await this.getChangeRequest(ref);
      const token = await requireToken();
      const url = `${baseUrl}/projects/${projectPath(ref.repository)}/merge_requests/${ref.number}/changes`;
      const payload = await forgeHttpRequest<GitLabChangePayload>({
        forgeLabel: 'GitLab',
        url,
        method: 'GET',
        headers: headersOf(token),
        timeoutMs,
      });
      const diff = (payload.changes ?? [])
        .map((change) => `--- a/${change.new_path ?? 'unknown'}\n+++ b/${change.new_path ?? 'unknown'}\n${change.diff ?? ''}`)
        .join('\n');
      return Object.freeze({ headSha: mr.headSha, diff });
    },

    async listReviewThreads(ref: ChangeRequestRef): Promise<readonly ReviewThread[]> {
      const mr = await this.getChangeRequest(ref);
      const token = await requireToken();
      const url = `${baseUrl}/projects/${projectPath(ref.repository)}/merge_requests/${ref.number}/discussions`;
      const discussions = await forgeHttpRequest<readonly GitLabDiscussionPayload[]>({
        forgeLabel: 'GitLab',
        url,
        method: 'GET',
        headers: headersOf(token),
        timeoutMs,
      });
      return discussions.map((item) => Object.freeze({
        id: item.id,
        headSha: mr.headSha,
        resolved: item.resolved === true || item.notes.every((note) => note.resolved === true),
        comments: Object.freeze(item.notes.map((note) => Object.freeze({
          id: String(note.id),
          author: note.author?.username ?? 'unknown',
          body: note.body,
          createdAt: note.created_at,
        }))),
      }));
    },

    async createChangeRequest(input: CreateChangeRequestInput): Promise<ChangeRequest> {
      const token = await requireToken();
      const url = `${baseUrl}/projects/${projectPath(input.repository)}/merge_requests`;
      const payload = await forgeHttpRequest<GitLabMrPayload>({
        forgeLabel: 'GitLab',
        url,
        method: 'POST',
        headers: headersOf(token),
        timeoutMs,
        body: {
          title: input.title,
          description: input.body,
          source_branch: input.headRef,
          target_branch: input.baseRef,
        },
      });
      return mapMr({ repository: input.repository, number: payload.iid }, payload);
    },

    async commentOnChangeRequest(input: CommentOnChangeRequestInput): Promise<{ readonly id: string; readonly url?: string }> {
      const token = await requireToken();
      const url = `${baseUrl}/projects/${projectPath(input.ref.repository)}/merge_requests/${input.ref.number}/notes`;
      const payload = await forgeHttpRequest<GitLabNotePayload>({
        forgeLabel: 'GitLab',
        url,
        method: 'POST',
        headers: headersOf(token),
        timeoutMs,
        body: { body: input.body },
      });
      return Object.freeze({ id: String(payload.id) });
    },

    async replyToReviewThread(input: ReplyToReviewThreadInput): Promise<{ readonly id: string; readonly headSha: string }> {
      const mr = await this.getChangeRequest(input.ref);
      if (mr.headSha !== input.expectedHeadSha) {
        throw new KernelError('forge_head_sha_stale', {
          detail: `expected headSha ${input.expectedHeadSha}, remote is ${mr.headSha}`,
        });
      }
      const token = await requireToken();
      const url = `${baseUrl}/projects/${projectPath(input.ref.repository)}/merge_requests/${input.ref.number}/discussions/${encodeURIComponent(input.threadId)}/notes`;
      const payload = await forgeHttpRequest<GitLabNotePayload>({
        forgeLabel: 'GitLab',
        url,
        method: 'POST',
        headers: headersOf(token),
        timeoutMs,
        body: { body: input.body },
      });
      return Object.freeze({ id: String(payload.id), headSha: mr.headSha });
    },

    async resolveReviewThread(input: ResolveReviewThreadInput): Promise<{ readonly id: string; readonly resolved: boolean; readonly headSha: string }> {
      const mr = await this.getChangeRequest(input.ref);
      if (mr.headSha !== input.expectedHeadSha) {
        throw new KernelError('forge_head_sha_stale', {
          detail: `expected headSha ${input.expectedHeadSha}, remote is ${mr.headSha}`,
        });
      }
      const token = await requireToken();
      const url = `${baseUrl}/projects/${projectPath(input.ref.repository)}/merge_requests/${input.ref.number}/discussions/${encodeURIComponent(input.threadId)}`;
      const payload = await forgeHttpRequest<GitLabDiscussionPayload>({
        forgeLabel: 'GitLab',
        url,
        method: 'PUT',
        headers: headersOf(token),
        timeoutMs,
        body: { resolved: input.resolved },
      });
      return Object.freeze({ id: payload.id, resolved: payload.resolved === true, headSha: mr.headSha });
    },
  });
}
