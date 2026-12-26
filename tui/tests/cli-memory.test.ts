import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { openHostRuntimeStorage } from '@ligule/core/tui.js';

const execFileAsync = promisify(execFile);
const CLI = resolve(import.meta.dirname, '..', 'dist', 'cli.js');

async function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number; stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', windowsHide: true });
    return { status: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { status: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

test('ligule memory CLI list, consolidate, and forget operate on real SQLite and isolated LIGULE_HOME', async () => {
  const scratch = join(process.cwd(), 'testplace', 'tmp');
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'cli-memory-'));
  const home = join(root, 'home');
  const project = join(root, 'project');
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const content = JSON.stringify({
        items: [{
          scope: 'global',
          slug: 'release-check',
          title: 'Release Check',
          summary: 'Release check',
          body: 'Use pnpm test before release.',
          sourceExtractionIds: ['cli-ext-1'],
        }],
      });
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10 } })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseURL = `http://127.0.0.1:${address.port}/v1`;
  await writeFile(join(home, 'config.toml'), [
    '[model]',
    'api = "chat-completions"',
    `baseURL = "${baseURL}"`,
    'model = "test-memory"',
    'apiKeyEnv = "LIGULE_TEST_MEM_KEY"',
    '',
    '[memory]',
    'enabled = true',
    'maxUnusedDays = 30',
    '',
  ].join('\n'), 'utf8');

  const env = { ...process.env, LIGULE_HOME: home, LIGULE_TEST_MEM_KEY: 'local-test-key' };
  const prevHome = process.env.LIGULE_HOME;
  process.env.LIGULE_HOME = home;
  let storage: ReturnType<typeof openHostRuntimeStorage> | undefined;
  try {
    storage = openHostRuntimeStorage();
    const db = storage.sqlite;
    const now = Date.now();
    db.prepare(`
      INSERT INTO memory_extractions (id, session_id, workspace_identity, status, raw_memory, rollout_summary, slug, scope, source_last_seq, created_at, updated_at)
      VALUES (?, ?, ?, 'succeeded', ?, ?, ?, ?, ?, ?, ?);
    `).run('cli-ext-1', 'cli-s1', 'global', 'Use pnpm test before release.', 'Release check', 'release-check', 'global', 1, now, now);
    storage.close();
    storage = undefined;

    const consolidated = await runCli(['memory', 'consolidate', '--project', project, '--json'], env);
    assert.equal(consolidated.status, 0, consolidated.stderr);
    const consJson = JSON.parse(consolidated.stdout) as { consolidatedCount: number; gitCommitted: boolean };
    assert.equal(consJson.consolidatedCount, 1);
    assert.equal(consJson.gitCommitted, true);

    const listed = await runCli(['memory', 'list', '--project', project, '--json'], env);
    assert.equal(listed.status, 0, listed.stderr);
    const listJson = JSON.parse(listed.stdout) as { enabled: boolean; items: { scope: string; slug: string }[] };
    assert.equal(listJson.enabled, true);
    assert.equal(listJson.items.some((i) => i.scope === 'global' && i.slug === 'release-check'), true);

    const forgotten = await runCli(['memory', 'forget', 'global/release-check', '--project', project, '--json'], env);
    assert.equal(forgotten.status, 0, forgotten.stderr);
    const forgetJson = JSON.parse(forgotten.stdout) as { removed: boolean };
    assert.equal(forgetJson.removed, true);
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    storage?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
