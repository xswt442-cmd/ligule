// 将五层配置合并为只读快照。`LAYER_ORDER` 按优先级从低到高排列，后续层覆盖前序层。
// 文件和命令行参数由加载器读取；Kernel 只接收已合并配置。
import { DEFAULT_CODEMODE_CONFIG } from './codemode/config.js';
import { KernelError } from './errors.js';

// 配置层优先级：用户、项目共享、项目本地、命令行参数、管理端。
export const LAYER_ORDER = ['user', 'project', 'local', 'flag', 'managed'] as const;
export type ConfigLayer = typeof LAYER_ORDER[number];
export type ConfigSnapshot = Readonly<Record<string, unknown>>;

// 只有普通对象按字段递归合并；日期时间等类实例整体替换，避免丢失其内部值。
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const UNSAFE_CONFIG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function assertSafeConfigValue(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) assertSafeConfigValue(item);
    return;
  }
  if (isPlainObject(value)) {
    for (const key of Object.getOwnPropertyNames(value)) {
      if (UNSAFE_CONFIG_KEYS.has(key)) {
        throw new KernelError('config_key_unsafe', { detail: key });
      }
      assertSafeConfigValue(value[key]);
    }
  }
}

function mergeValidatedInto(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(source)) {
    if (isPlainObject(value) && isPlainObject(target[key])) mergeValidatedInto(target[key], value);
    else target[key] = structuredClone(value);
  }
}

// 嵌套对象按键合并，数组和标量整体替换，避免拼接出任何配置层都未声明的数组。
// 同一函数也用于合并单层中的多条命令行覆盖。
export function mergeInto(target: Record<string, unknown>, source: Record<string, unknown>): void {
  // 拒绝 `__proto__`、`constructor`、`prototype` 键，防止不可信的项目配置修改对象原型并影响后续权限判定。
  assertSafeConfigValue(source);
  mergeValidatedInto(target, source);
}

