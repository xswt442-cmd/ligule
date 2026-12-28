/**
 * Shared Task DAG store backed by SQLite atomic transactions with CAS revisions,
 * cycle detection, readiness projection, and write-scope overlap warnings.
 *
 * @experimental Introduced in v0.1.9; contract may evolve before v0.2.0.
 */
import { randomUUID } from 'node:crypto';
import { KernelError } from '../kernel/error.js';
import type { SqliteDatabase } from '../storage/sqlite.js';

export type TeamTaskStatus = 'pending' | 'in_progress' | 'completed' | 'deleted';

export interface WriteScopeWarning {
  readonly taskId: string;
  readonly otherTaskId: string;
  readonly scope: string;
  readonly otherScope: string;
}

export interface TeamTask {
  readonly id: string;
  readonly teamId: string;
  readonly revision: number;
  readonly subject: string;
  readonly description: string;
  readonly status: TeamTaskStatus;
  readonly ownerId: string | null;
  readonly ownerName: string | null;
  readonly blockedBy: readonly string[];
  readonly writeScopes: readonly string[];
  readonly ready: boolean;
  readonly writeScopeWarnings: readonly WriteScopeWarning[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface CreateTeamTaskInput {
  readonly teamId: string;
  readonly subject: string;
  readonly description?: string;
  readonly ownerId?: string | null;
  readonly ownerName?: string | null;
  readonly blockedBy?: readonly string[];
  readonly writeScopes?: readonly string[];
}

export interface UpdateTeamTaskInput {
  readonly id: string;
  readonly teamId: string;
  readonly expectedRevision: number;
  readonly subject?: string;
  readonly description?: string;
  readonly status?: TeamTaskStatus;
  readonly ownerId?: string | null;
  readonly ownerName?: string | null;
  readonly blockedBy?: readonly string[];
  readonly writeScopes?: readonly string[];
}

export interface TeamTaskStore {
  createTask(input: CreateTeamTaskInput): TeamTask;
  updateTask(input: UpdateTeamTaskInput): TeamTask;
  getTask(teamId: string, id: string): TeamTask;
  listTasks(teamId: string, options?: { readonly includeDeleted?: boolean }): readonly TeamTask[];
}

interface TeamTaskRow {
  readonly id: string;
  readonly team_id: string;
  readonly revision: number;
  readonly subject: string;
  readonly description: string;
  readonly status: TeamTaskStatus;
  readonly owner_id: string | null;
  readonly owner_name: string | null;
  readonly blocked_by_json: string;
  readonly write_scopes_json: string;
  readonly created_at: number;
  readonly updated_at: number;
}

const VALID_STATUSES = new Set<TeamTaskStatus>(['pending', 'in_progress', 'completed', 'deleted']);

function requireNonEmpty(value: string, code: string, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new KernelError(code, { detail: `${field} must be a non-empty string` });
  }
  return value.trim();
}

export function normalizeWriteScope(raw: string): string {
  if (typeof raw !== 'string') {
    throw new KernelError('team_task_scope_invalid', { detail: 'writeScope entry must be a string' });
  }
  const normalized = raw.trim().replaceAll('\\', '/').replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '');
  if (normalized === '' || normalized.startsWith('/') || /^[a-z]:/iu.test(normalized) || /[\u0000-\u001f\u007f]/u.test(normalized)) {
    throw new KernelError('team_task_scope_invalid', { detail: `invalid writeScope: ${raw}` });
  }
  const parts = normalized.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new KernelError('team_task_scope_invalid', { detail: `invalid writeScope: ${raw}` });
  }
  return parts.join('/');
}

function normalizeWriteScopes(scopes: readonly string[] | undefined): readonly string[] {
  if (scopes === undefined) return [];
  if (!Array.isArray(scopes)) {
    throw new KernelError('team_task_scope_invalid', { detail: 'writeScopes must be an array' });
  }
  return [...new Set(scopes.map(normalizeWriteScope))];
}

function normalizeBlockedBy(ids: readonly string[] | undefined): readonly string[] {
  if (ids === undefined) return [];
  if (!Array.isArray(ids)) {
    throw new KernelError('team_task_dependency_invalid', { detail: 'blockedBy must be an array' });
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    const trimmed = requireNonEmpty(id, 'team_task_dependency_invalid', 'blockedBy entry');
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      unique.push(trimmed);
    }
  }
  return unique;
}

