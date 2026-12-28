/**
 * Minimal GitLab REST v4 Forge provider.
 * Personal Access Tokens are read per request from env/resolver and sent only in PRIVATE-TOKEN headers.
 * Non-idempotent writes NEVER retry automatically and report `forge_write_uncertain` on transport failure.
 *
 * @experimental Introduced in v0.1.9; contract may evolve before v0.2.0.
 */
import { KernelError } from '../kernel/error.js';
import {
  assertSafeForgeUrl,
  type ChangeRequest,
  type ChangeRequestRef,
  type CommentOnChangeRequestInput,
  type CreateChangeRequestInput,
  type ForgeProvider,
  type ReplyToReviewThreadInput,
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

async function gitlabRequest<T>(
  url: string,
  method: 'GET' | 'POST',
  token: string,
  timeoutMs: number,
  body?: unknown,
): Promise<T> {
  const safeUrl = assertSafeForgeUrl(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();
  const isWrite = method !== 'GET';
  try {
    const response = await fetch(safeUrl, {
      method,
      headers: {
        accept: 'application/json',
        'private-token': token,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal,
    });
    if (!response.ok) {
      if (isWrite && response.status >= 500) {
        throw new KernelError('forge_write_uncertain', {
          detail: `GitLab write returned HTTP ${response.status}; verify remote state before retrying`,
        });
      }
      throw new KernelError('forge_http_error', {
        detail: `GitLab ${method} failed with HTTP ${response.status}`,
      });
    }
    return (await response.json()) as T;
  } catch (cause) {
    if (cause instanceof KernelError) throw cause;
    if (isWrite) {
      throw new KernelError('forge_write_uncertain', {
        cause,
        detail: 'GitLab write failed due to transport error or timeout; verify remote state before retrying',
      });
    }
    throw new KernelError('forge_request_failed', {
      cause,
      detail: 'GitLab read request failed',
    });
  } finally {
    clearTimeout(timer);
  }
}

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
  readonly notes: readonly (GitLabNotePayload & { readonly resolved?: boolean })[];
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

  async function requireToken(): Promise<string> {
    const resolved = options.resolveToken !== undefined
      ? await options.resolveToken()
      : process.env[tokenEnv];
    if (typeof resolved !== 'string' || resolved.trim() === '') {
      throw new KernelError('forge_credential_missing', {
        detail: `missing GitLab Personal Access Token (env: ${tokenEnv})`,
      });
    }
    return resolved.trim();
  }

  return Object.freeze({
    forge: 'gitlab' as const,
    host,

    async getChangeRequest(ref: ChangeRequestRef): Promise<ChangeRequest> {
      const token = await requireToken();
      const url = `${baseUrl}/projects/${projectPath(ref.repository)}/merge_requests/${ref.number}`;
      const payload = await gitlabRequest<GitLabMrPayload>(url, 'GET', token, timeoutMs);
      return mapMr(ref, payload);
    },

    async listReviewThreads(ref: ChangeRequestRef): Promise<readonly ReviewThread[]> {
      const mr = await this.getChangeRequest(ref);
      const token = await requireToken();
      const url = `${baseUrl}/projects/${projectPath(ref.repository)}/merge_requests/${ref.number}/discussions`;
      const discussions = await gitlabRequest<readonly GitLabDiscussionPayload[]>(url, 'GET', token, timeoutMs);
      return discussions.map((item) => Object.freeze({
        id: item.id,
        headSha: mr.headSha,
        resolved: item.notes.every((note) => note.resolved === true),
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
      const payload = await gitlabRequest<GitLabMrPayload>(url, 'POST', token, timeoutMs, {
        title: input.title,
        description: input.body,
        source_branch: input.headRef,
        target_branch: input.baseRef,
      });
      return mapMr({ repository: input.repository, number: payload.iid }, payload);
    },

    async commentOnChangeRequest(input: CommentOnChangeRequestInput): Promise<{ readonly id: string; readonly url?: string }> {
      const token = await requireToken();
      const url = `${baseUrl}/projects/${projectPath(input.ref.repository)}/merge_requests/${input.ref.number}/notes`;
      const payload = await gitlabRequest<GitLabNotePayload>(url, 'POST', token, timeoutMs, {
        body: input.body,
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
      const payload = await gitlabRequest<GitLabNotePayload>(url, 'POST', token, timeoutMs, {
        body: input.body,
      });
      return Object.freeze({
        id: String(payload.id),
        headSha: mr.headSha,
      });
    },
  });
}
