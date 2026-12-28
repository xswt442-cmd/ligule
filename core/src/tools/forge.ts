/**
 * Model-facing Forge tools for reading and creating/commenting on PRs/MRs.
 * Every tool uses `access: 'network'` so `permission.network === 'disabled'` blocks outbound calls
 * and Kernel Policy gates writes. Merge operations are intentionally not exposed.
 *
 * @experimental Introduced in v0.1.9; contract may evolve before v0.2.0.
 */
import type { Plugin } from '../kernel/assembly.js';
import { KernelError } from '../kernel/error.js';
import type { Kernel } from '../kernel/kernel.js';
import { assertSafeForgeUrl, parseForgeUrl, type ForgeService } from '../forge/types.js';

export interface CreateForgeToolOptions {
  readonly forgeService: ForgeService;
}

function parseChangeRequestRef(rawUrl: string) {
  assertSafeForgeUrl(rawUrl);
  const parsed = parseForgeUrl(rawUrl);
  if (parsed.number === undefined) {
    throw new KernelError('forge_url_invalid', { detail: `URL does not identify a PR/MR number: ${rawUrl}` });
  }
  return { repository: parsed.repository, number: parsed.number };
}

export function createForgeTool(options: CreateForgeToolOptions): Plugin<Kernel> {
  const { forgeService } = options;

  return {
    name: 'ligule-forge',
    setup(kernel) {
      const disposers = [
        kernel.register({
          name: 'forge_read_pr',
          access: 'network',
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
          async run(args: { url: string }) {
            return await forgeService.getChangeRequest(parseChangeRequestRef(args.url));
          },
        }),
        kernel.register({
          name: 'forge_read_pr_diff',
          access: 'network',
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
          async run(args: { url: string }) {
            return await forgeService.getChangeRequestDiff(parseChangeRequestRef(args.url));
          },
        }),
        kernel.register({
          name: 'forge_list_review_threads',
          access: 'network',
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
          async run(args: { url: string }) {
            const threads = await forgeService.listReviewThreads(parseChangeRequestRef(args.url));
            return { headSha: threads[0]?.headSha ?? null, threads };
          },
        }),
        kernel.register({
          name: 'forge_create_pr',
          access: 'network',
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
          }) {
            assertSafeForgeUrl(args.repositoryUrl);
            const parsed = parseForgeUrl(args.repositoryUrl);
            return await forgeService.createChangeRequest({
              repository: parsed.repository,
              title: args.title,
              body: args.body,
              headRef: args.headRef,
              baseRef: args.baseRef,
            });
          },
        }),
        kernel.register({
          name: 'forge_comment_pr',
          access: 'network',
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
          async run(args: { url: string; body: string }) {
            return await forgeService.commentOnChangeRequest({
              ref: parseChangeRequestRef(args.url),
              body: args.body,
            });
          },
        }),
        kernel.register({
          name: 'forge_reply_review',
          access: 'network',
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
          async run(args: { url: string; threadId: string; expectedHeadSha: string; body: string }) {
            return await forgeService.replyToReviewThread({
              ref: parseChangeRequestRef(args.url),
              threadId: args.threadId,
              expectedHeadSha: args.expectedHeadSha,
              body: args.body,
            });
          },
        }),
        kernel.register({
          name: 'forge_resolve_review',
          access: 'network',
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
          async run(args: { url: string; threadId: string; expectedHeadSha: string; resolved: boolean }) {
            return await forgeService.resolveReviewThread({
              ref: parseChangeRequestRef(args.url),
              threadId: args.threadId,
              expectedHeadSha: args.expectedHeadSha,
              resolved: args.resolved,
            });
          },
        }),
      ];
      return () => {
        for (const dispose of disposers.reverse()) dispose();
      };
    },
  };
}
