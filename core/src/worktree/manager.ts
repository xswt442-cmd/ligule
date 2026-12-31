/**
 * Native Git Worktree isolation manager backed by SQLite state storage.
 *
 * @experimental Introduced in v0.1.9; contract may evolve before v0.2.0.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  effectiveGitConfigNames,
  GIT_EXECUTABLE,
  hasExecutableGitFilterKey,
  runBoundedGit,
  sameFsPath,
} from '../capability/git-safety.js';
import { dataRoot } from '../data-root.js';
import { KernelError } from '../kernel/error.js';
import { workspaceIdentity as computeWorkspaceIdentity } from '../kernel/workspace.js';
import type { SqliteDatabase } from '../storage/sqlite.js';

const WORKTREE_GIT_TIMEOUT_MS = 15_000;
const MAX_BRANCH_LENGTH = 200;
const MAX_REF_LENGTH = 200;
const INVALID_BRANCH_PATTERN = /[\u0000-\u0020\u007f~^:?*[\\\]]/u;

export type WorktreeRecordStatus = 'active' | 'removed';

export interface WorktreeRecord {
  readonly id: string;
  readonly workspaceIdentity: string;
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly baseRef: string | null;
  readonly ownerSessionId: string | null;
  readonly status: WorktreeRecordStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface CreateWorktreeInput {
  readonly repoRoot: string;
  readonly branch: string;
  readonly baseRef?: string;
  readonly ownerSessionId?: string;
}

export interface WorktreeStatus {
  readonly record: WorktreeRecord;
  readonly exists: boolean;
  readonly dirty: boolean;
  readonly changedFiles: readonly string[];
}

export interface RemoveWorktreeOptions {
  readonly force?: boolean;
  /** Must be true when `force` is requested against a dirty worktree (enforced by approval/trusted UI). */
  readonly approvedForce?: boolean;
}

export interface WorktreeService {
  createWorktree(input: CreateWorktreeInput): Promise<WorktreeRecord>;
  listWorktrees(workspaceIdentity?: string): readonly WorktreeRecord[];
  getWorktreeStatus(id: string): Promise<WorktreeStatus>;
  removeWorktree(id: string, options?: RemoveWorktreeOptions): Promise<WorktreeRecord>;
}

export interface CreateWorktreeServiceOptions {
  readonly sqlite?: SqliteDatabase;
  readonly rootDir?: string;
}

interface WorktreeRow {
  readonly id: string;
  readonly workspace_identity: string;
  readonly repo_root: string;
  readonly worktree_path: string;
  readonly branch: string;
  readonly base_ref: string | null;
  readonly owner_session_id: string | null;
  readonly status: WorktreeRecordStatus;
  readonly created_at: number;
  readonly updated_at: number;
}

