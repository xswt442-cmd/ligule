/**
 * Model-facing Forge tools for reading and creating/commenting on PRs/MRs.
 * Write tools use `access: 'write'` so Kernel Policy/Approval gates every non-idempotent write.
 * Merge operations are intentionally not exposed.
 *
 * @experimental Introduced in v0.1.9; contract may evolve before v0.2.0.
 */
import type { Plugin } from '../kernel/assembly.js';
import type { Kernel } from '../kernel/kernel.js';
import { parseForgeUrl, type ForgeService } from '../forge/types.js';

export interface CreateForgeToolOptions {
  readonly forgeService: ForgeService;
}

export function createForgeTool(options: CreateForgeToolOptions): Plugin<Kernel> {
  const { forgeService } = options;

  return {
    name: 'ligule-forge',
    setup(kernel) {
      const disposers = [
        kernel.register({
          name: 'forge_read_pr',
          access: 'read',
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
            const parsed = parseForgeUrl(args.url);
            if (parsed.number === undefined) {
              throw new Error(`URL does not identify a PR/MR number: ${args.url}`);
            }
            return await forgeService.getChangeRequest({
              repository: parsed.repository,
              number: parsed.number,
            });
          },
        }),
        kernel.register({
          name: 'forge_list_review_threads',
          access: 'read',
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
            const parsed = parseForgeUrl(args.url);
            if (parsed.number === undefined) {
              throw new Error(`URL does not identify a PR/MR number: ${args.url}`);
            }
            const ref = { repository: parsed.repository, number: parsed.number };
            const pr = await forgeService.getChangeRequest(ref);
            const threads = await forgeService.listReviewThreads(ref);
            return { headSha: pr.headSha, threads };
          },
        }),
        kernel.register({
          name: 'forge_create_pr',
          access: 'write',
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
          access: 'write',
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
            const parsed = parseForgeUrl(args.url);
            if (parsed.number === undefined) {
              throw new Error(`URL does not identify a PR/MR number: ${args.url}`);
            }
            return await forgeService.commentOnChangeRequest({
              ref: { repository: parsed.repository, number: parsed.number },
              body: args.body,
            });
          },
        }),
        kernel.register({
          name: 'forge_reply_review',
          access: 'write',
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
            const parsed = parseForgeUrl(args.url);
            if (parsed.number === undefined) {
              throw new Error(`URL does not identify a PR/MR number: ${args.url}`);
            }
            return await forgeService.replyToReviewThread({
              ref: { repository: parsed.repository, number: parsed.number },
              threadId: args.threadId,
              expectedHeadSha: args.expectedHeadSha,
              body: args.body,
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
