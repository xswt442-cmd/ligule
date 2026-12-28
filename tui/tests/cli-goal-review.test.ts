import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, it } from 'node:test';

const execFileAsync = promisify(execFile);
const CLI_PATH = resolve(import.meta.dirname, '..', 'dist', 'cli.js');
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('CLI goal and review commands', () => {
  it('supports goal set/get/pause/resume/clear and review --diff-file with --json', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ligule-cli-goal-home-'));
    const project = await mkdtemp(join(tmpdir(), 'ligule-cli-goal-proj-'));
    tempDirs.push(home, project);
    const sessionDir = join(home, 'sessions');
    await mkdir(sessionDir, { recursive: true });
    const sessionId = 'cli-goal-test-session';
    await writeFile(
      join(sessionDir, `${sessionId}.jsonl`),
      `${JSON.stringify({ kind: 'session', formatVersion: 2, sessionId, projectRoot: project, createdAt: new Date().toISOString() })}\n`,
      'utf8',
    );

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const delta = JSON.stringify({ choices: [{ index: 0, delta: { content: '{"findings":[]}' }, finish_reason: null }] });
        const finish = JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
        });
        res.write(`data: ${delta}\n\n`);
        res.write(`data: ${finish}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('unexpected server address');

    try {
      const configToml = [
        `boundary = ${JSON.stringify(project)}`,
        '',
        '[host]',
        `sessionDirectory = ${JSON.stringify(sessionDir)}`,
        '',
        '[model]',
        'api = "chat-completions"',
        `baseURL = ${JSON.stringify(`http://127.0.0.1:${address.port}/v1`)}`,
        'model = "test-reviewer"',
        'apiKeyEnv = "TEST_CLI_REVIEW_KEY"',
        '',
      ].join('\n');
      await writeFile(join(home, 'config.toml'), configToml, 'utf8');
      const env = { ...process.env, LIGULE_HOME: home, TEST_CLI_REVIEW_KEY: 'test-key' };

      const setOut = JSON.parse((await execFileAsync(process.execPath, [
        CLI_PATH, 'goal', 'set', 'ship v0.1.9', '--session', sessionId, '--max-rounds', '3', '--json',
      ], { cwd: project, env })).stdout) as { phase: string; objective: string; maxGoalRounds: number };
      assert.equal(setOut.phase, 'active');
      assert.equal(setOut.objective, 'ship v0.1.9');
      assert.equal(setOut.maxGoalRounds, 3);

      const getOut = JSON.parse((await execFileAsync(process.execPath, [
        CLI_PATH, 'goal', 'get', '--session', sessionId, '--json',
      ], { cwd: project, env })).stdout) as { goal: { phase: string } | null };
      assert.equal(getOut.goal?.phase, 'active');

      const pauseOut = JSON.parse((await execFileAsync(process.execPath, [
        CLI_PATH, 'goal', 'pause', '--session', sessionId, '--json',
      ], { cwd: project, env })).stdout) as { phase: string };
      assert.equal(pauseOut.phase, 'paused');

      const resumeOut = JSON.parse((await execFileAsync(process.execPath, [
        CLI_PATH, 'goal', 'resume', '--session', sessionId, '--json',
      ], { cwd: project, env })).stdout) as { phase: string };
      assert.equal(resumeOut.phase, 'active');

      const clearOut = JSON.parse((await execFileAsync(process.execPath, [
        CLI_PATH, 'goal', 'clear', '--session', sessionId, '--json',
      ], { cwd: project, env })).stdout) as { cleared: boolean };
      assert.equal(clearOut.cleared, true);

      const diffFile = join(project, 'change.diff');
      await writeFile(diffFile, 'diff --git a/a.ts b/a.ts\n+export const ok = true;\n', 'utf8');
      const reviewOut = JSON.parse((await execFileAsync(process.execPath, [
        CLI_PATH, 'review', '--objective', 'verify change', '--diff-file', diffFile, '--session', sessionId, '--json',
      ], { cwd: project, env })).stdout) as { converged: boolean; roundsCompleted: number; unresolvedFindings: unknown[] };
      assert.equal(reviewOut.converged, true);
      assert.equal(reviewOut.roundsCompleted, 1);
      assert.deepEqual(reviewOut.unresolvedFindings, []);

      // Without --allow-full-access, an existing read-only session stays read-only (no sessionPermission event written).
      const beforeEvents = await readFile(join(sessionDir, `${sessionId}.jsonl`), 'utf8');
      assert.equal(beforeEvents.includes('"kind":"sessionPermission"'), false);

      // With --allow-full-access, review explicitly elevates the opened session via permission.set.
      const elevatedOut = JSON.parse((await execFileAsync(process.execPath, [
        CLI_PATH, 'review', '--objective', 'verify with full access', '--diff-file', diffFile,
        '--session', sessionId, '--allow-full-access', '--json',
      ], { cwd: project, env })).stdout) as { converged: boolean };
      assert.equal(elevatedOut.converged, true);
      const afterEvents = (await readFile(join(sessionDir, `${sessionId}.jsonl`), 'utf8'))
        .trim().split('\n').map((line) => JSON.parse(line) as { kind?: string; profile?: string; network?: string });
      const lastPermission = afterEvents.filter((event) => event.kind === 'sessionPermission').at(-1);
      assert.equal(lastPermission?.profile, 'full-access');
      assert.equal(lastPermission?.network, 'unrestricted');
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});
