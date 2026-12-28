/**
 * Model-facing tools for Shared Task DAG and Agent Message Board.
 * Sender identity for messages is derived exclusively from trusted runtime context.
 *
 * @experimental Introduced in v0.1.9; contract may evolve before v0.2.0.
 */
import type { Plugin } from '../kernel/assembly.js';
import { KernelError } from '../kernel/error.js';
import { currentKernelExecutionContext } from '../kernel/execution-context.js';
import type { Kernel } from '../kernel/kernel.js';
import type { TeamMessageBoard } from '../team/messages.js';
import type { TeamTaskStatus, TeamTaskStore } from '../team/tasks.js';

export interface CreateTeamToolsOptions {
  readonly taskStore: TeamTaskStore;
  readonly messageBoard: TeamMessageBoard;
  readonly teamId: string;
  readonly sessionId?: string;
}

export function createTeamTools(options: CreateTeamToolsOptions): Plugin<Kernel> {
  const { taskStore, messageBoard, teamId, sessionId } = options;

  function trustedSenderSessionId(): string {
    const resolved = currentKernelExecutionContext()?.sessionId ?? sessionId;
    if (typeof resolved !== 'string' || resolved.trim() === '') {
      throw new KernelError('team_sender_identity_unavailable', {
        detail: 'cannot send a team message without a trusted execution session identity',
      });
    }
    return resolved;
  }

  return {
    name: 'ligule-team',
    setup(kernel) {
      const disposers = [
        kernel.register({
          name: 'team_task_create',
          access: 'write',
          description: 'Create a shared task node in the team task DAG with optional dependencies (blockedBy) and normalized writeScopes.',
          parameters: {
            type: 'object',
            properties: {
              subject: { type: 'string', minLength: 1, maxLength: 200 },
              description: { type: 'string', maxLength: 8_000 },
              ownerId: { type: 'string', minLength: 1, maxLength: 160 },
              ownerName: { type: 'string', minLength: 1, maxLength: 160 },
              blockedBy: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 160 } },
              writeScopes: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 400 } },
            },
            additionalProperties: false,
            required: ['subject'],
          },
          async run(args: {
            subject: string;
            description?: string;
            ownerId?: string;
            ownerName?: string;
            blockedBy?: string[];
            writeScopes?: string[];
          }) {
            return taskStore.createTask({
              teamId,
              subject: args.subject,
              ...(args.description === undefined ? {} : { description: args.description }),
              ...(args.ownerId === undefined ? {} : { ownerId: args.ownerId }),
              ...(args.ownerName === undefined ? {} : { ownerName: args.ownerName }),
              ...(args.blockedBy === undefined ? {} : { blockedBy: args.blockedBy }),
              ...(args.writeScopes === undefined ? {} : { writeScopes: args.writeScopes }),
            });
          },
        }),
        kernel.register({
          name: 'team_task_list',
          access: 'read',
          execution: 'parallel',
          description: 'List shared team tasks with computed ready flags and writeScope overlap warnings.',
          parameters: {
            type: 'object',
            properties: {
              includeDeleted: { type: 'boolean' },
            },
            additionalProperties: false,
          },
          async run(args: { includeDeleted?: boolean }) {
            return {
              teamId,
              tasks: taskStore.listTasks(teamId, { includeDeleted: args.includeDeleted === true }),
            };
          },
        }),
        kernel.register({
          name: 'team_task_update',
          access: 'write',
          description: 'Update, claim, release, complete, or delete a shared team task using CAS expectedRevision. Fails closed on revision conflict or dependency cycle.',
          parameters: {
            type: 'object',
            properties: {
              id: { type: 'string', minLength: 1, maxLength: 160 },
              expectedRevision: { type: 'integer', minimum: 1 },
              subject: { type: 'string', minLength: 1, maxLength: 200 },
              description: { type: 'string', maxLength: 8_000 },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'deleted'] },
              ownerId: { type: 'string', minLength: 1, maxLength: 160 },
              ownerName: { type: 'string', minLength: 1, maxLength: 160 },
              clearOwner: { type: 'boolean' },
              blockedBy: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 160 } },
              writeScopes: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 400 } },
            },
            additionalProperties: false,
            required: ['id', 'expectedRevision'],
          },
          async run(args: {
            id: string;
            expectedRevision: number;
            subject?: string;
            description?: string;
            status?: TeamTaskStatus;
            ownerId?: string;
            ownerName?: string;
            clearOwner?: boolean;
            blockedBy?: string[];
            writeScopes?: string[];
          }) {
            return taskStore.updateTask({
              teamId,
              id: args.id,
              expectedRevision: args.expectedRevision,
              ...(args.subject === undefined ? {} : { subject: args.subject }),
              ...(args.description === undefined ? {} : { description: args.description }),
              ...(args.status === undefined ? {} : { status: args.status }),
              ...(args.clearOwner === true
                ? { ownerId: null, ownerName: null }
                : {
                    ...(args.ownerId === undefined ? {} : { ownerId: args.ownerId }),
                    ...(args.ownerName === undefined ? {} : { ownerName: args.ownerName }),
                  }),
              ...(args.blockedBy === undefined ? {} : { blockedBy: args.blockedBy }),
              ...(args.writeScopes === undefined ? {} : { writeScopes: args.writeScopes }),
            });
          },
        }),
        kernel.register({
          name: 'team_message_send',
          access: 'write',
          description: 'Send a message to another session in the same team or broadcast to the team. Sender identity is always derived by the runtime.',
          parameters: {
            type: 'object',
            properties: {
              targetSessionId: { type: 'string', minLength: 1, maxLength: 160 },
              content: { type: 'string', minLength: 1, maxLength: 65_536 },
            },
            additionalProperties: false,
            required: ['content'],
          },
          async run(args: { targetSessionId?: string; content: string }) {
            return messageBoard.sendMessage(
              {
                teamId,
                ...(args.targetSessionId === undefined ? {} : { targetSessionId: args.targetSessionId }),
                content: args.content,
              },
              trustedSenderSessionId(),
            );
          },
        }),
        kernel.register({
          name: 'team_message_read',
          access: 'read',
          execution: 'parallel',
          description: 'Read messages addressed to the current session or broadcast within the same team.',
          parameters: {
            type: 'object',
            properties: {
              afterCreatedAt: { type: 'integer', minimum: 0 },
              afterId: { type: 'string', maxLength: 160 },
              limit: { type: 'integer', minimum: 1, maximum: 200 },
            },
            additionalProperties: false,
          },
          async run(args: { afterCreatedAt?: number; afterId?: string; limit?: number }) {
            return {
              teamId,
              recipientSessionId: trustedSenderSessionId(),
              messages: messageBoard.readMessages({
                teamId,
                recipientSessionId: trustedSenderSessionId(),
                ...(args.afterCreatedAt === undefined ? {} : { afterCreatedAt: args.afterCreatedAt }),
                ...(args.afterId === undefined ? {} : { afterId: args.afterId }),
                ...(args.limit === undefined ? {} : { limit: args.limit }),
              }),
            };
          },
        }),
      ];
      return () => {
        for (const dispose of disposers.reverse()) dispose();
      };
    },
  };
}
