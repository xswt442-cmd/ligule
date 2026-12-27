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
import { prefixDigestOf, staticSystemPrefixOf } from '../dist/kernel/prompt.js';
import { minimalPlugin } from '../dist/index.js';
import { testHostProvider } from './helpers/provider.ts';

test('Host defers 30+ custom tools, activates via tool_search, and keeps tools_hash stable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ligule-host-deferred-'));
  const home = join(root, 'home');
  const project = join(root, 'project');
  await mkdir(home, { recursive: true });
  await mkdir(join(project, '.ligule', 'sessions'), { recursive: true });
  await writeFile(join(project, '.ligule', 'config.toml'), '[policy]\nmode = "auto"\n[tools]\ndeferThreshold = 16\n', 'utf8');

  const previousHome = process.env.LIGULE_HOME;
  process.env.LIGULE_HOME = home;
  let host: Host | undefined;

  try {
    const requests: ModelRequest[] = [];
    const provider = testHostProvider({
      capabilities: MESSAGES_CAPABILITIES,
      model: 'host-deferred-test',
      async *stream(request: ModelRequest) {
        requests.push(request);
        const userAt = request.messages.findLastIndex((m) => m.role === 'user');
        const turnMessages = request.messages.slice(userAt + 1);
        const toolResults = turnMessages.filter((m) => m.role === 'tool');

        if (userAt === 0 && toolResults.length === 0) {
          yield { type: 'tool-call', id: 'ts-1', name: 'tool_search', args: { query: 'telemetry_query' } };
          return;
        }
        if (userAt === 0 && toolResults.length === 1) {
          yield { type: 'tool-call', id: 'tq-1', name: 'custom_telemetry_query', args: { metric: 'cpu' } };
          return;
        }
        yield { type: 'text', text: 'done' };
      },
    });

    const customToolPlugin = {
      name: 'many-custom-tools',
      setup(kernel: { register(tool: unknown): () => void }) {
        const cleanups: (() => void)[] = [];
        for (let i = 0; i < 30; i += 1) {
          const name = i === 12 ? 'custom_telemetry_query' : `custom_ext_tool_${String(i).padStart(2, '0')}`;
          cleanups.push(kernel.register({
            name,
            access: 'read',
            description: i === 12 ? 'Query runtime telemetry metrics' : `Custom extension utility ${i}`,
            parameters: { type: 'object', properties: { metric: { type: 'string' } } },
            run: async (args: unknown) => ({ ok: true, name, args }),
          }));
        }
        return () => {
          for (const dispose of cleanups) dispose();
        };
      },
    };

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
      plugins: [minimalPlugin, customToolPlugin],
      permissionControl: true,
      permission: createPermissionContext('workspace-write', 'policy', {
        filesystemRead: 'full',
        filesystemWrite: 'full',
        network: 'full',
        process: 'full',
      }),
    });

    const client = {
      notify() {},
      async request(method: string) {
        throw new Error(`unexpected request: ${method}`);
      },
    };

    const created = await host.handle({ method: 'session.create', params: { mode: 'full' } }, client) as { sessionId: string };
    const sessionId = created.sessionId;

    // Run 1: searches and activates custom_telemetry_query, then invokes it on the next round.
    await host.handle({ method: 'run.start', params: { sessionId, input: 'check telemetry' } }, client);

    const firstTools = (requests[0]?.tools ?? []).map((t) => (t as { name?: string; function?: { name?: string } }).name ?? (t as { function?: { name?: string } }).function?.name ?? '');
    assert.ok(firstTools.includes('tool_search'), `expected tool_search in initial manifest: ${firstTools.join(',')}`);
    assert.ok(!firstTools.includes('custom_telemetry_query'), 'deferred tool must not be exposed on first turn');
    const leakedCustom = firstTools.filter((name) => name.startsWith('custom_'));
    assert.deepEqual(leakedCustom, [], `expected all 30 custom tools to be deferred on first turn, got: ${leakedCustom.join(',')}`);

    const secondTools = (requests[1]?.tools ?? []).map((t) => (t as { name?: string; function?: { name?: string } }).name ?? (t as { function?: { name?: string } }).function?.name ?? '');
    assert.ok(secondTools.includes('custom_telemetry_query'), `expected activated tool in second turn: ${secondTools.join(',')}`);

    const thirdTools = requests[2]?.tools ?? [];
    const hash2 = prefixDigestOf(staticSystemPrefixOf(requests[1]?.system ?? ''), requests[1]?.tools ?? []).toolsHash;
    const hash3 = prefixDigestOf(staticSystemPrefixOf(requests[2]?.system ?? ''), thirdTools).toolsHash;
    assert.equal(hash2, hash3, 'tools_hash must stay identical across turns without new activations');

    // Run 2: no new activation -> tools_hash remains identical!
    await host.handle({ method: 'run.start', params: { sessionId, input: 'follow up' } }, client);
    const hash4 = prefixDigestOf(staticSystemPrefixOf(requests[3]?.system ?? ''), requests[3]?.tools ?? []).toolsHash;
    assert.equal(hash3, hash4, 'tools_hash must remain constant on subsequent run without new activations');

    // Run 3: close and reopen session from persisted JSONL -> activated tool must still be hydrated in manifest!
    await host.handle({ method: 'session.close', params: { sessionId } }, client);
    await host.handle({ method: 'session.open', params: { sessionId } }, client);
    await host.handle({ method: 'run.start', params: { sessionId, input: 'after reopen' } }, client);
    const reopenedTools = (requests[4]?.tools ?? []).map((t) => (t as { name?: string; function?: { name?: string } }).name ?? (t as { function?: { name?: string } }).function?.name ?? '');
    assert.ok(reopenedTools.includes('custom_telemetry_query'), `expected activated tool hydrated after reopen: ${reopenedTools.join(',')}`);
  } finally {
    await host?.release();
    if (previousHome === undefined) delete process.env.LIGULE_HOME;
    else process.env.LIGULE_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  }
});
