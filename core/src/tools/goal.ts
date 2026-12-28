/**
 * Explicit tool allowing a model to declare completion of an active same-session goal.
 *
 * @experimental Introduced in v0.1.9; contract may evolve before v0.2.0.
 */
import type { Plugin } from '../kernel/assembly.js';
import type { Kernel } from '../kernel/kernel.js';

export interface CreateGoalCompleteToolOptions {
  readonly hasActiveGoal: () => boolean;
  readonly onGoalAchieved: (summary: string) => void;
}

export function createGoalCompletePlugin(options: CreateGoalCompleteToolOptions): Plugin<Kernel> {
  return {
    name: 'ligule-goal',
    setup(kernel) {
      return kernel.register({
        name: 'goal_complete',
        access: 'read',
        description: 'Mark the active same-session goal as achieved and ready for completion with a concise verification summary.',
        parameters: {
          type: 'object',
          properties: {
            summary: { type: 'string', minLength: 1, maxLength: 4_000 },
          },
          additionalProperties: false,
          required: ['summary'],
        },
        async run(args: { summary: string }) {
          if (!options.hasActiveGoal()) {
            return { marked: false, reason: 'no active goal in this session' };
          }
          options.onGoalAchieved(args.summary);
          return { marked: true, summary: args.summary };
        },
      });
    },
  };
}