function parseJsonStringArray(raw: string): string[] {
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new KernelError('team_task_row_corrupt', { detail: 'expected JSON array of strings' });
  }
  return parsed as string[];
}

function scopesOverlap(left: string, right: string): boolean {
  if (left === right) return true;
  return left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

function hasCycle(adjacency: ReadonlyMap<string, readonly string[]>, startId: string): boolean {
  const visiting = new Set<string>();
  const visited = new Set<string>();

  const dfs = (node: string): boolean => {
    if (visiting.has(node)) return true;
    if (visited.has(node)) return false;
    visiting.add(node);
    const deps = adjacency.get(node) ?? [];
    for (const dep of deps) {
      if (dfs(dep)) return true;
    }
    visiting.delete(node);
    visited.add(node);
    return false;
  };

  return dfs(startId);
}

function projectTasks(rows: readonly TeamTaskRow[], includeDeleted: boolean): readonly TeamTask[] {
  const byId = new Map<string, { row: TeamTaskRow; blockedBy: string[]; writeScopes: string[] }>();
  for (const row of rows) {
    byId.set(row.id, {
      row,
      blockedBy: parseJsonStringArray(row.blocked_by_json),
      writeScopes: parseJsonStringArray(row.write_scopes_json),
    });
  }

  const activeEntries = [...byId.values()].filter(
    (entry) => entry.row.status === 'pending' || entry.row.status === 'in_progress',
  );
  const warningsByTask = new Map<string, WriteScopeWarning[]>();
  for (let i = 0; i < activeEntries.length; i += 1) {
    const left = activeEntries[i]!;
    for (let j = i + 1; j < activeEntries.length; j += 1) {
      const right = activeEntries[j]!;
      for (const leftScope of left.writeScopes) {
        for (const rightScope of right.writeScopes) {
          if (scopesOverlap(leftScope, rightScope)) {
            const leftList = warningsByTask.get(left.row.id) ?? [];
            leftList.push(Object.freeze({
              taskId: left.row.id,
              otherTaskId: right.row.id,
              scope: leftScope,
              otherScope: rightScope,
            }));
            warningsByTask.set(left.row.id, leftList);

            const rightList = warningsByTask.get(right.row.id) ?? [];
            rightList.push(Object.freeze({
              taskId: right.row.id,
              otherTaskId: left.row.id,
              scope: rightScope,
              otherScope: leftScope,
            }));
            warningsByTask.set(right.row.id, rightList);
          }
        }
      }
    }
  }

  const results: TeamTask[] = [];
  for (const entry of byId.values()) {
    if (!includeDeleted && entry.row.status === 'deleted') continue;
    const ready = entry.row.status === 'pending'
      && entry.blockedBy.every((depId) => byId.get(depId)?.row.status === 'completed');
    results.push(Object.freeze({
      id: entry.row.id,
      teamId: entry.row.team_id,
      revision: entry.row.revision,
      subject: entry.row.subject,
      description: entry.row.description,
      status: entry.row.status,
      ownerId: entry.row.owner_id,
      ownerName: entry.row.owner_name,
      blockedBy: Object.freeze(entry.blockedBy),
      writeScopes: Object.freeze(entry.writeScopes),
      ready,
      writeScopeWarnings: Object.freeze(warningsByTask.get(entry.row.id) ?? []),
      createdAt: entry.row.created_at,
      updatedAt: entry.row.updated_at,
    }));
  }
  return results;
}

function projectSingleTask(rows: readonly TeamTaskRow[], targetId: string): TeamTask | undefined {
  const byId = new Map<string, { readonly row: TeamTaskRow; readonly blockedBy: string[]; readonly writeScopes: string[] }>();
  for (const row of rows) {
    byId.set(row.id, {
      row,
      blockedBy: parseJsonStringArray(row.blocked_by_json),
      writeScopes: parseJsonStringArray(row.write_scopes_json),
    });
  }
  const target = byId.get(targetId);
  if (target === undefined) return undefined;
  const warnings: WriteScopeWarning[] = [];
  const isActive = (status: TeamTaskRow['status']) => status === 'pending' || status === 'in_progress';
  if (isActive(target.row.status) && target.writeScopes.length > 0) {
    for (const peer of byId.values()) {
      if (peer.row.id === targetId || !isActive(peer.row.status) || peer.writeScopes.length === 0) continue;
      for (const scope of target.writeScopes) {
        for (const otherScope of peer.writeScopes) {
          if (scopesOverlap(scope, otherScope)) {
            warnings.push(Object.freeze({
              taskId: target.row.id,
              otherTaskId: peer.row.id,
              scope,
              otherScope,
            }));
          }
        }
      }
    }
  }
  const ready = target.row.status === 'pending'
    && target.blockedBy.every((depId) => byId.get(depId)?.row.status === 'completed');
  return Object.freeze({
    id: target.row.id,
    teamId: target.row.team_id,
    revision: target.row.revision,
    subject: target.row.subject,
    description: target.row.description,
    status: target.row.status,
    ownerId: target.row.owner_id,
    ownerName: target.row.owner_name,
    blockedBy: Object.freeze(target.blockedBy),
    writeScopes: Object.freeze(target.writeScopes),
    ready,
    writeScopeWarnings: Object.freeze(warnings),
    createdAt: target.row.created_at,
    updatedAt: target.row.updated_at,
  });
}

function loadTeamRows(tx: SqliteDatabase, teamId: string): TeamTaskRow[] {
  return tx
    .prepare('SELECT * FROM team_tasks WHERE team_id = ? ORDER BY created_at ASC, id ASC;')
    .all(teamId) as unknown as TeamTaskRow[];
}

function assertDependenciesExistAndAcyclic(
  tx: SqliteDatabase,
  teamId: string,
  taskId: string,
  blockedBy: readonly string[],
): void {
  const rows = loadTeamRows(tx, teamId);
  const byId = new Map<string, TeamTaskRow>();
  const adjacency = new Map<string, string[]>();
  for (const row of rows) {
    byId.set(row.id, row);
    if (row.status !== 'deleted') {
      adjacency.set(row.id, parseJsonStringArray(row.blocked_by_json));
    }
  }
  for (const depId of blockedBy) {
    if (depId === taskId) {
      throw new KernelError('team_task_cycle', { detail: `task ${taskId} cannot depend on itself` });
    }
    const dep = byId.get(depId);
    if (dep === undefined || dep.status === 'deleted') {
      throw new KernelError('team_task_dependency_not_found', { detail: `dependency ${depId} not found in team ${teamId}` });
    }
  }
  adjacency.set(taskId, [...blockedBy]);
  if (hasCycle(adjacency, taskId)) {
    throw new KernelError('team_task_cycle', { detail: `adding dependencies to ${taskId} introduces a cycle` });
  }
}

export function createTeamTaskStore(sqlite: SqliteDatabase): TeamTaskStore {
  return Object.freeze({
    createTask(input: CreateTeamTaskInput): TeamTask {
      const teamId = requireNonEmpty(input.teamId, 'team_task_invalid', 'teamId');
      const subject = requireNonEmpty(input.subject, 'team_task_invalid', 'subject');
      const description = typeof input.description === 'string' ? input.description : '';
      const blockedBy = normalizeBlockedBy(input.blockedBy);
      const writeScopes = normalizeWriteScopes(input.writeScopes);
      const id = `task-${randomUUID().slice(0, 12)}`;
      const now = Date.now();

      return sqlite.transaction((tx) => {
        if (blockedBy.length > 0) {
          assertDependenciesExistAndAcyclic(tx, teamId, id, blockedBy);
        }
        tx.prepare(`
          INSERT INTO team_tasks (
            id, team_id, revision, subject, description, status,
            owner_id, owner_name, blocked_by_json, write_scopes_json,
            created_at, updated_at
          ) VALUES (?, ?, 1, ?, ?, 'pending', ?, ?, ?, ?, ?, ?);
        `).run(
          id,
          teamId,
          subject,
          description,
          input.ownerId ?? null,
          input.ownerName ?? null,
          JSON.stringify(blockedBy),
          JSON.stringify(writeScopes),
          now,
          now,
        );
        const created = projectSingleTask(loadTeamRows(tx, teamId), id);
        if (created === undefined) {
          throw new KernelError('team_task_not_found', { detail: id });
        }
        return created;
      });
    },

    updateTask(input: UpdateTeamTaskInput): TeamTask {
      const teamId = requireNonEmpty(input.teamId, 'team_task_invalid', 'teamId');
      const id = requireNonEmpty(input.id, 'team_task_invalid', 'id');
      if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
        throw new KernelError('team_task_revision_invalid', { detail: 'expectedRevision must be a positive integer' });
      }
      if (input.status !== undefined && !VALID_STATUSES.has(input.status)) {
        throw new KernelError('team_task_status_invalid', { detail: `invalid status: ${String(input.status)}` });
      }

      return sqlite.transaction((tx) => {
        const existing = tx
          .prepare('SELECT * FROM team_tasks WHERE id = ? AND team_id = ?;')
          .get(id, teamId) as unknown as TeamTaskRow | undefined;
        if (existing === undefined) {
          throw new KernelError('team_task_not_found', { detail: id });
        }
        if (existing.revision !== input.expectedRevision) {
          throw new KernelError('team_task_conflict', {
            detail: `task ${id} revision mismatch: expected ${input.expectedRevision}, actual ${existing.revision}`,
          });
        }

        const nextSubject = input.subject !== undefined
          ? requireNonEmpty(input.subject, 'team_task_invalid', 'subject')
          : existing.subject;
        const nextDescription = input.description !== undefined ? input.description : existing.description;
        const nextStatus = input.status ?? existing.status;
        const nextOwnerId = input.ownerId !== undefined ? input.ownerId : existing.owner_id;
        const nextOwnerName = input.ownerName !== undefined ? input.ownerName : existing.owner_name;
        const nextBlockedBy = input.blockedBy !== undefined
          ? normalizeBlockedBy(input.blockedBy)
          : parseJsonStringArray(existing.blocked_by_json);
        const nextWriteScopes = input.writeScopes !== undefined
          ? normalizeWriteScopes(input.writeScopes)
          : parseJsonStringArray(existing.write_scopes_json);

        if (input.blockedBy !== undefined || (existing.status === 'deleted' && nextStatus !== 'deleted')) {
          assertDependenciesExistAndAcyclic(tx, teamId, id, nextBlockedBy);
        }

        const now = Date.now();
        const result = tx.prepare(`
          UPDATE team_tasks
          SET revision = revision + 1,
              subject = ?,
              description = ?,
              status = ?,
              owner_id = ?,
              owner_name = ?,
              blocked_by_json = ?,
              write_scopes_json = ?,
              updated_at = ?
          WHERE id = ? AND team_id = ? AND revision = ?;
        `).run(
          nextSubject,
          nextDescription,
          nextStatus,
          nextOwnerId,
          nextOwnerName,
          JSON.stringify(nextBlockedBy),
          JSON.stringify(nextWriteScopes),
          now,
          id,
          teamId,
          input.expectedRevision,
        );
        if (Number(result.changes) !== 1) {
          throw new KernelError('team_task_conflict', {
            detail: `task ${id} concurrent modification detected`,
          });
        }
        const updated = projectSingleTask(loadTeamRows(tx, teamId), id);
        if (updated === undefined) {
          throw new KernelError('team_task_not_found', { detail: id });
        }
        return updated;
      });
    },

    getTask(teamId: string, id: string): TeamTask {
      const normalizedTeam = requireNonEmpty(teamId, 'team_task_invalid', 'teamId');
      const normalizedId = requireNonEmpty(id, 'team_task_invalid', 'id');
      const task = projectSingleTask(loadTeamRows(sqlite, normalizedTeam), normalizedId);
      if (task === undefined) {
        throw new KernelError('team_task_not_found', { detail: normalizedId });
      }
      return task;
    },

    listTasks(teamId: string, options: { readonly includeDeleted?: boolean } = {}): readonly TeamTask[] {
      const normalizedTeam = requireNonEmpty(teamId, 'team_task_invalid', 'teamId');
      return projectTasks(loadTeamRows(sqlite, normalizedTeam), options.includeDeleted === true);
    },
  });
}
