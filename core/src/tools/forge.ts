/**
 * Model-facing Forge tools for reading and creating/commenting on PRs/MRs.
 * Every tool uses `access: 'network'` with `targetArgument` so Kernel resolves the target once
 * and enforces network permission/policy. Write tools additionally deny `read-only` sessions
 * in preflight and require explicit manual approval (`manualApprovalRequired: true`).
 * Merge operations are intentionally not exposed.
 *
 * @experimental Introduced in v0.1.9; contract may evolve before v0.2.0.
 */
import type { Plugin } from '../kernel/assembly.js';
import { KernelError } from '../kernel/error.js';
import type { Kernel, ToolContext } from '../kernel/kernel.js';
import { assertSafeForgeUrl, parseForgeUrl, type ForgeCallOptions, type ForgeService } from '../forge/types.js';

export interface CreateForgeToolOptions {
  readonly forgeService: ForgeService;
}

const WRITE_APPROVAL_REASON = 'Forge write operations modify remote repositories and cannot be auto-approved or retried.';

function parseChangeRequestRef(rawUrl: string) {
  assertSafeForgeUrl(rawUrl);
  const parsed = parseForgeUrl(rawUrl);
  if (parsed.number === undefined) {
    throw new KernelError('forge_url_invalid', { detail: `URL does not identify a PR/MR number: ${rawUrl}` });
  }
  return { repository: parsed.repository, number: parsed.number };
}

function callOptionsOf(context: ToolContext): ForgeCallOptions {
  return {
    ...(context.signal === undefined ? {} : { signal: context.signal }),
    ...(context.target === undefined ? {} : { target: context.target }),
  };
}

function denyReadOnlyPreflight(_args: unknown, context: ToolContext): void {
  if (context.permission?.profile === 'read-only') {
    throw new KernelError('permission_read_only', {
      detail: 'Forge write operations are not permitted in a read-only session',
    });
  }
}

