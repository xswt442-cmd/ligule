import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDurableEngine } from '../core/dist/durable/engine.js';
import { createForgeService, createGitHubForgeProvider } from '../core/dist/forge/index.js';
import { applyGoalEvaluation, createGoalStore, evaluateGoalContinuation } from '../core/dist/goal/index.js';
import { runAdversarialReview } from '../core/dist/host/adversarial-review.js';
import { createKernel } from '../core/dist/kernel/kernel.js';
import { createLoop } from '../core/dist/kernel/loop.js';
import { createPermissionContext, DEFAULT_PERMISSION_CONTEXT } from '../core/dist/kernel/permission.js';
import { createDecisionChain } from '../core/dist/kernel/policy.js';
import { createPromptAssembly } from '../core/dist/kernel/prompt.js';
import { createChatCompletionsProvider } from '../core/dist/model/chat-completions.js';
import { createSessionLog } from '../core/dist/session/session.js';
import { applyMigrations, CORE_SCHEMA_MIGRATIONS } from '../core/dist/storage/migrations.js';
import { openSqliteDatabase } from '../core/dist/storage/sqlite.js';
import { createTeamMessageBoard, createTeamTaskStore } from '../core/dist/team/index.js';
import { createForgeTool } from '../core/dist/tools/forge.js';
import { createWorktreeService } from '../core/dist/worktree/index.js';

function initGitRepoWithBareRemote(tempRoot: string): { readonly repoRoot: string; readonly bareRemote: string } {
  const bareDir = join(tempRoot, 'origin.git');
  execFileSync('git', ['init', '--bare', bareDir], { stdio: 'pipe' });
  const repoDir = join(tempRoot, 'repo');
  execFileSync('git', ['init', repoDir], { stdio: 'pipe' });
  const repoRoot = realpathSync(repoDir);
  const bareRemote = realpathSync(bareDir);
  execFileSync('git', ['-C', repoRoot, 'config', 'user.email', 'e2e@example.com'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repoRoot, 'config', 'user.name', 'E2E Runner'], { stdio: 'pipe' });
  writeFileSync(join(repoRoot, 'feature.ts'), 'export const value = 0;\n', 'utf8');
  execFileSync('git', ['-C', repoRoot, 'add', 'feature.ts'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repoRoot, 'commit', '-m', 'init'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repoRoot, 'branch', '-M', 'dev'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repoRoot, 'remote', 'add', 'origin', bareRemote], { stdio: 'pipe' });
  execFileSync('git', ['-C', repoRoot, 'push', '-u', 'origin', 'dev'], { stdio: 'pipe' });
  return { repoRoot, bareRemote };
}

function startSseServer(
  handler: (body: string, callIndex: number) => { readonly text: string; readonly promptTokens: number; readonly completionTokens: number },
): Promise<{ readonly url: string; readonly requests: string[]; close(): Promise<void> }> {
  const requests: string[] = [];
  let index = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push(body);
      const reply = handler(body, index++);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: reply.text }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: reply.promptTokens, completion_tokens: reply.completionTokens, total_tokens: reply.promptTokens + reply.completionTokens } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') throw new Error('unexpected address');
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        requests,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

