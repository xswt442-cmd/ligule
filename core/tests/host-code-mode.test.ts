import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MESSAGES_CAPABILITIES } from '../dist/index.js';
import { createHost, type EnvironmentSeed, type Host } from '../dist/host/host.js';
import { loadConfigLayers } from '../dist/kernel/config-file.js';
import { createConfigStore } from '../dist/kernel/config-store.js';
import { createConfig } from '../dist/kernel/config.js';
import type { ModelRequest } from '../dist/kernel/loop.js';
import { createPermissionContext } from '../dist/kernel/permission.js';
import { testHostProvider } from './helpers/provider.ts';

test('Host run_code isolates nested tool payloads and enforces approval for write calls', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ligule-host-codemode-'));
  const home = join(root, 'home');
  const project = join(root, 'project');
  await mkdir(home, { recursive: true });
  await mkdir(join(project, '.ligule', 'sessions'), { recursive: true });
  const secretBody = 'UNIQUE_RAW_FILE_BODY_NOT_FOR_MODEL_CONTEXT_987654321';
  await writeFile(join(project, 'a.txt'), `${secretBody}\nline2\nline3\n`, 'utf8');
  await writeFile(join(project, 'b.txt'), `${secretBody}\nline2\n`, 'utf8');
  await writeFile(join(project, '.ligule', 'config.toml'), '[policy]\nmode = "ask"\n', 'utf8');

  const previousHome = process.env.LIGULE_HOME;
  process.env.LIGULE_HOME = home;
  let host: Host | undefined;

  try {
    const requests: ModelRequest[] = [];
    const approvalRequests: { tool: string }[] = [];

    const provider = testHostProvider({
      capabilities: MESSAGES_CAPABILITIES,
      model: 'host-codemode-test',
      async *stream(request: ModelRequest) {
        requests.push(request);
        const userAt = request.messages.findLastIndex((message) => message.role === 'user');
        const turnMessages = request.messages.slice(userAt + 1);
        const toolResults = turnMessages.filter((message) => message.role === 'tool');

        if (userAt === 0 && toolResults.length === 0) {
          yield {
            type: 'tool-call',
            id: 'rc-1',
            name: 'run_code',
            args: {
              code: `
                const found = await tools.find({ pattern: '*.txt' });
                const files = (found.text || '').split('\\n').map(s => s.trim()).filter(s => s && s !== '(no matches)');
                let totalLines = 0;
                for (const file of files) {
                  const content = await tools.read({ path: file });
                  const textBody = typeof content === 'string' ? content : (content.text ?? content.content ?? '');
                  totalLines += textBody.split('\\n').filter(Boolean).length;
                }
                return { fileCount: files.length, totalLines };
              `,
            },
          };
          return;
        }
        if (userAt > 0 && toolResults.length === 0) {
          yield {
            type: 'tool-call',
            id: 'rc-2',
            name: 'run_code',
            args: {
              code: `
                let writeStatus = 'ok';
                try {
                  await tools.write({ path: 'blocked.txt', content: 'nope' });
                } catch (err) {
                  writeStatus = 'denied:' + err.message;
                }
                return { writeStatus };
              `,
            },
          };
          return;
        }
        yield { type: 'text', text: 'done' };
      },
    });

    const loadEnvironment = async (projectRoot: string) => {
      const layers = await loadConfigLayers({ projectRoot, userHome: home });
      const config = createConfig({
        ...layers,
        user: {
          ...layers.user,
          boundary: projectRoot,
          workspaceRoot: projectRoot,
          host: { sessionDirectory: join(projectRoot, '.ligule', 'sessions') },
        },
      });
      return {
        config,
        provider,
        policy: config.policy as EnvironmentSeed['policy'],
        layers,
        store: createConfigStore({ projectRoot, userHome: home, layers }),
      };
    };

    const seed = await loadEnvironment(project);
    host = createHost({
      config: seed.config,
      provider,
      policy: seed.policy,
      configLayers: seed.layers,
      configStore: seed.store,
      loadEnvironment,
      permissionControl: true,
      interactive: true,
      permission: createPermissionContext('workspace-write', 'policy', {
        filesystemRead: 'full',
        filesystemWrite: 'full',
        network: 'full',
        process: 'full',
      }),
    });

    const client = {
      notify() {},
      async request(method: string, params: unknown) {
        if (method === 'approval.request') {
          const p = params as { tool?: string };
          const tool = p.tool ?? '';
          approvalRequests.push({ tool });
          return { decision: tool === 'write' ? 'deny' : 'allow' };
        }
        throw new Error(`unexpected request: ${method}`);
      },
    };

    const created = await host.handle({ method: 'session.create', params: {} }, client) as { sessionId: string };
    const sessionId = created.sessionId;

    // Run 1: read multiple files inside run_code; raw body must NOT appear in next model request.
    await host.handle({ method: 'run.start', params: { sessionId, input: 'summarize txt files' } }, client);
    const secondReq = requests[1];
    assert.ok(secondReq !== undefined, 'expected second model request with run_code result');
    const serializedSecondReq = JSON.stringify(secondReq.messages);
    assert.ok(!serializedSecondReq.includes(secretBody), 'raw nested file body leaked into model context');
    const toolMsg1 = secondReq.messages.find((m) => m.role === 'tool' && m.id === 'rc-1') as { content?: { text?: string; callsSummary?: { totalCalls: number } } } | undefined;
    assert.ok(toolMsg1?.content?.text !== undefined, `expected run_code tool result: ${serializedSecondReq}`);
    const summary1 = JSON.parse(toolMsg1.content.text) as { fileCount: number; totalLines: number };
    assert.deepEqual(summary1, { fileCount: 2, totalLines: 5 });
    assert.equal(toolMsg1.content.callsSummary?.totalCalls, 3);

    // Run 2: nested write inside run_code triggers real approval.request; denial prevents write.
    await host.handle({ method: 'run.start', params: { sessionId, input: 'attempt write' } }, client);
    assert.ok(approvalRequests.some((entry) => entry.tool === 'write'), `expected approval.request for nested write, got ${JSON.stringify(approvalRequests)}`);
    const lastReq = requests.at(-1);
    const toolMsg2 = lastReq?.messages.find((m) => m.role === 'tool' && m.id === 'rc-2') as { content?: { text?: string } } | undefined;
    assert.ok(toolMsg2?.content?.text?.includes('denied:'), `expected denial error returned to script: ${JSON.stringify(toolMsg2)}`);
  } finally {
    await host?.release();
    if (previousHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  }
});
