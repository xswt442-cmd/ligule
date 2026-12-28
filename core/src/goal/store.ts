/**
 * Persistent same-session Goal state machine backed by SQLite with CAS revisions.
 *
 * @experimental Introduced in v0.1.9; contract may evolve before v0.2.0.
 */
import { randomUUID } from 'node:crypto';
import { KernelError } from '../kernel/error.js';
import type { SqliteDatabase } from '../storage/sqlite.js';

export type GoalPhase = 'active' | 'paused' | 'blocked' | 'complete';

export const DEFAULT_MAX_GOAL_ROUNDS = 10;
export const MAX_ALLOWED_GOAL_ROUNDS = 50;

const BLOCKED_CODE_PATTERN = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/u;

export interface GoalRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly revision: number;
  readonly objective: string;
  readonly phase: GoalPhase;
  readonly blockedCode: string | null;
  readonly blockedMessage: string | null;
  readonly roundsStarted: number;
  readonly maxGoalRounds: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SetGoalInput {
  readonly sessionId: string;
  readonly objective: string;
  readonly maxGoalRounds?: number;
}

export interface UpdateGoalInput {
  readonly id: string;
  readonly sessionId: string;
  readonly expectedRevision: number;
  readonly phase?: GoalPhase;
  readonly blockedCode?: string | null;
  readonly blockedMessage?: string | null;
  readonly roundsStarted?: number;
}

export interface GoalStore {
  setGoal(input: SetGoalInput): GoalRecord;
  getGoal(sessionId: string): GoalRecord | null;
  updateGoal(input: UpdateGoalInput): GoalRecord;
  pauseGoal(sessionId: string, expectedRevision?: number): GoalRecord;
  resumeGoal(sessionId: string, expectedRevision?: number): GoalRecord;
  clearGoal(sessionId: string): boolean;
  incrementRound(id: string, sessionId: string, expectedRevision: number): GoalRecord;
}

interface GoalRow {
  readonly id: string;
  readonly session_id: string;
  readonly revision: number;
  readonly objective: string;
  readonly phase: GoalPhase;
  readonly blocked_code: string | null;
  readonly blocked_message: string | null;
  readonly rounds_started: number;
  readonly max_goal_rounds: number;
  readonly created_at: number;
  readonly updated_at: number;
}

const VALID_PHASES = new Set<GoalPhase>(['active', 'paused', 'blocked', 'complete']);