function startForgeServer(): Promise<{ readonly baseUrl: string; readonly createdPrs: unknown[]; close(): Promise<void> }> {
  const createdPrs: unknown[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      assert.equal(req.headers.authorization, 'Bearer e2e-forge-token');
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST' && req.url === '/repos/octo/ligule/pulls') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { title: string; body: string; head: string; base: string };
        createdPrs.push(body);
        res.statusCode = 201;
        res.end(JSON.stringify({
          number: 99,
          title: body.title,
          body: body.body,
          state: 'open',
          html_url: 'https://github.com/octo/ligule/pull/99',
          head: { ref: body.head, sha: 'sha-e2e-99' },
          base: { ref: body.base },
        }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') throw new Error('unexpected address');
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        createdPrs,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

test('v0.1.9 end-to-end collaboration loop: worktree + task DAG + messages + goal + fresh reviewer + forge PR', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ligule-v019-e2e-'));
  const sessionDir = join(tempRoot, 'sessions');
  mkdirSync(sessionDir, { recursive: true });
  const dbPath = join(tempRoot, 'state.sqlite');
  let db = openSqliteDatabase({ path: dbPath });

  const previousReviewerKey = process.env.E2E_REVIEWER_KEY;
  process.env.E2E_REVIEWER_KEY = 'e2e-reviewer-secret';

  const mainModel = await startSseServer((_body, idx) => ({
    text: idx === 0 ? 'implemented feature on isolated worktree' : 'tests verified\nGOAL_COMPLETE',
    promptTokens: 50,
    completionTokens: 20,
  }));
  const reviewerModel = await startSseServer((_body, idx) => {
    if (idx === 0) {
      return {
        text: JSON.stringify({
          findings: [
            {
              id: 'r1-must',
              severity: 'must_fix',
              file: 'feature.ts',
              line: 1,
              summary: 'Ensure non-negative value',
              problem: 'negative values allowed',
              fix: 'clamp to >= 0',
              riskIfSkipped: 'invalid state',
            },
            {
              id: 'r1-nit',
              severity: 'nit',
              summary: 'Trailing semicolon',
              problem: 'style preference',
              fix: 'keep consistent',
              riskIfSkipped: 'none',
            },
          ],
        }),
        promptTokens: 80,
        completionTokens: 30,
      };
    }
    return { text: JSON.stringify({ findings: [] }), promptTokens: 90, completionTokens: 10 };
  });
  const forgeServer = await startForgeServer();

  try {
    applyMigrations(db, CORE_SCHEMA_MIGRATIONS);
    const durable = createDurableEngine({ db });
    const { repoRoot } = initGitRepoWithBareRemote(tempRoot);
    const worktrees = createWorktreeService({ sqlite: db, rootDir: join(tempRoot, 'worktrees') });
    const taskStore = createTeamTaskStore(db);
    const messageBoard = createTeamMessageBoard(db);
    const goalStore = createGoalStore(db);

    const teamId = 'root-e2e';
    const subA = `${teamId}.sub-1`;
    const subB = `${teamId}.sub-2`;

    // 1. Create Task DAG with dependency and overlapping writeScopes + isolated worktrees
    const taskImpl = taskStore.createTask({
      teamId,
      subject: 'Implement feature',
      writeScopes: ['src/feature'],
      ownerId: subA,
    });
    const taskReview = taskStore.createTask({
      teamId,
      subject: 'Review and open PR',
      blockedBy: [taskImpl.id],
      writeScopes: ['src/feature/tests'],
      ownerId: subB,
    });
    assert.equal(taskImpl.ready, true);
    assert.equal(taskReview.ready, false);
    assert.equal(taskStore.getTask(teamId, taskImpl.id).writeScopeWarnings.length, 1);
    assert.equal(taskReview.writeScopeWarnings.length, 1);

    const wtA = await worktrees.createWorktree({ repoRoot, branch: 'feat/sub-a', ownerSessionId: subA });
    const wtB = await worktrees.createWorktree({ repoRoot, branch: 'feat/sub-b', ownerSessionId: subB });
    writeFileSync(join(wtA.worktreePath, 'feature.ts'), 'export const value = 42;\n', 'utf8');
    writeFileSync(join(wtB.worktreePath, 'feature.ts'), 'export const value = -1;\n', 'utf8');
    assert.equal(readFileSync(join(repoRoot, 'feature.ts'), 'utf8'), 'export const value = 0;\n');
    assert.equal(readFileSync(join(wtA.worktreePath, 'feature.ts'), 'utf8'), 'export const value = 42;\n');
    assert.equal(readFileSync(join(wtB.worktreePath, 'feature.ts'), 'utf8'), 'export const value = -1;\n');

    // 2. Message board preserves trusted sender identity
    const msg = messageBoard.sendMessage({ teamId, targetSessionId: subB, content: 'wtA ready' }, subA);
    assert.equal(msg.senderSessionId, subA);
    const inboxB = messageBoard.readMessages({ teamId, recipientSessionId: subB });
    assert.equal(inboxB.length, 1);
    assert.equal(inboxB[0]?.senderSessionId, subA);

    // 3. Goal-driven loop advances until GOAL_COMPLETE
    goalStore.setGoal({ sessionId: teamId, objective: 'complete feature and verify', maxGoalRounds: 4 });
    const mainProvider = createChatCompletionsProvider({
      baseUrl: mainModel.url,
      model: 'main-model',
      apiKeyEnv: 'E2E_REVIEWER_KEY',
    });
    const session = createSessionLog({ directory: sessionDir, id: teamId });
    const loop = createLoop({
      kernel: createKernel(),
      provider: mainProvider,
      prompt: createPromptAssembly({ static: 'e2e main agent' }),
      session,
      sessionId: teamId,
    });
    try {
      const loopResult = await loop.run('implement feature', {
        evaluateGoalContinuation: async ({ signal, hasPendingSteer, lastText }) => {
          const current = goalStore.getGoal(teamId);
          if (current === null || current.phase !== 'active') return;
          const evaluation = evaluateGoalContinuation({ goal: current, aborted: signal.aborted, hasPendingSteer, lastText });
          applyGoalEvaluation({ goalStore, goal: current, evaluation, durable, sessionDir });
          return evaluation.action === 'continue'
            ? { decision: 'continue', context: evaluation.prompt }
            : { decision: 'accept' };
        },
      });
      assert.ok(loopResult.text.includes('GOAL_COMPLETE'));
    } finally {
      await session.close();
    }

    // Complete taskImpl so taskReview becomes ready
    taskStore.updateTask({ teamId, id: taskImpl.id, expectedRevision: 1, status: 'completed' });
    assert.equal(taskStore.getTask(teamId, taskReview.id).ready, true);

    // 4. Two-round zero-history adversarial review with separate reviewer endpoint
    const reviewerUsage: string[] = [];
    const reviewerProvider = createChatCompletionsProvider({
      baseUrl: reviewerModel.url,
      model: 'reviewer-model',
      apiKeyEnv: 'E2E_REVIEWER_KEY',
    });
    const review = await runAdversarialReview({
      objective: 'Implement non-negative feature value',
      initialDiff: '+ export const value = 42;\n',
      testSummary: 'all tests passed',
      maxRounds: 3,
      provider: () => reviewerProvider,
      onUsage(event) {
        if (event !== null) reviewerUsage.push(event.purpose);
      },
      async resolveFindings(findings, round) {
        assert.equal(round, 1);
        assert.equal(findings.length, 2);
        return {
          resolutions: [
            { id: 'r1-must', action: 'fixed' },
            { id: 'r1-nit', action: 'rejected', reason: 'Matches repo formatting' },
          ],
          nextDiff: '+ export const value = Math.max(0, 42);\n',
          nextTestSummary: 'all tests passed after review fix',
        };
      },
    });
    assert.equal(review.converged, true);
    assert.equal(review.roundsCompleted, 2);
    assert.deepEqual(reviewerUsage, ['reviewer', 'reviewer']);
    assert.ok(!reviewerModel.requests.join('\n').includes('implemented feature on isolated worktree'));
    assert.ok(reviewerModel.requests[1]!.includes('Matches repo formatting'));

    // 5. Open PR via approval-gated forge tool (no merge tool exposed)
    const forgeService = createForgeService([
      createGitHubForgeProvider({
        host: '127.0.0.1',
        baseUrl: forgeServer.baseUrl,
        resolveToken: () => 'e2e-forge-token',
      }),
    ]);
    let approved = false;
    const kernel = createKernel({
      permission: createPermissionContext('workspace-write', 'unrestricted', DEFAULT_PERMISSION_CONTEXT.capabilities),
      policy: createDecisionChain({
        mode: 'ask',
        ask: async () => {
          approved = true;
          return true;
        },
      }),
    });
    const disposeForge = createForgeTool({ forgeService }).setup(kernel);
    try {
      assert.ok(!kernel.list().some((name) => name.includes('merge')));
      const pr = await kernel.call('forge_create_pr', {
        repositoryUrl: `${forgeServer.baseUrl}/octo/ligule`,
        title: 'feat: v0.1.9 e2e feature',
        body: 'Verified with adversarial review',
        headRef: 'feat/sub-a',
        baseRef: 'dev',
      }, { sessionId: teamId, callId: 'forge-1', runId: 'run-forge-1' }) as { url: string; ref: { number: number } };
      assert.equal(approved, true);
      assert.equal(pr.ref.number, 99);
      assert.equal(forgeServer.createdPrs.length, 1);
    } finally {
      if (typeof disposeForge === 'function') disposeForge();
    }

    taskStore.updateTask({ teamId, id: taskReview.id, expectedRevision: 1, status: 'completed' });

    // 6. Reopen SQLite and verify all persisted collaboration state survived intact
    db.close();
    db = openSqliteDatabase({ path: dbPath });
    assert.equal(createWorktreeService({ sqlite: db, rootDir: join(tempRoot, 'worktrees') }).listWorktrees().length, 2);
    const reopenedTasks = createTeamTaskStore(db).listTasks(teamId);
    assert.equal(reopenedTasks.length, 2);
    assert.ok(reopenedTasks.every((task) => task.status === 'completed'));
    assert.equal(createGoalStore(db).getGoal(teamId)?.phase, 'complete');
    assert.equal(createGoalStore(db).getGoal(teamId)?.roundsStarted, 1);
    assert.equal(createTeamMessageBoard(db).readMessages({ teamId, recipientSessionId: subB }).length, 1);
  } finally {
    if (previousReviewerKey === undefined) delete process.env.E2E_REVIEWER_KEY;
    else process.env.E2E_REVIEWER_KEY = previousReviewerKey;
    db.close();
    await mainModel.close();
    await reviewerModel.close();
    await forgeServer.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
