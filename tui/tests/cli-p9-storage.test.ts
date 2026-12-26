import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { openHostRuntimeStorage } from '@ligule/core/tui.js';

const execFileAsync = promisify(execFile);
const CLI = resolve(import.meta.dirname, '..', 'dist', 'cli.js');

test('ligule run initializes SQLite via openHostRuntimeStorage and writes cache_ledger entries', async () => {
  const scratch = join(process.cwd(), 'testplace', 'tmp');
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'cli-p9-run-'));
  const home = join(root, 'home');
  const project = join(root, 'project');
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hello from p9 cli' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 40 } } })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const { port } = server.address() as AddressInfo;
  await writeFile(join(home, 'config.toml'), [
    `boundary = ${JSON.stringify(project)}`,
    `workspaceRoot = ${JSON.stringify(project)}`,
    '',
    '[model]',
    'api = "chat-completions"',
    `baseURL = "http://127.0.0.1:${port}/v1"`,
    'model = "p9-cli-model"',
    'apiKeyEnv = "LIGULE_P9_CLI_KEY"',
    'outputTokens = 512',
    '',
    '[limits]',
    'contextTokens = 4000',
    '',
    '[memory]',
    'enabled = false',
    '',
  ].join('\n'), 'utf8');

  const prevHome = process.env.LIGULE_HOME;
  process.env.LIGULE_HOME = home;
  try {
    const env = { ...process.env, LIGULE_HOME: home, LIGULE_P9_CLI_KEY: 'local-test-key' };
    const { stdout } = await execFileAsync(process.execPath, [CLI, 'run', 'hello', '--project', project, '--json'], {
      cwd: project,
      env,
      encoding: 'utf8',
      windowsHide: true,
    });
    const parsed = JSON.parse(stdout) as { status: string; sessionId: string };
    assert.equal(parsed.status, 'completed');

    const storage = openHostRuntimeStorage();
    try {
      const rows = storage.sqlite.prepare('SELECT session_id, purpose, hit_input_tokens, attribution FROM cache_ledger WHERE session_id = ?;').all(parsed.sessionId) as {
        session_id: string;
        purpose: string;
        hit_input_tokens: number;
        attribution: string;
      }[];
      assert.ok(rows.length >= 1, 'expected at least one cache_ledger row from ligule run');
      assert.equal(rows[0].purpose, 'agent');
      assert.equal(rows[0].hit_input_tokens, 40);
    } finally {
      storage.close();
    }
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    if (prevHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = prevHome;
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
