/**
 * Agent Message Board backed by SQLite with unforgeable runtime-derived sender identity.
 *
 * @experimental Introduced in v0.1.9; contract may evolve before v0.2.0.
 */
import { randomUUID } from 'node:crypto';
import { KernelError } from '../kernel/error.js';
import type { SqliteDatabase } from '../storage/sqlite.js';

export interface TeamMessage {
  readonly id: string;
  readonly teamId: string;
  readonly senderSessionId: string;
  readonly targetSessionId: string | null;
  readonly content: string;
  readonly createdAt: number;
}

export interface SendTeamMessageInput {
  readonly teamId: string;
  readonly targetSessionId?: string | null;
  readonly content: string;
}

export interface ReadTeamMessagesInput {
  readonly teamId: string;
  readonly recipientSessionId: string;
  readonly afterCreatedAt?: number;
  readonly afterId?: string;
  readonly limit?: number;
}

export interface TeamMessageBoard {
  /**
   * Persist a message whose sender identity is supplied exclusively by trusted runtime context.
   */
  sendMessage(input: SendTeamMessageInput, trustedSenderSessionId: string): TeamMessage;
  readMessages(input: ReadTeamMessagesInput): readonly TeamMessage[];
}

export interface CreateTeamMessageBoardOptions {
  readonly isMember?: (teamId: string, sessionId: string) => boolean;
}

interface TeamMessageRow {
  readonly id: string;
  readonly team_id: string;
  readonly sender_session_id: string;
  readonly target_session_id: string | null;
  readonly content: string;
  readonly created_at: number;
}

const MAX_MESSAGE_BYTES = 64 * 1024;
const DEFAULT_READ_LIMIT = 50;
const MAX_READ_LIMIT = 200;

function defaultIsMember(teamId: string, sessionId: string): boolean {
  return sessionId === teamId || sessionId.startsWith(`${teamId}.sub-`);
}

function rowToMessage(row: TeamMessageRow): TeamMessage {
  return Object.freeze({
    id: row.id,
    teamId: row.team_id,
    senderSessionId: row.sender_session_id,
    targetSessionId: row.target_session_id,
    content: row.content,
    createdAt: row.created_at,
  });
}

function requireNonEmpty(value: string, code: string, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new KernelError(code, { detail: `${field} must be a non-empty string` });
  }
  return value.trim();
}

export function createTeamMessageBoard(
  sqlite: SqliteDatabase,
  options: CreateTeamMessageBoardOptions = {},
): TeamMessageBoard {
  const isMember = options.isMember ?? defaultIsMember;
  let lastCreatedAt = 0;

  function assertMember(teamId: string, sessionId: string, role: string): void {
    if (!isMember(teamId, sessionId)) {
      throw new KernelError('team_message_cross_team', {
        detail: `${role} session ${sessionId} does not belong to team ${teamId}`,
      });
    }
  }

  return Object.freeze({
    sendMessage(input: SendTeamMessageInput, trustedSenderSessionId: string): TeamMessage {
      const teamId = requireNonEmpty(input.teamId, 'team_message_invalid', 'teamId');
      const senderSessionId = requireNonEmpty(trustedSenderSessionId, 'team_message_sender_missing', 'senderSessionId');
      const content = requireNonEmpty(input.content, 'team_message_invalid', 'content');
      if (Buffer.byteLength(content, 'utf8') > MAX_MESSAGE_BYTES) {
        throw new KernelError('team_message_too_large', { detail: `message exceeds ${MAX_MESSAGE_BYTES} bytes` });
      }
      const targetSessionId = input.targetSessionId === undefined || input.targetSessionId === null
        ? null
        : requireNonEmpty(input.targetSessionId, 'team_message_invalid', 'targetSessionId');

      assertMember(teamId, senderSessionId, 'sender');
      if (targetSessionId !== null) {
        assertMember(teamId, targetSessionId, 'target');
      }

      const id = `msg-${randomUUID().slice(0, 12)}`;
      const row = sqlite.prepare('SELECT MAX(created_at) AS maxCreatedAt FROM team_messages WHERE team_id = ?;').get(teamId) as { maxCreatedAt?: number | null } | undefined;
      const maxExisting = typeof row?.maxCreatedAt === 'number' ? row.maxCreatedAt : 0;
      const createdAt = Math.max(Date.now(), lastCreatedAt + 1, maxExisting + 1);
      lastCreatedAt = createdAt;
      sqlite.prepare(`
        INSERT INTO team_messages (
          id, team_id, sender_session_id, target_session_id, content, created_at
        ) VALUES (?, ?, ?, ?, ?, ?);
      `).run(id, teamId, senderSessionId, targetSessionId, content, createdAt);

      return Object.freeze({
        id,
        teamId,
        senderSessionId,
        targetSessionId,
        content,
        createdAt,
      });
    },

    readMessages(input: ReadTeamMessagesInput): readonly TeamMessage[] {
      const teamId = requireNonEmpty(input.teamId, 'team_message_invalid', 'teamId');
      const recipientSessionId = requireNonEmpty(input.recipientSessionId, 'team_message_invalid', 'recipientSessionId');
      assertMember(teamId, recipientSessionId, 'recipient');

      const limit = input.limit ?? DEFAULT_READ_LIMIT;
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_READ_LIMIT) {
        throw new KernelError('team_message_limit_invalid', { detail: `limit must be between 1 and ${MAX_READ_LIMIT}` });
      }

      const afterCreatedAt = input.afterCreatedAt ?? 0;
      const afterId = input.afterId ?? '';
      const rows = sqlite.prepare(`
        SELECT * FROM team_messages
        WHERE team_id = ?
          AND (target_session_id IS NULL OR target_session_id = ?)
          AND (created_at > ? OR (created_at = ? AND id > ?))
        ORDER BY created_at ASC, id ASC
        LIMIT ?;
      `).all(teamId, recipientSessionId, afterCreatedAt, afterCreatedAt, afterId, limit) as unknown as TeamMessageRow[];

      return rows.map(rowToMessage);
    },
  });
}
