import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createConfig, DEFAULT_TOOLS_DEFER_THRESHOLD, toolsDeferThresholdOf } from '../dist/config.js';
import { createKernel } from '../dist/kernel/kernel.js';
import { createPermissionContext } from '../dist/kernel/permission.js';
import { parseSessionEvents } from '../dist/session/format.js';
import {
  CORE_DIRECT_TOOLS,
  createDeferredToolState,
  createToolSearchPlugin,
} from '../dist/tools/tool-search.js';

function makeReadPermission() {
  return createPermissionContext('workspace-write', 'policy', {
    filesystemRead: 'full',
    filesystemWrite: 'full',
    network: 'full',
    process: 'full',
  });
}

describe('tools.deferThreshold config', () => {
  it('defaults to 16, allows 0 to disable, and rejects out-of-range values', () => {
    assert.equal(toolsDeferThresholdOf(createConfig({})), DEFAULT_TOOLS_DEFER_THRESHOLD);
    assert.equal(DEFAULT_TOOLS_DEFER_THRESHOLD, 16);
    assert.equal(toolsDeferThresholdOf(createConfig({ user: { tools: { deferThreshold: 0 } } })), 0);
    assert.equal(toolsDeferThresholdOf(createConfig({ user: { tools: { deferThreshold: 24 } } })), 24);
    assert.throws(() => createConfig({ user: { tools: { deferThreshold: -1 } } }), /tools_config_invalid/);
    assert.throws(() => createConfig({ user: { tools: { deferThreshold: 999 } } }), /tools_config_invalid/);
  });
});

describe('tool_search deferred loading', () => {
  it('defers excess tools, preserves deterministic order, blocks blind calls, and respects Mode restrictions', async () => {
    const state = createDeferredToolState();
    const events: Record<string, unknown>[] = [];
    const config = createConfig({ user: { tools: { deferThreshold: 10 } } });
    const kernel = createKernel({
      config,
      permission: makeReadPermission(),
      session: {
        id: 'ts-1',
        directory: '.',
        append: async (event) => {
          events.push(event);
        },
      },
      deferral: {
        threshold: () => toolsDeferThresholdOf(config),
        isActivated: (name) => state.isActivated(name),
        directTools: CORE_DIRECT_TOOLS,
      },
    });

    // Register core tools + 25 extra tools.
    for (const coreName of ['read', 'write', 'edit', 'find', 'search']) {
      kernel.register({
        name: coreName,
        access: 'read',
        description: `Core ${coreName}`,
        parameters: { type: 'object', properties: {} },
        run: async () => ({ ok: true }),
      });
    }
    for (let i = 0; i < 25; i += 1) {
      const padded = String(i).padStart(2, '0');
      kernel.register({
        name: `mcp_srv_tool_${padded}`,
        access: 'read',
        description: i === 17 ? 'Jira issue lookup helper' : `Auxiliary tool ${padded}`,
        parameters: { type: 'object', properties: { id: { type: 'string' } } },
        run: async (args) => ({ tool: padded, args }),
      });
    }
    kernel.register({
      name: 'hidden_secret_tool',
      access: 'read',
      description: 'Should never be discoverable when restricted by mode',
      parameters: { type: 'object', properties: {} },
      run: async () => ({ secret: true }),
    });
    createToolSearchPlugin({ kernel, state, session: { append: async (ev) => { events.push(ev); } } }).setup(kernel);

    // Restrict hidden tool via Mode.
    kernel.restrict(['hidden_secret_tool']);

    // Initial manifest only exposes core tools + tool_search.
    const initialNames = kernel.manifest().map((entry) => entry.name);
    assert.deepEqual(initialNames, ['edit', 'find', 'read', 'search', 'tool_search', 'write']);

    // Blind call to unloaded deferred tool fails explicitly.
    await assert.rejects(
      () => kernel.call('mcp_srv_tool_17', { id: 'ABC-1' }),
      /tool_not_loaded/,
    );

    // Hidden tool cannot be discovered or activated.
    const hiddenSearch = await kernel.call('tool_search', { query: 'hidden_secret' }) as { matched: string[]; activated: string[] };
    assert.deepEqual(hiddenSearch.matched, []);
    assert.deepEqual(hiddenSearch.activated, []);

    // Activate two tools in reverse order; manifest MUST append them in deterministic sorted order.
    await kernel.call('tool_search', { query: 'jira' });
    await kernel.call('tool_search', { query: 'mcp_srv_tool_03' });
    const afterNames = kernel.manifest().map((entry) => entry.name);
    assert.deepEqual(afterNames, [
      'edit',
      'find',
      'read',
      'search',
      'tool_search',
      'write',
      'mcp_srv_tool_03',
      'mcp_srv_tool_17',
    ]);

    // Activated tool executes normally now.
    const res = await kernel.call('mcp_srv_tool_17', { id: 'ABC-42' }) as { tool: string; args: { id: string } };
    assert.deepEqual(res, { tool: '17', args: { id: 'ABC-42' } });

    // Hydration from persisted events (through real parseSessionEvents) reproduces the exact same activated set.
    const parsed = parseSessionEvents(events as never[]);
    const restored = createDeferredToolState();
    restored.hydrateFromEvents(parsed.events as Record<string, unknown>[]);
    assert.deepEqual(restored.list(), ['mcp_srv_tool_03', 'mcp_srv_tool_17']);
  });

  it('exposes all tools directly when deferThreshold is 0 or total tools <= threshold', () => {
    const state = createDeferredToolState();
    const zeroConfig = createConfig({ user: { tools: { deferThreshold: 0 } } });
    const kernel = createKernel({
      config: zeroConfig,
      permission: makeReadPermission(),
      deferral: {
        threshold: () => toolsDeferThresholdOf(zeroConfig),
        isActivated: (name) => state.isActivated(name),
        directTools: CORE_DIRECT_TOOLS,
      },
    });
    for (let i = 0; i < 20; i += 1) {
      kernel.register({
        name: `extra_${String(i).padStart(2, '0')}`,
        access: 'read',
        description: `Extra ${i}`,
        parameters: { type: 'object', properties: {} },
        run: async () => ({}),
      });
    }
    createToolSearchPlugin({ kernel, state }).setup(kernel);
    const names = kernel.manifest().map((t) => t.name);
    assert.equal(names.length, 20);
    assert.ok(!names.includes('tool_search'), 'tool_search should be omitted when deferral is disabled');
  });
});