export function createForgeTool(options: CreateForgeToolOptions): Plugin<Kernel> {
  const { forgeService } = options;
  const resolveApiTarget = (args: { url?: string; repositoryUrl?: string }): string | undefined => {
    const raw = typeof args.url === 'string' ? args.url : args.repositoryUrl;
    if (typeof raw !== 'string') return undefined;
    assertSafeForgeUrl(raw);
    const { repository } = parseForgeUrl(raw);
    return forgeService.resolveProvider(repository.host).apiBaseUrl;
  };

  return {
    name: 'ligule-forge',
    setup(kernel) {
      const disposers = [
        kernel.register({
          name: 'forge_read_pr',
          access: 'network',
          readOnly: true,
          networkTargetOf: resolveApiTarget,
          execution: 'parallel',
          description: 'Read a GitHub PR or GitLab MR by its HTTPS URL.',
          parameters: {
            type: 'object',
            properties: {
              url: { type: 'string', minLength: 1, maxLength: 1024 },
            },
            additionalProperties: false,
            required: ['url'],
          },
          async run(args: { url: string }, context) {
            return await forgeService.getChangeRequest(parseChangeRequestRef(args.url), callOptionsOf(context));
          },
        }),
        kernel.register({
          name: 'forge_read_pr_diff',
          access: 'network',
          readOnly: true,
          networkTargetOf: resolveApiTarget,
          execution: 'parallel',
          description: 'Read the unified diff and current headSha of a GitHub PR or GitLab MR.',
          parameters: {
            type: 'object',
            properties: {
              url: { type: 'string', minLength: 1, maxLength: 1024 },
            },
            additionalProperties: false,
            required: ['url'],
          },
          async run(args: { url: string }, context) {
            return await forgeService.getChangeRequestDiff(parseChangeRequestRef(args.url), callOptionsOf(context));
          },
        }),
        kernel.register({
          name: 'forge_list_review_threads',
          access: 'network',
          readOnly: true,
          networkTargetOf: resolveApiTarget,
          execution: 'parallel',
          description: 'List review threads and current headSha for a GitHub PR or GitLab MR.',
          parameters: {
            type: 'object',
            properties: {
              url: { type: 'string', minLength: 1, maxLength: 1024 },
            },
            additionalProperties: false,
            required: ['url'],
          },
          async run(args: { url: string }, context) {
            const threads = await forgeService.listReviewThreads(parseChangeRequestRef(args.url), callOptionsOf(context));
            return { headSha: threads[0]?.headSha ?? null, threads };
          },
        }),
        kernel.register({
          name: 'forge_create_pr',
          access: 'network',
          networkTargetOf: resolveApiTarget,
          manualApprovalRequired: true,
          manualApprovalReason: WRITE_APPROVAL_REASON,
          preflight: denyReadOnlyPreflight,
          description: 'Create a new PR/MR on GitHub or GitLab (requires approval; never auto-retries or merges).',
          parameters: {
            type: 'object',
            properties: {
              repositoryUrl: { type: 'string', minLength: 1, maxLength: 1024 },
              title: { type: 'string', minLength: 1, maxLength: 256 },
              body: { type: 'string', maxLength: 65_536 },
              headRef: { type: 'string', minLength: 1, maxLength: 256 },
              baseRef: { type: 'string', minLength: 1, maxLength: 256 },
            },
            additionalProperties: false,
            required: ['repositoryUrl', 'title', 'body', 'headRef', 'baseRef'],
          },
          async run(args: {
            repositoryUrl: string;
            title: string;
            body: string;
            headRef: string;
            baseRef: string;
          }, context) {
            assertSafeForgeUrl(args.repositoryUrl);
            const parsed = parseForgeUrl(args.repositoryUrl);
            return await forgeService.createChangeRequest({
              repository: parsed.repository,
              title: args.title,
              body: args.body,
              headRef: args.headRef,
              baseRef: args.baseRef,
            }, callOptionsOf(context));
          },
        }),
        kernel.register({
          name: 'forge_comment_pr',
          access: 'network',
          networkTargetOf: resolveApiTarget,
          manualApprovalRequired: true,
          manualApprovalReason: WRITE_APPROVAL_REASON,
          preflight: denyReadOnlyPreflight,
          description: 'Post a top-level comment on a GitHub PR or GitLab MR (requires approval; never auto-retries).',
          parameters: {
            type: 'object',
            properties: {
              url: { type: 'string', minLength: 1, maxLength: 1024 },
              body: { type: 'string', minLength: 1, maxLength: 65_536 },
            },
            additionalProperties: false,
            required: ['url', 'body'],
          },
          async run(args: { url: string; body: string }, context) {
            return await forgeService.commentOnChangeRequest({
              ref: parseChangeRequestRef(args.url),
              body: args.body,
            }, callOptionsOf(context));
          },
        }),
        kernel.register({
          name: 'forge_reply_review',
          access: 'network',
          networkTargetOf: resolveApiTarget,
          manualApprovalRequired: true,
          manualApprovalReason: WRITE_APPROVAL_REASON,
          preflight: denyReadOnlyPreflight,
          description: 'Reply to a review thread after verifying expectedHeadSha (requires approval; never auto-retries).',
          parameters: {
            type: 'object',
            properties: {
              url: { type: 'string', minLength: 1, maxLength: 1024 },
              threadId: { type: 'string', minLength: 1, maxLength: 256 },
              expectedHeadSha: { type: 'string', minLength: 1, maxLength: 128 },
              body: { type: 'string', minLength: 1, maxLength: 65_536 },
            },
            additionalProperties: false,
            required: ['url', 'threadId', 'expectedHeadSha', 'body'],
          },
          async run(args: { url: string; threadId: string; expectedHeadSha: string; body: string }, context) {
            return await forgeService.replyToReviewThread({
              ref: parseChangeRequestRef(args.url),
              threadId: args.threadId,
              expectedHeadSha: args.expectedHeadSha,
              body: args.body,
            }, callOptionsOf(context));
          },
        }),
        kernel.register({
          name: 'forge_resolve_review',
          access: 'network',
          networkTargetOf: resolveApiTarget,
          manualApprovalRequired: true,
          manualApprovalReason: WRITE_APPROVAL_REASON,
          preflight: denyReadOnlyPreflight,
          description: 'Resolve or unresolve a review thread after verifying expectedHeadSha (requires approval; never auto-retries).',
          parameters: {
            type: 'object',
            properties: {
              url: { type: 'string', minLength: 1, maxLength: 1024 },
              threadId: { type: 'string', minLength: 1, maxLength: 256 },
              expectedHeadSha: { type: 'string', minLength: 1, maxLength: 128 },
              resolved: { type: 'boolean' },
            },
            additionalProperties: false,
            required: ['url', 'threadId', 'expectedHeadSha', 'resolved'],
          },
          async run(args: { url: string; threadId: string; expectedHeadSha: string; resolved: boolean }, context) {
            return await forgeService.resolveReviewThread({
              ref: parseChangeRequestRef(args.url),
              threadId: args.threadId,
              expectedHeadSha: args.expectedHeadSha,
              resolved: args.resolved,
            }, callOptionsOf(context));
          },
        }),
      ];
      return () => {
        for (const dispose of disposers.reverse()) dispose();
      };
    },
  };
}