function rowToRecord(row: GoalRow): GoalRecord {
  return Object.freeze({
    id: row.id,
    sessionId: row.session_id,
    revision: row.revision,
    objective: row.objective,
    phase: row.phase,
    blockedCode: row.blocked_code,
    blockedMessage: row.blocked_message,
    roundsStarted: row.rounds_started,
    maxGoalRounds: row.max_goal_rounds,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function requireNonEmpty(value: string, code: string, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new KernelError(code, { detail: `${field} must be a non-empty string` });
  }
  return value.trim();
}

function validateMaxRounds(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_GOAL_ROUNDS;
  if (!Number.isInteger(value) || value < 1 || value > MAX_ALLOWED_GOAL_ROUNDS) {
    throw new KernelError('goal_max_rounds_invalid', {
      detail: `maxGoalRounds must be an integer between 1 and ${MAX_ALLOWED_GOAL_ROUNDS}`,
    });
  }
  return value;
}

function validateBlocked(
  phase: GoalPhase,
  blockedCode: string | null,
  blockedMessage: string | null,
): void {
  if (phase !== 'blocked') return;
  if (typeof blockedCode !== 'string' || !BLOCKED_CODE_PATTERN.test(blockedCode)) {
    throw new KernelError('goal_blocked_code_invalid', {
      detail: `blocked phase requires a lower-kebab/snake blockedCode, received ${String(blockedCode)}`,
    });
  }
  if (typeof blockedMessage !== 'string' || blockedMessage.trim() === '') {
    throw new KernelError('goal_blocked_message_required', {
      detail: 'blocked phase requires a non-empty blockedMessage',
    });
  }
}

export function createGoalStore(sqlite: SqliteDatabase): GoalStore {
  function selectLatest(tx: SqliteDatabase, sessionId: string): GoalRow | undefined {
    return tx
      .prepare('SELECT * FROM goals WHERE session_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1;')
      .get(sessionId) as unknown as GoalRow | undefined;
  }

  return Object.freeze({
    setGoal(input: SetGoalInput): GoalRecord {
      const sessionId = requireNonEmpty(input.sessionId, 'goal_invalid', 'sessionId');
      const objective = requireNonEmpty(input.objective, 'goal_invalid', 'objective');
      const maxGoalRounds = validateMaxRounds(input.maxGoalRounds);
      const now = Date.now();

      return sqlite.transaction((tx) => {
        const existing = selectLatest(tx, sessionId);
        if (existing !== undefined) {
          tx.prepare(`
            UPDATE goals
            SET revision = revision + 1,
                objective = ?,
                phase = 'active',
                blocked_code = NULL,
                blocked_message = NULL,
                rounds_started = 0,
                max_goal_rounds = ?,
                updated_at = ?
            WHERE id = ? AND session_id = ?;
          `).run(objective, maxGoalRounds, now, existing.id, sessionId);
          const updated = tx.prepare('SELECT * FROM goals WHERE id = ?;').get(existing.id) as unknown as GoalRow;
          return rowToRecord(updated);
        }
        const id = `goal-${randomUUID().slice(0, 12)}`;
        tx.prepare(`
          INSERT INTO goals (
            id, session_id, revision, objective, phase,
            blocked_code, blocked_message, rounds_started, max_goal_rounds,
            created_at, updated_at
          ) VALUES (?, ?, 1, ?, 'active', NULL, NULL, 0, ?, ?, ?);
        `).run(id, sessionId, objective, maxGoalRounds, now, now);
        const created = tx.prepare('SELECT * FROM goals WHERE id = ?;').get(id) as unknown as GoalRow;
        return rowToRecord(created);
      });
    },

    getGoal(sessionId: string): GoalRecord | null {
      const normalized = requireNonEmpty(sessionId, 'goal_invalid', 'sessionId');
      const row = selectLatest(sqlite, normalized);
      return row === undefined ? null : rowToRecord(row);
    },

    updateGoal(input: UpdateGoalInput): GoalRecord {
      const sessionId = requireNonEmpty(input.sessionId, 'goal_invalid', 'sessionId');
      const id = requireNonEmpty(input.id, 'goal_invalid', 'id');
      if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
        throw new KernelError('goal_revision_invalid', { detail: 'expectedRevision must be a positive integer' });
      }
      if (input.phase !== undefined && !VALID_PHASES.has(input.phase)) {
        throw new KernelError('goal_phase_invalid', { detail: `invalid phase: ${String(input.phase)}` });
      }

      return sqlite.transaction((tx) => {
        const existing = tx
          .prepare('SELECT * FROM goals WHERE id = ? AND session_id = ?;')
          .get(id, sessionId) as unknown as GoalRow | undefined;
        if (existing === undefined) {
          throw new KernelError('goal_not_found', { detail: id });
        }
        if (existing.revision !== input.expectedRevision) {
          throw new KernelError('goal_conflict', {
            detail: `goal ${id} revision mismatch: expected ${input.expectedRevision}, actual ${existing.revision}`,
          });
        }
        const nextPhase = input.phase ?? existing.phase;
        const nextBlockedCode = nextPhase === 'blocked'
          ? (input.blockedCode !== undefined ? input.blockedCode : existing.blocked_code)
          : null;
        const nextBlockedMessage = nextPhase === 'blocked'
          ? (input.blockedMessage !== undefined ? input.blockedMessage : existing.blocked_message)
          : null;
        validateBlocked(nextPhase, nextBlockedCode, nextBlockedMessage);

        const nextRounds = input.roundsStarted !== undefined ? input.roundsStarted : existing.rounds_started;
        if (!Number.isInteger(nextRounds) || nextRounds < 0) {
          throw new KernelError('goal_rounds_invalid', { detail: 'roundsStarted must be a non-negative integer' });
        }

        const now = Date.now();
        const result = tx.prepare(`
          UPDATE goals
          SET revision = revision + 1,
              phase = ?,
              blocked_code = ?,
              blocked_message = ?,
              rounds_started = ?,
              updated_at = ?
          WHERE id = ? AND session_id = ? AND revision = ?;
        `).run(nextPhase, nextBlockedCode, nextBlockedMessage, nextRounds, now, id, sessionId, input.expectedRevision);
        if (Number(result.changes) !== 1) {
          throw new KernelError('goal_conflict', { detail: `goal ${id} concurrent update detected` });
        }
        const updated = tx.prepare('SELECT * FROM goals WHERE id = ?;').get(id) as unknown as GoalRow;
        return rowToRecord(updated);
      });
    },

    pauseGoal(sessionId: string, expectedRevision?: number): GoalRecord {
      const normalized = requireNonEmpty(sessionId, 'goal_invalid', 'sessionId');
      const existing = selectLatest(sqlite, normalized);
      if (existing === undefined) {
        throw new KernelError('goal_not_found', { detail: normalized });
      }
      return this.updateGoal({
        id: existing.id,
        sessionId: normalized,
        expectedRevision: expectedRevision ?? existing.revision,
        phase: 'paused',
      });
    },

    resumeGoal(sessionId: string, expectedRevision?: number): GoalRecord {
      const normalized = requireNonEmpty(sessionId, 'goal_invalid', 'sessionId');
      const existing = selectLatest(sqlite, normalized);
      if (existing === undefined) {
        throw new KernelError('goal_not_found', { detail: normalized });
      }
      if (existing.phase === 'complete') {
        throw new KernelError('goal_already_complete', { detail: existing.id });
      }
      return this.updateGoal({
        id: existing.id,
        sessionId: normalized,
        expectedRevision: expectedRevision ?? existing.revision,
        phase: 'active',
        blockedCode: null,
        blockedMessage: null,
      });
    },

    clearGoal(sessionId: string): boolean {
      const normalized = requireNonEmpty(sessionId, 'goal_invalid', 'sessionId');
      const result = sqlite.prepare('DELETE FROM goals WHERE session_id = ?;').run(normalized);
      return Number(result.changes) > 0;
    },

    incrementRound(id: string, sessionId: string, expectedRevision: number): GoalRecord {
      const existing = sqlite
        .prepare('SELECT * FROM goals WHERE id = ? AND session_id = ?;')
        .get(id, sessionId) as unknown as GoalRow | undefined;
      if (existing === undefined) {
        throw new KernelError('goal_not_found', { detail: id });
      }
      return this.updateGoal({
        id,
        sessionId,
        expectedRevision,
        roundsStarted: existing.rounds_started + 1,
      });
    },
  });
}