function rowToRecord(row: WorktreeRow): WorktreeRecord {
  return Object.freeze({
    id: row.id,
    workspaceIdentity: row.workspace_identity,
    repoRoot: row.repo_root,
    worktreePath: row.worktree_path,
    branch: row.branch,
    baseRef: row.base_ref,
    ownerSessionId: row.owner_session_id,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function workspaceHash(identity: string): string {
  return createHash('sha256').update(identity).digest('hex').slice(0, 16);
}

export function validateBranchName(branch: string): string {
  if (typeof branch !== 'string' || branch.length === 0 || branch.length > MAX_BRANCH_LENGTH) {
    throw new KernelError('worktree_branch_invalid', { detail: 'branch name must be a non-empty string within 200 characters' });
  }
  if (branch.startsWith('-') || branch.startsWith('/') || branch.endsWith('/') || branch.endsWith('.')) {
    throw new KernelError('worktree_branch_invalid', { detail: `invalid branch name: ${branch}` });
  }
  if (branch.includes('..') || branch.includes('//') || branch.includes('@{') || branch.endsWith('.lock')) {
    throw new KernelError('worktree_branch_invalid', { detail: `invalid branch name: ${branch}` });
  }
  if (INVALID_BRANCH_PATTERN.test(branch)) {
    throw new KernelError('worktree_branch_invalid', { detail: `invalid branch name: ${branch}` });
  }
  const parts = branch.split('/');
  if (parts.some((part) => part === '' || part === '.' || part.startsWith('.') || part.endsWith('.lock'))) {
    throw new KernelError('worktree_branch_invalid', { detail: `invalid branch name: ${branch}` });
  }
  return branch;
}

function validateBaseRef(baseRef: string | undefined): string | undefined {
  if (baseRef === undefined) return undefined;
  if (typeof baseRef !== 'string' || baseRef.length === 0 || baseRef.length > MAX_REF_LENGTH) {
    throw new KernelError('worktree_base_ref_invalid', { detail: 'baseRef must be a non-empty string within 200 characters' });
  }
  if (baseRef.startsWith('-') || /[\u0000-\u0020\u007f]/u.test(baseRef)) {
    throw new KernelError('worktree_base_ref_invalid', { detail: `invalid baseRef: ${baseRef}` });
  }
  return baseRef;
}

function normalizeExistingPath(value: string, errorCode: string): string {
  try {
    return realpathSync.native(value);
  } catch (cause) {
    throw new KernelError(errorCode, { cause, detail: value });
  }
}

async function assertSafeGitRepository(repoRoot: string): Promise<{ readonly topLevel: string; readonly configSnapshot: Buffer }> {
  if (GIT_EXECUTABLE === undefined) {
    throw new KernelError('worktree_git_unavailable', { detail: 'git executable was not found in PATH' });
  }
  const normalizedRoot = normalizeExistingPath(repoRoot, 'worktree_repo_not_found');
  const top = await runBoundedGit(['rev-parse', '--show-toplevel'], normalizedRoot, { maxOutputBytes: 16 * 1024 });
  if (top.kind !== 'exit' || top.code !== 0) {
    throw new KernelError('worktree_not_repository', { detail: normalizedRoot });
  }
  const rawTop = new TextDecoder('utf-8', { fatal: true }).decode(top.stdout).trim();
  const topLevel = normalizeExistingPath(rawTop, 'worktree_not_repository');
  if (!sameFsPath(topLevel, normalizedRoot)) {
    throw new KernelError('worktree_repo_root_mismatch', { detail: `${normalizedRoot} is not repository root ${topLevel}` });
  }
  const config = await effectiveGitConfigNames(topLevel);
  if (config.kind !== 'exit' || config.code !== 0) {
    throw new KernelError('worktree_git_config_failed', { detail: topLevel });
  }
  if (hasExecutableGitFilterKey(config.stdout)) {
    throw new KernelError('worktree_unsupported_filter', { detail: topLevel });
  }
  return { topLevel, configSnapshot: config.stdout };
}

async function assertFilterUnchanged(root: string, expectedConfig: Buffer): Promise<void> {
  const config = await effectiveGitConfigNames(root);
  if (config.kind !== 'exit' || config.code !== 0
    || !config.stdout.equals(expectedConfig)
    || hasExecutableGitFilterKey(config.stdout)) {
    throw new KernelError('worktree_unsupported_filter', { detail: root });
  }
}

function parsePorcelainPaths(stdout: Buffer): readonly string[] {
  const records = stdout.toString('utf8').split('\0').filter((entry) => entry !== '');
  const paths: string[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const entry = records[index]!;
    if (entry.length < 4) continue;
    const x = entry[0]!;
    const y = entry[1]!;
    paths.push(entry.slice(3));
    if (x === 'R' || y === 'R' || x === 'C' || y === 'C') {
      index += 1;
    }
  }
  return paths;
}

// Compare gitlink commits here. Inspect each checkout separately so Git never
// starts a recursive status with configuration from a writable submodule.
const STATUS_ARGS = ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=dirty', '--no-ahead-behind'];

async function submoduleChanges(root: string, scratchParent: string, deadline: number): Promise<string[]> {
  const remaining = () => {
    const ms = deadline - Date.now();
    if (ms <= 0) throw new KernelError('worktree_status_failed', { detail: 'timeout' });
    return ms;
  };
  const files = await runBoundedGit(['ls-files', '-z', '--format=%(objectmode) %(path)'], root, {
    timeoutMs: remaining(), maxOutputBytes: 16 * 1024 * 1024,
  });
  if (files.kind !== 'exit' || files.code !== 0) {
    throw new KernelError('worktree_status_failed', { detail: files.kind === 'exit' ? decodeStderr(files.stderr) : files.kind });
  }
  const changes: string[] = [];
  for (const entry of new TextDecoder('utf-8', { fatal: true }).decode(files.stdout).split('\0')) {
    if (!entry.startsWith('160000 ')) continue;
    const name = entry.slice(7);
    const path = join(root, name);
    if (!existsSync(join(path, '.git'))) continue;
    const child = normalizeExistingPath(path, 'worktree_path_invalid');
    const rel = relative(root, child);
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
      throw new KernelError('worktree_path_boundary_violation', { detail: path });
    }
    const { configSnapshot } = await assertSafeGitRepository(child);
    const metadata = await runBoundedGit(
      ['rev-parse', '--path-format=absolute', '--git-path', 'index', '--git-path', 'objects', '--verify', 'HEAD'],
      child, { timeoutMs: remaining() },
    );
    if (metadata.kind !== 'exit' || metadata.code !== 0) {
      throw new KernelError('worktree_status_failed', { detail: child });
    }
    const [index, objects, head, end, extra] = new TextDecoder('utf-8', { fatal: true }).decode(metadata.stdout).split('\n');
    if (!index || !objects || !head || end !== '' || extra !== undefined || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head)) {
      throw new KernelError('worktree_status_failed', { detail: child });
    }
    // Keep the status gitdir outside the agent's writable tree. Only the index
    // and object store come from the checkout, never its config or includes.
    const gitDir = mkdtempSync(join(scratchParent, 'status-'));
    try {
      mkdirSync(join(gitDir, 'refs'));
      writeFileSync(join(gitDir, 'HEAD'), head + '\n');
      if (head.length === 64) {
        writeFileSync(join(gitDir, 'config'), '[core]\nrepositoryformatversion = 1\n[extensions]\nobjectformat = sha256\n');
      }
      const safeConfig: string[] = [];
      for (const [key, allowed] of [
        ['core.autocrlf', ['true', 'false', 'input']],
        ['core.eol', ['lf', 'crlf', 'native']],
        ['core.filemode', ['true', 'false']],
        ['core.symlinks', ['true', 'false']],
      ] as const) {
        const setting = await runBoundedGit(['config', '--get', key], child, { timeoutMs: remaining() });
        if (setting.kind !== 'exit' || (setting.code !== 0 && setting.code !== 1)) throw new KernelError('worktree_status_failed', { detail: child });
        if (setting.code === 0) {
          const value = setting.stdout.toString('utf8').trim().toLowerCase();
          if (!(allowed as readonly string[]).includes(value)) throw new KernelError('worktree_status_failed', { detail: key });
          safeConfig.push('-c', `${key}=${value}`);
        }
      }
      const status = await runBoundedGit(['--git-dir', gitDir, '--work-tree', child, ...safeConfig, ...STATUS_ARGS], child, {
        timeoutMs: remaining(), repositoryFiles: { index, objects },
      });
      if (status.kind !== 'exit' || status.code !== 0) {
        throw new KernelError('worktree_status_failed', { detail: status.kind === 'exit' ? decodeStderr(status.stderr) : status.kind });
      }
      const nested = await submoduleChanges(child, scratchParent, deadline);
      await assertFilterUnchanged(child, configSnapshot);
      if (status.stdout.length || nested.length) changes.push(name);
    } finally {
      rmSync(gitDir, { recursive: true, force: true });
    }
  }
  return changes;
}

function decodeStderr(stderr: Buffer): string {
  return stderr.toString('utf8').trim().slice(0, 400);
}

export function createWorktreeService(options: CreateWorktreeServiceOptions = {}): WorktreeService {
  const sqlite = options.sqlite;
  const configuredRoot = options.rootDir ?? join(dataRoot(), 'worktrees');

  function requireSqlite(): SqliteDatabase {
    if (sqlite === undefined) {
      throw new KernelError('worktree_storage_unavailable', { detail: 'SQLite database is required for worktree management' });
    }
    return sqlite;
  }

  function getRecord(id: string): WorktreeRecord {
    const db = requireSqlite();
    const row = db.prepare('SELECT * FROM worktrees WHERE id = ?;').get(id) as WorktreeRow | undefined;
    if (row === undefined) {
      throw new KernelError('worktree_not_found', { detail: id });
    }
    return rowToRecord(row);
  }

  function insertRecord(record: WorktreeRecord): void {
    const db = requireSqlite();
    db.prepare(`
      INSERT INTO worktrees (
        id, workspace_identity, repo_root, worktree_path, branch,
        base_ref, owner_session_id, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    `).run(
      record.id,
      record.workspaceIdentity,
      record.repoRoot,
      record.worktreePath,
      record.branch,
      record.baseRef,
      record.ownerSessionId,
      record.status,
      record.createdAt,
      record.updatedAt,
    );
  }

  function markRemoved(id: string, updatedAt: number): WorktreeRecord {
    const db = requireSqlite();
    db.prepare(`
      UPDATE worktrees SET status = 'removed', updated_at = ? WHERE id = ?;
    `).run(updatedAt, id);
    return getRecord(id);
  }

  async function inspectStatus(record: WorktreeRecord): Promise<WorktreeStatus> {
    if (record.status === 'removed' || !existsSync(record.worktreePath)) {
      return Object.freeze({ record, exists: false, dirty: false, changedFiles: [] });
    }
    const realWorktreePath = normalizeExistingPath(record.worktreePath, 'worktree_path_invalid');
    const config = await effectiveGitConfigNames(realWorktreePath);
    if (config.kind !== 'exit' || config.code !== 0 || hasExecutableGitFilterKey(config.stdout)) {
      throw new KernelError('worktree_unsupported_filter', { detail: realWorktreePath });
    }
    const modules = await submoduleChanges(realWorktreePath, dirname(realWorktreePath), Date.now() + WORKTREE_GIT_TIMEOUT_MS);
    const status = await runBoundedGit(STATUS_ARGS, realWorktreePath, { timeoutMs: WORKTREE_GIT_TIMEOUT_MS });
    if (status.kind !== 'exit' || status.code !== 0) {
      throw new KernelError('worktree_status_failed', {
        detail: status.kind === 'exit' ? decodeStderr(status.stderr) : status.kind,
      });
    }
    await assertFilterUnchanged(realWorktreePath, config.stdout);
    const changedFiles = [...new Set([...parsePorcelainPaths(status.stdout), ...modules])];
    return Object.freeze({
      record,
      exists: true,
      dirty: changedFiles.length > 0,
      changedFiles,
    });
  }

  return Object.freeze({
    async createWorktree(input: CreateWorktreeInput): Promise<WorktreeRecord> {
      requireSqlite();
      const branch = validateBranchName(input.branch);
      const baseRef = validateBaseRef(input.baseRef);
      const { topLevel: repoRoot, configSnapshot } = await assertSafeGitRepository(input.repoRoot);
      const wsIdentity = computeWorkspaceIdentity(repoRoot);
      const id = `wt-${randomUUID().slice(0, 12)}`;
      const baseParent = resolve(configuredRoot, workspaceHash(wsIdentity));
      mkdirSync(baseParent, { recursive: true });
      const normalizedParent = realpathSync.native(baseParent);
      const targetPath = join(normalizedParent, id);

      const args = ['worktree', 'add', '-b', branch, targetPath];
      if (baseRef !== undefined) args.push(baseRef);
      const created = await runBoundedGit(args, repoRoot, { timeoutMs: WORKTREE_GIT_TIMEOUT_MS });
      if (created.kind !== 'exit' || created.code !== 0) {
        throw new KernelError('worktree_create_failed', {
          detail: created.kind === 'exit' ? decodeStderr(created.stderr) : created.kind,
        });
      }
      await assertFilterUnchanged(repoRoot, configSnapshot);
      const realWorktreePath = realpathSync.native(targetPath);
      if (!sameFsPath(dirname(realWorktreePath), normalizedParent)) {
        throw new KernelError('worktree_path_boundary_violation', { detail: realWorktreePath });
      }
      const now = Date.now();
      const record: WorktreeRecord = Object.freeze({
        id,
        workspaceIdentity: wsIdentity,
        repoRoot,
        worktreePath: realWorktreePath,
        branch,
        baseRef: baseRef ?? null,
        ownerSessionId: input.ownerSessionId ?? null,
        status: 'active',
        createdAt: now,
        updatedAt: now,
      });
      insertRecord(record);
      return record;
    },

    listWorktrees(wsIdentity?: string): readonly WorktreeRecord[] {
      const db = requireSqlite();
      const rows = wsIdentity === undefined
        ? db.prepare('SELECT * FROM worktrees ORDER BY created_at DESC;').all() as unknown as WorktreeRow[]
        : db.prepare('SELECT * FROM worktrees WHERE workspace_identity = ? ORDER BY created_at DESC;').all(wsIdentity) as unknown as WorktreeRow[];
      return rows.map(rowToRecord);
    },

    async getWorktreeStatus(id: string): Promise<WorktreeStatus> {
      return inspectStatus(getRecord(id));
    },

    async removeWorktree(id: string, removeOptions: RemoveWorktreeOptions = {}): Promise<WorktreeRecord> {
      const record = getRecord(id);
      if (record.status === 'removed') return record;
      const force = removeOptions.force === true;
      const status = await inspectStatus(record);
      if (status.exists && status.dirty && !force) {
        throw new KernelError('worktree_dirty', {
          detail: `worktree ${id} has ${status.changedFiles.length} uncommitted or untracked path(s)`,
        });
      }
      if (status.exists && status.dirty && force && removeOptions.approvedForce !== true) {
        throw new KernelError('worktree_force_approval_required', {
          detail: `removing dirty worktree ${id} with force requires explicit approval`,
        });
      }
      const { topLevel: repoRoot } = await assertSafeGitRepository(record.repoRoot);
      if (status.exists) {
        const args = force
          ? ['worktree', 'remove', '--force', record.worktreePath]
          : ['worktree', 'remove', record.worktreePath];
        const removed = await runBoundedGit(args, repoRoot, { timeoutMs: WORKTREE_GIT_TIMEOUT_MS });
        if (removed.kind !== 'exit' || removed.code !== 0) {
          throw new KernelError('worktree_remove_failed', {
            detail: removed.kind === 'exit' ? decodeStderr(removed.stderr) : removed.kind,
          });
        }
      }
      return markRemoved(id, Date.now());
    },
  });
}
