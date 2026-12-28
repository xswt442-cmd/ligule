/**
 * Minimal GitHub REST v3 Forge provider.
 * Personal Access Tokens are read per request from env/resolver and sent only in Authorization headers.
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

async function githubRequest<T>(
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
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal,
    });
    if (!response.ok) {
      if (isWrite && response.status >= 500) {
        throw new KernelError('forge_write_uncertain', {
          detail: `GitHub write returned HTTP ${response.status}; verify remote state before retrying`,
        });
      }
      throw new KernelError('forge_http_error', {
        detail: `GitHub ${method} failed with HTTP ${response.status}`,
      });
    }
    return (await response.json()) as T;
  } catch (cause) {
    if (cause instanceof KernelError) throw cause;
    if (isWrite) {
      throw new KernelError('forge_write_uncertain', {
        cause,
        detail: 'GitHub write failed due to transport error or timeout; verify remote state before retrying',
      });
    }
    throw new KernelError('forge_request_failed', {
      cause,
      detail: 'GitHub read request failed',
    });
  } finally {
    clearTimeout(timer);
  }
}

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

  async function requireToken(): Promise<string> {
    const resolved = options.resolveToken !== undefined
      ? await options.resolveToken()
      : process.env[tokenEnv];
    if (typeof resolved !== 'string' || resolved.trim() === '') {
      throw new KernelError('forge_credential_missing', {
        detail: `missing GitHub Personal Access Token (env: ${tokenEnv})`,
      });
    }
    return resolved.trim();
  }

  return Object.freeze({
    forge: 'github' as const,
    host,

    async getChangeRequest(ref: ChangeRequestRef): Promise<ChangeRequest> {
      const token = await requireToken();
      const url = `${baseUrl}/repos/${encodeURIComponent(ref.repository.owner)}/${encodeURIComponent(ref.repository.name)}/pulls/${ref.number}`;
      const payload = await githubRequest<GitHubPrPayload>(url, 'GET', token, timeoutMs);
      return mapPr(ref, payload);
    },

    async listReviewThreads(ref: ChangeRequestRef): Promise<readonly ReviewThread[]> {
      const pr = await this.getChangeRequest(ref);
      const token = await requireToken();
      const url = `${baseUrl}/repos/${encodeURIComponent(ref.repository.owner)}/${encodeURIComponent(ref.repository.name)}/pulls/${ref.number}/comments`;
      const comments = await githubRequest<readonly GitHubCommentPayload[]>(url, 'GET', token, timeoutMs);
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
      const payload = await githubRequest<GitHubPrPayload>(url, 'POST', token, timeoutMs, {
        title: input.title,
        body: input.body,
        head: input.headRef,
        base: input.baseRef,
      });
      return mapPr({ repository: input.repository, number: payload.number }, payload);
    },

    async commentOnChangeRequest(input: CommentOnChangeRequestInput): Promise<{ readonly id: string; readonly url?: string }> {
      const token = await requireToken();
      const url = `${baseUrl}/repos/${encodeURIComponent(input.ref.repository.owner)}/${encodeURIComponent(input.ref.repository.name)}/issues/${input.ref.number}/comments`;
      const payload = await githubRequest<GitHubCommentPayload>(url, 'POST', token, timeoutMs, {
        body: input.body,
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
      const payload = await githubRequest<GitHubCommentPayload>(url, 'POST', token, timeoutMs, {
        body: input.body,
      });
      return Object.freeze({
        id: String(payload.id),
        headSha: pr.headSha,
      });
    },
  });
}