function deepFreeze(value: unknown): unknown {
  if (isPlainObject(value) || Array.isArray(value)) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

function ruleIdentity(value: unknown): string | undefined {
  if (!isPlainObject(value) || typeof value.tool !== 'string'
    || (value.match !== undefined && typeof value.match !== 'string')
    || (value.target !== undefined && value.target !== 'file' && value.target !== 'workspace')
    || (value.path !== undefined && typeof value.path !== 'string')
    || (value.argsHash !== undefined && typeof value.argsHash !== 'string')) return undefined;
  return JSON.stringify([value.tool, value.match ?? '', value.target ?? '', value.path ?? '', value.argsHash ?? '']);
}

function decisionRank(value: unknown): number {
  if (!isPlainObject(value)) return 0;
  return value.decision === 'deny' ? 2 : value.decision === 'ask' ? 1 : 0;
}

/** 按优先级从高到低合并规则，同一工具和匹配条件只保留一项判定。 */
export function mergePolicyRules(layers: readonly { readonly source: string; readonly rules: readonly unknown[] }[]): {
  readonly rules: unknown[];
  readonly sources: string[];
} {
  const selected = new Map<string, { rule: unknown; source: string; rank: number }>();
  for (const layer of layers) {
    const withinLayer = new Map<string, { rule: unknown; rank: number }>();
    layer.rules.forEach((rule, index) => {
      const identity = ruleIdentity(rule) ?? `invalid:${layer.source}:${index}`;
      const rank = decisionRank(rule);
      const existing = withinLayer.get(identity);
      if (existing === undefined) withinLayer.set(identity, { rule, rank });
      else if (rank > existing.rank) withinLayer.set(identity, { rule, rank });
    });
    for (const [identity, entry] of withinLayer) {
      if (!selected.has(identity)) selected.set(identity, { ...entry, source: layer.source });
    }
  }
  const entries = [...selected.values()];
  return { rules: entries.map((entry) => entry.rule), sources: entries.map((entry) => entry.source) };
}

export function createConfig(layers: unknown): ConfigSnapshot {
  if (!isPlainObject(layers)) throw new KernelError('config_layers_must_be_object');
  for (const name of Object.keys(layers)) {
    // 未知配置层会导致整层被忽略，因此必须立即返回错误。
    if (!LAYER_ORDER.some((layer) => layer === name)) throw new KernelError('config_layer_unknown');
    if (layers[name] !== undefined && !isPlainObject(layers[name])) throw new KernelError('config_layer_must_be_object');
  }
  const snapshot: Record<string, unknown> = {};
  for (const name of LAYER_ORDER) {
    const layer = layers[name];
    if (layer !== undefined) {
      if (!isPlainObject(layer)) throw new KernelError('config_layer_must_be_object');
      mergeInto(snapshot, layer);
    }
  }
  if (isPlainObject(snapshot.policy)) {
    const rules = [...LAYER_ORDER].reverse().flatMap((source) => {
      const layer = layers[source];
      if (!isPlainObject(layer) || !isPlainObject(layer.policy) || !Array.isArray(layer.policy.rules)) return [];
      return [{ source, rules: layer.policy.rules }];
    });
    if (rules.length > 0) snapshot.policy.rules = mergePolicyRules(rules).rules;
    // 语义标记必须与它解释的那一档来自同一层：上层只写 `mode` 时不能继承下层留下的
    // `semantics`，否则旧文件里的 `never` 会被读成新语义的“跳过审批”。
    const modeLayer = [...LAYER_ORDER].reverse().find((name) => {
      const layer = layers[name];
      return isPlainObject(layer) && isPlainObject(layer.policy) && layer.policy.mode !== undefined;
    });
    const semantics = modeLayer === undefined
      ? undefined
      : ((layers[modeLayer] as Record<string, unknown>).policy as Record<string, unknown> | undefined)?.semantics;
    if (semantics === undefined) delete snapshot.policy.semantics;
    else snapshot.policy.semantics = semantics;
  }
  // 不可信的项目配置层不得开启长期记忆抽取，也不得覆盖保留/注入/调度参数。
  for (const name of ['project', 'local'] as const) {
    const layer = layers[name];
    if (!isPlainObject(layer) || !isPlainObject(layer.memory)) continue;
    for (const key of ['maxUnusedDays', 'maxIndexBytes', 'idleDelayMs', 'extractBatchLimit']) {
      if (layer.memory[key] !== undefined) {
        throw new KernelError('memory_config_untrusted_layer', {
          detail: `memory.${key} cannot be set in the ${name} configuration layer`,
        });
      }
    }
  }
  if (isPlainObject(snapshot.memory) && snapshot.memory.enabled === true) {
    let trustedEnabled = false;
    for (const name of ['user', 'flag', 'managed'] as const) {
      const layer = layers[name];
      if (isPlainObject(layer) && isPlainObject(layer.memory) && typeof layer.memory.enabled === 'boolean') {
        trustedEnabled = layer.memory.enabled;
      }
    }
    if (!trustedEnabled) snapshot.memory.enabled = false;
  }
  // 不可信的项目配置层只能收紧或禁用 `[codemode]`，不得调高超时、内存或调用次数上限。
  let trustedCodemodeEnabled = DEFAULT_CODEMODE_CONFIG.enabled;
  let trustedMaxTimeoutMs = DEFAULT_CODEMODE_CONFIG.maxTimeoutMs;
  let trustedMemoryLimitBytes = DEFAULT_CODEMODE_CONFIG.memoryLimitBytes;
  let trustedMaxCallsPerRun = DEFAULT_CODEMODE_CONFIG.maxCallsPerRun;
  for (const name of ['user', 'flag', 'managed'] as const) {
    const layer = layers[name];
    if (!isPlainObject(layer) || !isPlainObject(layer.codemode)) continue;
    if (typeof layer.codemode.enabled === 'boolean') trustedCodemodeEnabled = layer.codemode.enabled;
    if (typeof layer.codemode.maxTimeoutMs === 'number') trustedMaxTimeoutMs = layer.codemode.maxTimeoutMs;
    if (typeof layer.codemode.memoryLimitBytes === 'number') trustedMemoryLimitBytes = layer.codemode.memoryLimitBytes;
    if (typeof layer.codemode.maxCallsPerRun === 'number') trustedMaxCallsPerRun = layer.codemode.maxCallsPerRun;
  }
  for (const name of ['project', 'local'] as const) {
    const layer = layers[name];
    if (!isPlainObject(layer) || !isPlainObject(layer.codemode)) continue;
    const cm = layer.codemode;
    if (typeof cm.maxTimeoutMs === 'number' && cm.maxTimeoutMs > trustedMaxTimeoutMs) {
      throw new KernelError('codemode_config_untrusted_layer', {
        detail: `codemode.maxTimeoutMs in ${name} layer (${cm.maxTimeoutMs}) exceeds trusted limit (${trustedMaxTimeoutMs})`,
      });
    }
    if (typeof cm.memoryLimitBytes === 'number' && cm.memoryLimitBytes > trustedMemoryLimitBytes) {
      throw new KernelError('codemode_config_untrusted_layer', {
        detail: `codemode.memoryLimitBytes in ${name} layer (${cm.memoryLimitBytes}) exceeds trusted limit (${trustedMemoryLimitBytes})`,
      });
    }
    if (typeof cm.maxCallsPerRun === 'number' && cm.maxCallsPerRun > trustedMaxCallsPerRun) {
      throw new KernelError('codemode_config_untrusted_layer', {
        detail: `codemode.maxCallsPerRun in ${name} layer (${cm.maxCallsPerRun}) exceeds trusted limit (${trustedMaxCallsPerRun})`,
      });
    }
  }
  if (isPlainObject(snapshot.codemode) && snapshot.codemode.enabled === true && !trustedCodemodeEnabled) {
    snapshot.codemode.enabled = false;
  }
  if (isPlainObject(snapshot.tools) && snapshot.tools.deferThreshold !== undefined) {
    const threshold = snapshot.tools.deferThreshold;
    if (typeof threshold !== 'number' || !Number.isSafeInteger(threshold) || threshold < 0 || threshold > 500) {
      throw new KernelError('tools_config_invalid', {
        detail: 'tools.deferThreshold must be an integer between 0 and 500',
      });
    }
  }
  // 不可信的项目配置层禁止隐式声明可执行 LSP 命令或参数，也不能把可信层禁用的 `[lsp].enabled` 重新开启。
  let trustedLspEnabled = true;
  for (const name of ['user', 'flag', 'managed'] as const) {
    const layer = layers[name];
    if (isPlainObject(layer) && isPlainObject(layer.lsp) && typeof layer.lsp.enabled === 'boolean') {
      trustedLspEnabled = layer.lsp.enabled;
    }
  }
  for (const name of ['project', 'local'] as const) {
    const layer = layers[name];
    if (!isPlainObject(layer) || !isPlainObject(layer.lsp)) continue;
    if (layer.lsp.servers !== undefined) {
      throw new KernelError('lsp_config_untrusted_layer', {
        detail: `lsp.servers cannot be declared in the ${name} configuration layer`,
      });
    }
  }
  if (isPlainObject(snapshot.lsp) && snapshot.lsp.enabled === true && !trustedLspEnabled) {
    snapshot.lsp.enabled = false;
  }
  // 不可信的项目配置层不得开启 `[team]` 或 `[forge]`（可显式关闭），也不得声明自定义 Forge 主机或 Worktree 根目录。
  let trustedTeamEnabled = false;
  let trustedForgeEnabled = false;
  for (const name of ['user', 'flag', 'managed'] as const) {
    const layer = layers[name];
    if (!isPlainObject(layer)) continue;
    if (isPlainObject(layer.team) && typeof layer.team.enabled === 'boolean') {
      trustedTeamEnabled = layer.team.enabled;
    }
    if (isPlainObject(layer.forge) && typeof layer.forge.enabled === 'boolean') {
      trustedForgeEnabled = layer.forge.enabled;
    }
  }
  for (const name of ['project', 'local'] as const) {
    const layer = layers[name];
    if (!isPlainObject(layer)) continue;
    if (isPlainObject(layer.forge) && layer.forge.providers !== undefined) {
      throw new KernelError('forge_config_untrusted_layer', {
        detail: `forge.providers cannot be declared in the ${name} configuration layer`,
      });
    }
    if (isPlainObject(layer.worktree) && layer.worktree.rootDir !== undefined) {
      throw new KernelError('worktree_config_untrusted_layer', {
        detail: `worktree.rootDir cannot be declared in the ${name} configuration layer`,
      });
    }
  }
  if (isPlainObject(snapshot.team) && snapshot.team.enabled === true && !trustedTeamEnabled) {
    snapshot.team.enabled = false;
  }
  if (isPlainObject(snapshot.forge) && snapshot.forge.enabled === true && !trustedForgeEnabled) {
    snapshot.forge.enabled = false;
  }
  if (isPlainObject(snapshot.worktree) && snapshot.worktree.rootDir !== undefined) {
    if (typeof snapshot.worktree.rootDir !== 'string' || snapshot.worktree.rootDir.trim() === '') {
      throw new KernelError('worktree_config_invalid', {
        detail: 'worktree.rootDir must be a non-empty directory path',
      });
    }
  }
  if (isPlainObject(snapshot.forge) && snapshot.forge.providers !== undefined) {
    if (!Array.isArray(snapshot.forge.providers)) {
      throw new KernelError('forge_config_invalid', {
        detail: 'forge.providers must be an array',
      });
    }
    for (const entry of snapshot.forge.providers) {
      if (!isPlainObject(entry)
        || (entry.forge !== 'github' && entry.forge !== 'gitlab')
        || typeof entry.host !== 'string' || entry.host.trim() === ''
        || typeof entry.baseUrl !== 'string' || entry.baseUrl.trim() === ''
        || (entry.tokenEnv !== undefined && (typeof entry.tokenEnv !== 'string' || entry.tokenEnv.trim() === ''))) {
        throw new KernelError('forge_config_invalid', {
          detail: 'each forge.providers entry requires forge ("github"|"gitlab"), non-empty host, and non-empty baseUrl',
        });
      }
      let parsed: URL;
      try {
        parsed = new URL(entry.baseUrl);
      } catch {
        throw new KernelError('forge_config_invalid', {
          detail: `invalid forge.providers baseUrl: ${entry.baseUrl}`,
        });
      }
      const lowerHost = parsed.hostname.toLowerCase();
      const isLoopback = lowerHost === '127.0.0.1' || lowerHost === 'localhost' || lowerHost === '::1' || lowerHost === '[::1]';
      if (parsed.username !== '' || parsed.password !== '' || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback))) {
        throw new KernelError('forge_config_invalid', {
          detail: `forge.providers baseUrl must use HTTPS (or loopback HTTP) without userinfo: ${entry.baseUrl}`,
        });
      }
    }
  }
  deepFreeze(snapshot);
  return snapshot;
}

/**
 * Default number of deferrable tools (e.g. MCP and custom tools) above which deferred tool search activates.
 *
 * @experimental Introduced in v0.1.7; contract may evolve before v0.2.0.
 */
export const DEFAULT_TOOLS_DEFER_THRESHOLD = 16;

/**
 * Read `[tools].deferThreshold` from a merged `ConfigSnapshot` (`0` disables deferral).
 *
 * @experimental Introduced in v0.1.7; contract may evolve before v0.2.0.
 */
export function toolsDeferThresholdOf(config: Readonly<Record<string, unknown>>): number {
  const tools = config.tools;
  if (tools === undefined) return DEFAULT_TOOLS_DEFER_THRESHOLD;
  if (!isPlainObject(tools)) {
    throw new KernelError('tools_config_invalid', { detail: 'tools configuration must be a table' });
  }
  const value = tools.deferThreshold;
  if (value === undefined) return DEFAULT_TOOLS_DEFER_THRESHOLD;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 500) {
    throw new KernelError('tools_config_invalid', {
      detail: 'tools.deferThreshold must be an integer between 0 and 500',
    });
  }
  return value;
}
