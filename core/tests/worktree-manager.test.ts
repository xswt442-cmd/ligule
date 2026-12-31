import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig } from '../dist/kernel/config.js';
import { createDecisionChain } from '../dist/kernel/policy.js';
import { createPermissionContext, DEFAULT_PERMISSION_CONTEXT } from '../dist/kernel/permission.js';
import { createKernel } from '../dist/kernel/kernel.js';
import { createPromptAssembly } from '../dist/kernel/prompt.js';
import { createSessionLog } from '../dist/session/session.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../dist/storage/migrations.js';
import { openSqliteDatabase } from '../dist/storage/sqlite.js';
import { createSubagentPlugin } from '../dist/tools/subagent.js';
import { createWorktreeService, validateBranchName } from '../dist/worktree/index.js';
import { WORKTREE_SERVICE } from '../dist/runtime/seams.js';
import { createRuntimeContainer } from '../dist/runtime/container.js';
import { registerDefaultRuntimeServices } from '../dist/runtime/default-providers.js';

function initTempGitRepo(rootDir: string): string {
  const repoDir = join(rootDir, 'repo');
  execFileSync('git', ['init', repoDir], { stdio: 'pipe' });
  const realRepo = realpathSync.native(repoDir);
  execFileSync('git', ['-C', realRepo, 'config', 'user.email', 'test@example.com'], { stdio: 'pipe' });
  execFileSync('git', ['-C', realRepo, 'config', 'user.name', 'Test User'], { stdio: 'pipe' });
  writeFileSync(join(realRepo, 'shared.txt'), 'base content\n', 'utf8');
  execFileSync('git', ['-C', realRepo, 'add', 'shared.txt'], { stdio: 'pipe' });
  execFileSync('git', ['-C', realRepo, 'commit', '-m', 'init'], { stdio: 'pipe' });
  return realRepo;
}

test('v019_collaboration_and_goals migration creates all four tables and is idempotent', () => {
  const db = openSqliteDatabase({ path: ':memory:' });
  try {
    const first = applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
    assert.equal(first.currentVersion, CORE_SCHEMA_MIGRATIONS.length);
    assert.deepEqual(first.appliedVersions, CORE_SCHEMA_MIGRATIONS.map((m) => m.version));
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC;")
      .all() as { name: string }[];
    const names = new Set(tables.map((row) => row.name));
    assert.ok(names.has('worktrees'));
    assert.ok(names.has('team_tasks'));
    assert.ok(names.has('team_messages'));
    assert.ok(names.has('goals'));

    const second = applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
    assert.equal(second.currentVersion, CORE_SCHEMA_MIGRATIONS.length);
    assert.deepEqual(second.appliedVersions, []);
  } finally {
    db.close();
  }
});

test('validateBranchName rejects option injection and invalid git ref patterns', () => {
  assert.equal(validateBranchName('feat/wt-alpha'), 'feat/wt-alpha');
  assert.equal(validateBranchName('ligule/session.sub-1'), 'ligule/session.sub-1');
  for (const bad of ['--upload-pack=evil', '-b', 'a..b', 'refs//bad', 'foo.lock', '', 'bad branch', 'bad@{1}']) {
    assert.throws(() => validateBranchName(bad), (error: { code?: string }) => error.code === 'worktree_branch_invalid');
  }
});

