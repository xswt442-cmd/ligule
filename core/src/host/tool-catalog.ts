import { createMcpRegistry, mcpServerConfigs } from '../capability/mcp.js';
import { browserToolPolicy } from '../capability/browser-policy.js';
import { KernelError } from '../errors.js';
import { createKernel, type Kernel } from '../kernel/kernel.js';
import { loadAssembly, type Plugin } from '../kernel/assembly.js';
import type { ModeDirectories } from '../kernel/modes.js';
import type { ConfigSnapshot } from '../kernel/config.js';
import type { PolicyMode } from '../kernel/policy.js';
import type { PolicyRule } from '../kernel/config-edit.js';
import { createDecisionChain } from '../kernel/policy.js';
import type { SkillRegistry } from '../kernel/skills.js';
import { createMcpPlugin } from '../tools/mcp.js';
import { createTodoWritePlugin } from '../tools/todo-write.js';
import { createReadImagePlugin } from '../tools/read-image.js';
import { createReadDocumentPlugin } from '../tools/read-document.js';
import { createPresentPlugin } from '../tools/present.js';
import { createScreenshotPlugin } from '../tools/screenshot.js';
import { createAskUserPlugin } from '../tools/ask-user.js';
import { createSkillPlugin } from '../tools/skill.js';
import { DEFAULT_PERMISSION_CONTEXT } from '../kernel/permission.js';
import { workspaceIdentity } from '../kernel/workspace.js';
import { memoryConfigOf } from '../memory/config.js';
import { createCompactPlugin } from '../tools/compact.js';
import { createMemoryPlugin } from '../tools/memory.js';
import { createCodeModePlugin } from '../tools/code-mode.js';
import { createLspPlugin } from '../tools/lsp.js';
import { createTeamTools } from '../tools/team.js';
import { createForgeTool } from '../tools/forge.js';
import { createDefaultForgeService } from '../runtime/default-providers.js';
import { lspConfigOf } from '../lsp/config.js';
import { createLspService } from '../lsp/manager.js';
import { createDeferredToolState, createToolSearchPlugin } from '../tools/tool-search.js';
import { toolsDeferThresholdOf } from '../config.js';
import { codemodeConfigOf } from '../codemode/config.js';
import { createSubagentPlugin } from '../tools/subagent.js';
import { managedProcessPlugin, createManagedProcessRegistry } from '../capability/managed-process.js';
import type { HostProvider } from './provider.js';

interface SettingsToolCatalogOptions {
  readonly config: ConfigSnapshot;
  readonly provider: HostProvider;
  readonly policy?: { readonly mode?: PolicyMode; readonly rules?: PolicyRule[] };
  readonly directory: string;
  readonly modePaths?: ModeDirectories;
  readonly skills: SkillRegistry;
  readonly plugins: readonly Plugin<Kernel>[];
  readonly customToolPlugin?: Plugin<Kernel>;
  readonly searchPlugin?: Plugin<Kernel>;
  readonly mcpConfigs: ReturnType<typeof mcpServerConfigs>;
  readonly interactive: boolean;
}

export async function settingsToolCatalog({ config, provider, policy, directory, modePaths, skills, plugins,
  customToolPlugin, searchPlugin, mcpConfigs, interactive }: SettingsToolCatalogOptions): Promise<ReturnType<Kernel['catalog']>> {
  const kernel = createKernel({ config });
  const mcp = createMcpRegistry(mcpConfigs, { toolPolicy: browserToolPolicy });
  const managedProcesses = createManagedProcessRegistry();
  const basePlugins: Plugin<Kernel>[] = [
    ...plugins,
    ...(searchPlugin === undefined ? [] : [searchPlugin]),
    ...(skills.skills.length === 0 ? [] : [createSkillPlugin(skills, () => mcpConfigs.map((server) => server.name))]),
    createMcpPlugin(mcp),
  ];
  const lspService = createLspService({ config: lspConfigOf(config) });
  const catalogPlugins: Plugin<Kernel>[] = [
    ...basePlugins,
    createTodoWritePlugin(),
    createReadImagePlugin(),
    createReadDocumentPlugin(),
    createPresentPlugin(),
    createScreenshotPlugin(),
    managedProcessPlugin(managedProcesses),
    createCompactPlugin({
      compaction: () => null,
      session: { read: async () => [] },
      directory,
      id: 'settings-catalog',
    }),
    ...(memoryConfigOf(config).enabled
      ? [createMemoryPlugin({
          config: memoryConfigOf(config),
          workspaceIdentity: workspaceIdentity(directory),
          currentPermission: () => DEFAULT_PERMISSION_CONTEXT,
        })]
      : []),
    ...(codemodeConfigOf(config).enabled
      ? [createCodeModePlugin({
          kernel,
          config: codemodeConfigOf(config),
          sessionDirectory: directory,
        })]
      : []),
    ...(lspService.enabled
      ? [createLspPlugin({ lspService, lspConfig: lspConfigOf(config) })]
      : []),
    ...(typeof config.team === 'object' && config.team !== null && (config.team as Record<string, unknown>).enabled === true
      ? [createTeamTools({
          taskStore: {
            createTask: () => { throw new KernelError('settings_catalog_not_executable'); },
            updateTask: () => { throw new KernelError('settings_catalog_not_executable'); },
            getTask: () => { throw new KernelError('settings_catalog_not_executable'); },
            listTasks: () => { throw new KernelError('settings_catalog_not_executable'); },
          },
          messageBoard: {
            sendMessage: () => { throw new KernelError('settings_catalog_not_executable'); },
            readMessages: () => { throw new KernelError('settings_catalog_not_executable'); },
          },
          teamId: 'settings-catalog',
          sessionId: 'settings-catalog',
        })]
      : []),
    ...(typeof config.forge === 'object' && config.forge !== null && (config.forge as Record<string, unknown>).enabled === true
      ? [createForgeTool({ forgeService: createDefaultForgeService(config) })]
      : []),
    ...(toolsDeferThresholdOf(config) > 0
      ? [createToolSearchPlugin({ kernel, state: createDeferredToolState() })]
      : []),
    ...(interactive ? [createAskUserPlugin({ ask: async () => { throw new KernelError('settings_catalog_not_executable'); } })] : []),
    createSubagentPlugin({
      config,
      provider,
      chain: createDecisionChain({ mode: policy?.mode ?? 'ask', rules: policy?.rules ?? [] }),
      prompt: { staticPrefix: '' },
      directory,
      sessionId: 'settings-catalog',
      plugins: basePlugins,
      customToolPlugin,
      modePaths,
    }),
    ...(customToolPlugin === undefined ? [] : [customToolPlugin]),
  ];
  const assembly = loadAssembly(kernel, catalogPlugins);
  try {
    return kernel.catalog();
  } finally {
    assembly.dispose();
    await Promise.all([mcp.close(), managedProcesses.close(), lspService.close()]);
  }
}