test('createWorktreeService isolates concurrent edits, rejects dirty removal, and marks clean removal in SQLite', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ligule-wt-test-'));
  const db = openSqliteDatabase({ path: ':memory:' });
  try {
    applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
    const repoRoot = initTempGitRepo(tempRoot);
    const wtRoot = join(tempRoot, 'worktrees');
    const service = createWorktreeService({ sqlite: db, rootDir: wtRoot });

    const wtA = await service.createWorktree({ repoRoot, branch: 'wt/alpha', ownerSessionId: 'sess-a' });
    const wtB = await service.createWorktree({ repoRoot, branch: 'wt/beta', ownerSessionId: 'sess-b' });

    assert.equal(wtA.status, 'active');
    assert.equal(wtB.status, 'active');
    assert.notEqual(wtA.worktreePath, wtB.worktreePath);
    assert.equal(wtA.worktreePath, realpathSync.native(wtA.worktreePath));
    assert.equal(wtB.worktreePath, realpathSync.native(wtB.worktreePath));

    writeFileSync(join(wtA.worktreePath, 'shared.txt'), 'alpha edit\n', 'utf8');
    writeFileSync(join(wtB.worktreePath, 'shared.txt'), 'beta edit\n', 'utf8');
    assert.equal(readFileSync(join(repoRoot, 'shared.txt'), 'utf8'), 'base content\n');
    assert.equal(readFileSync(join(wtA.worktreePath, 'shared.txt'), 'utf8'), 'alpha edit\n');
    assert.equal(readFileSync(join(wtB.worktreePath, 'shared.txt'), 'utf8'), 'beta edit\n');

    await assert.rejects(
      () => service.removeWorktree(wtA.id),
      (error: { code?: string }) => error.code === 'worktree_dirty',
    );
    assert.equal(service.listWorktrees(wtA.workspaceIdentity).length, 2);

    const statusA = await service.getWorktreeStatus(wtA.id);
    assert.equal(statusA.dirty, true);
    assert.ok(statusA.changedFiles.includes('shared.txt'));

    // Revert wtA to clean state and verify removal succeeds and updates SQLite status.
    writeFileSync(join(wtA.worktreePath, 'shared.txt'), 'base content\n', 'utf8');
    const removedA = await service.removeWorktree(wtA.id);
    assert.equal(removedA.status, 'removed');
    const rowA = db.prepare('SELECT status FROM worktrees WHERE id = ?;').get(wtA.id) as { status: string };
    assert.equal(rowA.status, 'removed');

    // Force-removing a dirty worktree requires explicit approvedForce.
    await assert.rejects(
      () => service.removeWorktree(wtB.id, { force: true }),
      (error: { code?: string }) => error.code === 'worktree_force_approval_required',
    );
    const removedB = await service.removeWorktree(wtB.id, { force: true, approvedForce: true });
    assert.equal(removedB.status, 'removed');
  } finally {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('worktree status tracks submodule edits and rejects filters in the separate gitdir', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ligule-wt-module-'));
  const db = openSqliteDatabase({ path: ':memory:' });
  try {
    applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
    const repoRoot = initTempGitRepo(root);
    const service = createWorktreeService({ sqlite: db, rootDir: join(root, 'worktrees') });
    const wt = await service.createWorktree({ repoRoot, branch: 'wt/module' });
    const git = (...args: string[]) => execFileSync('git', ['-C', wt.worktreePath, ...args], { stdio: 'pipe' });
    git('-c', 'core.autocrlf=false', '-c', 'protocol.file.allow=always', 'submodule', 'add', repoRoot, 'dep');
    git('-C', 'dep', 'config', 'core.autocrlf', 'false');
    git('commit', '-m', 'add dep');
    assert.equal((await service.getWorktreeStatus(wt.id)).dirty, false);
    writeFileSync(join(wt.worktreePath, 'dep', 'shared.txt'), 'edited\n');
    assert.deepEqual((await service.getWorktreeStatus(wt.id)).changedFiles, ['dep']);
    await assert.rejects(service.removeWorktree(wt.id), { code: 'worktree_dirty' });
    git('-C', 'dep', 'config', 'filter.example.clean', '');
    await assert.rejects(service.getWorktreeStatus(wt.id), { code: 'worktree_unsupported_filter' });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('WORKTREE_SERVICE is registered in default runtime services', () => {
  const db = openSqliteDatabase({ path: ':memory:' });
  applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
  const container = createRuntimeContainer('root');
  const dispose = registerDefaultRuntimeServices(container, { sqlite: db });
  try {
    const service = container.resolve(WORKTREE_SERVICE);
    assert.equal(typeof service.createWorktree, 'function');
    assert.equal(typeof service.removeWorktree, 'function');
    assert.deepEqual(service.listWorktrees(), []);
  } finally {
    dispose();
    db.close();
  }
});

test('createWorktreeService fails closed without SQLite storage', () => {
  const service = createWorktreeService();
  assert.throws(
    () => service.listWorktrees(),
    (error: { code?: string }) => error.code === 'worktree_storage_unavailable',
  );
});

test('subagent_start with worktree: true isolates child writes in its own branch and worktree', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ligule-subagent-wt-'));
  const sessionDir = join(tempRoot, 'sessions');
  mkdirSync(sessionDir, { recursive: true });
  const db = openSqliteDatabase({ path: ':memory:' });
  try {
    applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
    const repoRoot = initTempGitRepo(tempRoot);
    const wtRoot = join(tempRoot, 'worktrees');
    const worktreeService = createWorktreeService({ sqlite: db, rootDir: wtRoot });
    const config = createConfig({ user: { workspaceRoot: repoRoot, boundary: repoRoot } });
    const permission = createPermissionContext('workspace-write', 'disabled', DEFAULT_PERMISSION_CONTEXT.capabilities);
    const chain = createDecisionChain({ mode: 'never' });

    let childCallCount = 0;
    let toolRan = false;
    let writtenTarget = '';
    const provider = {
      name: 'test-worktree-provider',
      model: 'test-model',
      async *stream() {
        childCallCount += 1;
        if (childCallCount === 1) {
          yield {
            type: 'tool-call' as const,
            id: 'call-write-1',
            name: 'write_isolated',
            args: { content: 'written inside worktree\n' },
          };
          yield { type: 'finish' as const, reason: 'tool_calls' as const };
          return;
        }
        yield { type: 'text' as const, text: 'isolated write finished' };
        yield { type: 'finish' as const, reason: 'stop' as const };
      },
    };

    const writePlugin = {
      name: 'write-isolated',
      setup(kernel: { register(tool: unknown): () => void }) {
        return kernel.register({
          name: 'write_isolated',
          access: 'write',
          description: 'Write shared.txt in the active workspace root.',
          parameters: {
            type: 'object',
            properties: { content: { type: 'string' } },
            required: ['content'],
          },
          async run(args: { content: string }, context: { config: Record<string, unknown> }) {
            toolRan = true;
            const root = context.config.workspaceRoot;
            assert.equal(typeof root, 'string', `workspaceRoot missing: ${JSON.stringify(context.config)}`);
            const target = join(root as string, 'shared.txt');
            writtenTarget = target;
            writeFileSync(target, args.content, 'utf8');
            return { target };
          },
        });
      },
    };

    const subagents = createSubagentPlugin({
      config,
      provider,
      chain,
      prompt: createPromptAssembly({ static: 'test' }),
      directory: sessionDir,
      sessionId: 'parent-wt-sess',
      plugins: [writePlugin],
      worktreeService,
    });

    const parentSession = createSessionLog({ directory: sessionDir, id: 'parent-wt-sess' });
    const parentKernel = createKernel({ config, policy: chain, session: parentSession, permission });
    const disposeWrite = writePlugin.setup(parentKernel);
    const disposeSubagents = subagents.setup(parentKernel);
    try {
      const parentRunId = randomUUID();
      const ref = await subagents.start(
        { task: 'write isolated file', worktree: true },
        { permission, runId: parentRunId, callId: randomUUID() },
      );
      assert.ok(ref.worktreeId);
      assert.ok(ref.branch?.startsWith('ligule/'));
      assert.ok(ref.worktreePath);

      const waited = await subagents.wait([ref.subrunId], parentRunId, 10_000);
      assert.equal(waited.timedOut, false);
      assert.equal(waited.subruns[0]?.state, 'completed');
      assert.equal(toolRan, true, `write_isolated did not run (childCallCount=${childCallCount}, target=${writtenTarget}, wt=${ref.worktreePath})`);
      assert.equal(writtenTarget, join(ref.worktreePath!, 'shared.txt'));

      assert.equal(readFileSync(join(repoRoot, 'shared.txt'), 'utf8'), 'base content\n');
      assert.equal(readFileSync(join(ref.worktreePath!, 'shared.txt'), 'utf8'), 'written inside worktree\n');
    } finally {
      disposeSubagents();
      disposeWrite();
      await subagents.close();
      await parentSession.close();
    }
  } finally {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
