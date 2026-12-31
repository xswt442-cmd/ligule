#!/usr/bin/env node
// CLI 在当前进程中直接调用 Host，不会开启网络端口。
// 默认任务只装载显式选择的工具清单；`host` 命令则以独立进程启动 Host，并等待 stdio 客户端连接。
import { existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import {
  createConfigStore, createHost, createInteractivePermissionContext, createKernel, createPermissionContext, createSessionLog,
  DEFAULT_MODE, detectPermissionCapabilities, discoverSkills, extensionSources, hostProviderFromConfig, isTrusted, KernelError,
  languageOf, listWorkspaceSessions, loadAssembly, loadConfigLayers, loadProjectConfig, minimalPlugin, modeDirectories,
  networkPlugin, openHostRuntimeStorage, providerFromConfig, readRegistry, registryPathOf, serveHost, sessionDirectories, skillDirectories,
  summarizeVerdicts, textOf, type Locale, type PermissionContext,
} from '@ligule/core/tui.js';
import { providerDiagnosticText, runtimeFailureText } from './tui/errors.js';
import { defaultStateDatabasePath, openSqliteDatabase, type SqliteDatabase } from '@ligule/core/durable.js';
import { configureTerminalColors } from './tui/output.js';
import { isPolicyRule, readPersistedPolicyMode, type ConfigSnapshot, type Connection, type ModeDirectories, type PolicyMode, type PolicyRule, type PolicyThresholds } from '@ligule/core/tui.js';
interface CliPolicy extends Record<string, unknown> {
  readonly mode?: PolicyMode;
  readonly rules?: PolicyRule[];
  readonly thresholds?: PolicyThresholds;
}

interface CliConfig extends ConfigSnapshot {
  readonly boundary: string;
  readonly workspaceRoot: string;
  readonly exec?: { readonly shell?: unknown };
  readonly model?: Record<string, unknown>;
  readonly loop?: Record<string, unknown>;
  readonly limits?: Record<string, unknown>;
  readonly policy?: CliPolicy;
  readonly mode?: string;
  readonly prompt?: { readonly static?: string };
  readonly instructions?: Record<string, unknown> & { readonly maxBytes?: number; readonly current?: string };
  readonly ui?: { readonly language?: unknown };
  readonly host?: { readonly sessionDirectory?: unknown };
}

interface CliErrorFields {
  readonly code?: string;
  readonly detail?: string;
  readonly message?: string;
  readonly diagnostics?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorFields(error: unknown): CliErrorFields {
  if (!isRecord(error)) return {};
  return {
    ...(typeof error.code === 'string' ? { code: error.code } : {}),
    ...(typeof error.detail === 'string' ? { detail: error.detail } : {}),
    ...(typeof error.message === 'string' ? { message: error.message } : {}),
    ...(error.diagnostics === undefined ? {} : { diagnostics: error.diagnostics }),
  };
}

function responseRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new KernelError('host_response_invalid');
  return value;
}

function responseString(value: Record<string, unknown>, field: string): string {
  if (typeof value[field] !== 'string') throw new KernelError('host_response_invalid', { detail: `${field} must be a string` });
  return value[field];
}

function responseCount(value: Record<string, unknown>, field: string): number {
  if (typeof value[field] !== 'number' || !Number.isFinite(value[field])) throw new KernelError('host_response_invalid', { detail: `${field} must be a number` });
  return value[field];
}

function policyOf(value: unknown): CliPolicy | undefined {
  if (value === undefined || !isRecord(value)) return undefined;
  // 保存的配置按它自己的语义标记解释：缺少标记的旧 `none`/旧 `never` 只降级为 `ask`，
  // 不会因为这次升级就变成“跳过全部审批”。
  const mode = readPersistedPolicyMode(value.mode, value.semantics);
  if (value.mode !== undefined && mode === undefined) throw new KernelError('policy_mode_unknown');
  let rules: PolicyRule[] | undefined;
  if (value.rules !== undefined) {
    if (!Array.isArray(value.rules) || !value.rules.every(isPolicyRule)) throw new KernelError('policy_rules_invalid');
    rules = value.rules;
  }
  let thresholds: PolicyThresholds | undefined;
  if (value.thresholds !== undefined) {
    if (!isRecord(value.thresholds)
      || typeof value.thresholds.consecutive !== 'number'
      || typeof value.thresholds.total !== 'number') throw new KernelError('policy_thresholds_required');
    thresholds = { consecutive: value.thresholds.consecutive, total: value.thresholds.total };
  }
  return {
    ...(mode === undefined ? {} : { mode }),
    ...(rules === undefined ? {} : { rules }),
    ...(thresholds === undefined ? {} : { thresholds }),
  };
}

const packageValue: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
if (!isRecord(packageValue) || typeof packageValue.version !== 'string') throw new KernelError('cli_package_version_invalid');
const pkg = { version: packageValue.version };
// 随包模式目录与 `dist/` 同级；此相对路径在源码检出和 npm 安装包中保持一致。
const shippedModes = dirname(fileURLToPath(import.meta.resolve('@ligule/core/modes/minimal.toml')));

// `--config a.b=c` 可重复；`--mode <名字>` 和 `--project <根>` 各接受一个值；`--json` 与 `--operator` 不接受值。
// 这些选项都从位置参数中解析。
const flags: string[] = [];
const positional: string[] = [];
const argv = process.argv.slice(2);
let missingConfigValue = false;
let missingLangValue = false;
let missingModeValue = false;
let missingProjectValue = false;
let missingGrantValue = false;
let modeFlag: string | undefined;
let projectFlag: string | undefined;
let grantFlag: string | undefined;
let langFlag: string | undefined;
let jsonFlag = false;
let operatorFlag = false;
let screenCaptureFlag = false;
let fullAccessFlag = false;
let daemonFlag = false;
let detachFlag = false;
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === '--daemon') {
    daemonFlag = true;
    continue;
  }
  if (arg === '--detach') {
    detachFlag = true;
    continue;
  }
  if (arg === '--allow-full-access') {
    fullAccessFlag = true;
    continue;
  }
  if (arg === '--allow-screen-capture') {
    screenCaptureFlag = true;
    continue;
  }
  if (arg === '--operator') {
    operatorFlag = true;
    continue;
  }
  if (arg === '--json') {
    jsonFlag = true;
    continue;
  }
  if (arg === '--lang') {
    const value = argv[index + 1];
    if (value === undefined) {
      missingLangValue = true;
      break;
    }
    langFlag = value;
    index += 1;
    continue;
  }
  if (arg === '--project') {
    // 按项目根过滤列表。选项已出现但没有值时返回错误，不把它当成未指定。
    const value = argv[index + 1];
    if (value === undefined) {
      missingProjectValue = true;
      break;
    }
    projectFlag = value;
    index += 1;
    continue;
  }
  if (arg === '--grant') {
    const value = argv[index + 1];
    if (value === undefined) {
      missingGrantValue = true;
      break;
    }
    grantFlag = value;
    index += 1;
    continue;
  }
  if (arg === '--config' || arg === '--mode') {
    const isEvalGateConfig = arg === '--config'
      && positional[0] === 'eval-gate'
      && positional[1] === 'record';
    if (isEvalGateConfig) {
      positional.push(arg);
      const value = argv[index + 1];
      if (value !== undefined) {
        positional.push(value);
        index += 1;
      }
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined) {
      if (arg === '--config') missingConfigValue = true;
      else missingModeValue = true;
      break;
    }
    if (arg === '--config') flags.push(value);
    else modeFlag = value;
    index += 1;
    continue;
  }
  positional.push(arg);
}
const [command, ...rest] = positional;
const machineRunOutput = jsonFlag && command === 'run';
let invalidLanguage = false;
let locale: Locale | undefined;
try { if (langFlag !== undefined) locale = languageOf(langFlag); } catch { invalidLanguage = true; }

const t = (zh: string, en: string) => textOf(locale ?? languageOf('auto'), zh, en);

function setLocale(config?: CliConfig): Locale {
  locale = languageOf(langFlag ?? config?.ui?.language);
  return locale;
}

function cliConfig(snapshot: ConfigSnapshot, projectRoot: string): CliConfig {
  const boundary = snapshot.boundary;
  if (typeof boundary !== 'string' || boundary === '') throw new KernelError('boundary_required');
  if (snapshot.mode !== undefined && typeof snapshot.mode !== 'string') throw new KernelError('mode_name_invalid', { detail: String(snapshot.mode) });
  const model = isRecord(snapshot.model) ? snapshot.model : undefined;
  const loop = isRecord(snapshot.loop) ? snapshot.loop : undefined;
  const limits = isRecord(snapshot.limits) ? snapshot.limits : undefined;
  const policy = policyOf(snapshot.policy);
  let prompt: CliConfig['prompt'];
  if (snapshot.prompt !== undefined) {
    if (!isRecord(snapshot.prompt) || (snapshot.prompt.static !== undefined && typeof snapshot.prompt.static !== 'string')) {
      throw new KernelError('host_prompt_invalid');
    }
    prompt = { ...(typeof snapshot.prompt.static === 'string' ? { static: snapshot.prompt.static } : {}) };
  }
  let instructions: CliConfig['instructions'];
  if (snapshot.instructions !== undefined) {
    if (!isRecord(snapshot.instructions)) throw new KernelError('instructions_config_invalid');
    if (snapshot.instructions.maxBytes !== undefined && typeof snapshot.instructions.maxBytes !== 'number') {
      throw new KernelError('instructions_max_bytes_required');
    }
    if (snapshot.instructions.current !== undefined && typeof snapshot.instructions.current !== 'string') {
      throw new KernelError('instructions_current_invalid');
    }
    instructions = {
      ...snapshot.instructions,
      ...(typeof snapshot.instructions.maxBytes === 'number' ? { maxBytes: snapshot.instructions.maxBytes } : {}),
      ...(typeof snapshot.instructions.current === 'string' ? { current: snapshot.instructions.current } : {}),
    };
  }
  const ui = isRecord(snapshot.ui) ? { language: snapshot.ui.language } : undefined;
  const host = isRecord(snapshot.host) ? { sessionDirectory: snapshot.host.sessionDirectory } : undefined;
  return Object.freeze({
    ...snapshot,
    boundary,
    workspaceRoot: resolve(projectRoot),
    ...(model === undefined ? {} : { model }),
    ...(loop === undefined ? {} : { loop }),
    ...(limits === undefined ? {} : { limits }),
    ...(policy === undefined ? {} : { policy }),
    ...(typeof snapshot.mode === 'string' ? { mode: snapshot.mode } : {}),
    ...(prompt === undefined ? {} : { prompt }),
    ...(instructions === undefined ? {} : { instructions }),
    ...(ui === undefined ? {} : { ui }),
    ...(host === undefined ? {} : { host }),
  });
}

async function configSnapshot(projectRoot = process.cwd()): Promise<{ config: CliConfig; extensions: Awaited<ReturnType<typeof extensionSources>>; layers: Awaited<ReturnType<typeof loadConfigLayers>> }> {
  const { config: snapshot, extensions, layers } = await loadProjectConfig(projectRoot, flags);
  const config = cliConfig(snapshot, projectRoot);
  setLocale(config);
  return { config, extensions, layers };
}

// `--mode` 优先于配置中的 `mode`；两者都未设置时使用随包的 minimal 模式。
// 将模式名称和搜索目录交给 Host 加载，使启动和运行时切换使用相同规则。
function resolveMode(config: CliConfig, projectRoot = process.cwd()): { modeName: string; modePaths: ModeDirectories } {
  return { modeName: modeFlag ?? config.mode ?? DEFAULT_MODE, modePaths: modeDirectories(projectRoot, shippedModes) };
}

async function fullAccessPermission(config: CliConfig): Promise<PermissionContext> {
  const snapshot = await detectPermissionCapabilities({ shellConfig: config, workspaceRoot: config.workspaceRoot });
  return createPermissionContext('full-access', 'unrestricted', snapshot.capabilities, {
    profiles: snapshot.profiles,
    limitations: [
      ...snapshot.limitations,
      'CLI full-access runs execute local commands as the current OS user without an OS sandbox.',
    ],
  });
}

// Host 可按项目根为多个项目分别加载环境，复用 CLI 启动时相同的配置、提供方、模式和扩展解析逻辑。
// `--mode` 只覆盖本次运行；切换到其他项目时需通过 `session.open` 的 `mode` 参数选择模式。
async function projectEnvironment(projectRoot: string) {
  const { config: snapshot, layers, extensions } = await loadProjectConfig(projectRoot, flags);
  const config = cliConfig(snapshot, projectRoot);
  return {
    config,
    provider: hostProviderFromConfig(config),
    policy: config.policy,
    // 原样传递四层配置；Host 为每个项目创建独立的可写层存储。
    layers,
    modeName: config.mode ?? DEFAULT_MODE,
    modePaths: modeDirectories(projectRoot, shippedModes),
    extensions,
  };
}

async function installedKernel() {
  const { config } = await configSnapshot();
  const kernel = createKernel({ config });
  loadAssembly(kernel, [minimalPlugin, networkPlugin]);
  return kernel;
}

// 错误码供脚本分支判断，后面的文字供终端用户阅读。
function printFailure(code: string, detail?: string, diagnostics?: unknown): void {
  const guidance = runtimeFailureText(code, locale ?? languageOf('auto'));
  const diagnostic = providerDiagnosticText(diagnostics, locale ?? languageOf('auto'));
  console.error([
    guidance === undefined ? (detail === undefined || detail === '' ? code : `${code}: ${detail}`) : `${code}: ${guidance}`,
    ...(diagnostic === undefined ? [] : [diagnostic]),
  ].join('\n'));
  process.exitCode = 1;
}

function formatPolicyCounts(counts: ReturnType<typeof summarizeVerdicts>): string[] {
  return counts.map((item) => {
    const rules = Object.entries(item.rules).map(([rule, count]) => `"${rule}"×${count}`).join(' ');
    const codes = Object.entries(item.codes).map(([code, count]) => `${code}×${count}`).join(' ');
    const levels = Object.entries(item.levels).map(([level, count]) => `${level}×${count}`).join(' ');
    return `${item.capability}  ${t('自动', 'Automatic')} ${item.auto}  ${t('问过', 'Asked')} ${item.asked}  ${t('拒绝', 'Denied')} ${item.denied}`
      + `  ${t('档位', 'Levels')} ${levels}`
      + (rules === '' ? '' : `  ${t('命中规则', 'Matched rules')} ${rules}`)
      + (codes === '' ? '' : `  ${t('错误码', 'Error codes')} ${codes}`);
  });
}

async function kernelOrFail(): Promise<ReturnType<typeof createKernel> | undefined> {
  try {
    return await installedKernel();
  } catch (error: unknown) {
    const fields = errorFields(error);
    printFailure(fields.code ?? 'cli_kernel_failed', fields.detail);
    return undefined;
  }
}

// 在当前进程中通过 Host 协议运行一轮任务，将事件和审批请求交给终端处理。
function printNotification(message: Record<string, unknown>): void {
  const event = isRecord(message.event) ? message.event : undefined;
  if (message.notify === 'delta') {
    if (event?.type === 'text' && typeof event.text === 'string') process.stdout.write(event.text);
    // 将推理内容写入标准错误，标准输出保留给管道另一端的脚本读取。
    if (event?.type === 'reasoning' && typeof event.text === 'string') process.stderr.write(event.text);
  } else if (message.notify === 'event' && event?.kind === 'reasoning') {
    process.stderr.write('\n');
  } else if (message.notify === 'event' && event?.kind === 'assistant') {
    // 只有收到文本内容时才结束输出行，纯工具调用不会留下空行。
    if (event.text !== '') process.stdout.write('\n');
  } else if (message.notify === 'event' && event?.kind === 'tool') {
    const result = isRecord(event.result) ? event.result : {};
    console.log(`· ${String(event.tool ?? '')}: ${result.failed ? String(result.code ?? '') : t('成功', 'ok')}`);
    if (result.failed !== true && (event.tool === 'present' || event.tool === 'subagent')) {
      const body = isRecord(result.content) ? result.content : {};
      const child = isRecord(body.result) ? body.result : {};
      const listed = event.tool === 'present' ? body.artifacts : child.artifacts;
      if (Array.isArray(listed)) {
        for (const artifact of listed) {
          if (isRecord(artifact) && artifact.kind === 'file' && typeof artifact.path === 'string'
            && typeof artifact.sha256 === 'string' && typeof artifact.bytes === 'number') {
            console.log(`  · ${t('交付文件', 'Delivered file')}: ${artifact.path} (${artifact.bytes} B, SHA-256 ${artifact.sha256}; ${t('来源会话', 'source session')} ${String(artifact.sessionId ?? '?')}; ${t('当前状态未复查', 'current state not rechecked')})`);
          }
        }
      }
    }
  } else if (message.notify === 'event' && event?.kind === 'user') {
    // 模板展开后仍显示用户输入的原文，保持终端回显与实际输入一致。
    console.log(`> ${String(event.raw ?? event.text ?? '')}`);
  } else if (message.notify === 'fault') {
    console.error(message.detail === undefined ? message.code : `${message.code}: ${message.detail}`);
  }
}

// 审批在终端中处理。进程启动时就开始读取输入，以免 `echo y | ligule run` 在问题出现前发送的答复丢失。
function terminalApprovals(): { ask(question: string): Promise<string | undefined>; close(): void } {
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  const queued: string[] = [];
  const waiters: Array<(line: string | undefined) => void> = [];
  let ended = false;
  let askChain: Promise<void> = Promise.resolve();
  reader.on('line', (line: string) => {
    const waiter = waiters.shift();
    if (waiter !== undefined) waiter(line);
    else queued.push(line);
  });
  reader.on('close', () => {
    ended = true;
    while (waiters.length > 0) {
      waiters.shift()!(undefined);
    }
  });
  return {
    // 返回 undefined 表示用户未作答，调用方会按拒绝处理。
    ask(question: string): Promise<string | undefined> {
      const run = async (): Promise<string | undefined> => {
        process.stderr.write(question);
        let line: string | undefined;
        if (queued.length > 0) line = queued.shift();
        else if (ended) line = undefined;
        else line = await new Promise<string | undefined>((resolve) => {
          waiters.push(resolve);
        });
        // 终端会回显用户输入的换行；管道输入不会回显，因此需要在这里补一个换行。
        if (!process.stdin.isTTY) process.stderr.write(`${line ?? ''}\n`);
        return line;
      };
      const result = askChain.then(run, run);
      askChain = result.then(() => undefined, () => undefined);
      return result;
    },
    close() {
      reader.close();
    },
  };
}

function createApprovalRequestHandler(
  getHost: () => ReturnType<typeof createHost>,
  getConnection: () => Pick<Connection, 'notify' | 'request'>,
  getApprovals: () => ReturnType<typeof terminalApprovals>,
): Connection['request'] {
  let chain: Promise<void> = Promise.resolve();
  return async (method, params) => {
    if (method !== 'approval.request') throw new KernelError('protocol_method_unknown', { detail: method });
    const run = async (): Promise<Record<string, unknown>> => {
      const approvals = getApprovals();
      const activeHost = getHost();
      const connection = getConnection();
      const fields = isRecord(params) ? params : {};
      const described = typeof fields.command === 'string' ? fields.command : JSON.stringify(fields.args);
      // 同时展示命令使用的语法和可执行文件，帮助用户判断命令会如何运行。
      const backend = typeof fields.shell !== 'string' ? '' : ` (${fields.shell}: ${typeof fields.executable === 'string' ? fields.executable : ''})`;
      const tool = typeof fields.tool === 'string' ? fields.tool : 'tool';
      const size = typeof fields.contentBytes === 'number' && typeof fields.contentSha256 === 'string'
        ? ` · ${fields.contentBytes} bytes · SHA-256 ${fields.contentSha256}`
        : typeof fields.argumentBytes === 'number' && typeof fields.argumentSha256 === 'string'
          ? ` · arguments ${fields.argumentBytes} bytes · SHA-256 ${fields.argumentSha256}`
          : '';
      let answer = await approvals.ask(t(`允许 ${tool} ${described}${backend}${size}？[y/N；d 查看完整内容] `, `Allow ${tool} ${described}${backend}${size}? [y/N; d to view full details] `));
      while (String(answer).trim().toLowerCase() === 'd') {
        const detailsRef = typeof fields.detailsRef === 'string' ? fields.detailsRef : '';
        try {
          const details = await activeHost.handle({ method: 'approval.details', params: { sessionId: fields.sessionId, requestId: detailsRef } }, connection);
          if (isRecord(details) && isRecord(details.args)) process.stderr.write(`${JSON.stringify(details.args, null, 2)}\n`);
          else process.stderr.write(t('无法读取待审批内容。\n', 'Pending details are unavailable.\n'));
        } catch (error) {
          const code = error instanceof KernelError ? error.code : 'approval_details_failed';
          process.stderr.write(`${t('无法读取待审批内容：', 'Could not read pending details: ')}${code}\n`);
        }
        answer = await approvals.ask(t(`允许 ${tool} ${described}${backend}${size}？[y/N] `, `Allow ${tool} ${described}${backend}${size}? [y/N] `));
      }
      if (answer === undefined) {
        return { decision: 'unavailable', code: 'ask_unavailable', reason: 'terminal input closed before a decision' };
      }
      return { decision: /^y(es)?$/i.test(answer.trim()) ? 'allow' : 'deny' };
    };
    const result = chain.then(run, run);
    chain = result.then(() => undefined, () => undefined);
    return result;
  };
}

async function runOneRound(
  config: CliConfig,
  selection: ReturnType<typeof resolveMode>,
  extensions: Awaited<ReturnType<typeof extensionSources>>,
  layers: Awaited<ReturnType<typeof configSnapshot>>['layers'],
  text: string,
  sessionId?: string,
  allowFullAccess = false,
): Promise<Record<string, unknown>> {
  const permission = allowFullAccess ? await fullAccessPermission(config) : undefined;
  const storage = openHostRuntimeStorage();
  let approvals: ReturnType<typeof terminalApprovals> | undefined;
  let host: ReturnType<typeof createHost> | undefined;
  try {
  approvals = terminalApprovals();
  const activeHost = createHost({ config, provider: providerFromConfig(config), policy: config.policy, extensions, configLayers: layers,
    sqlite: storage.sqlite, durable: storage.durable,
    ...(permission === undefined ? {} : { permission }), screenCaptureConsent: screenCaptureFlag, ...selection });
  host = activeHost;
  const connection: Pick<Connection, 'notify' | 'request'> = {
    notify: machineRunOutput ? () => {} : printNotification,
    // 该终端输入通道只处理允许或拒绝审批。普通命令行没有可回答模型提问的交互界面。
    request: createApprovalRequestHandler(() => activeHost, () => connection, () => approvals!),
  };
    // 指定会话编号时只能恢复已有记录；记录不存在就返回错误，不创建空会话。
    // `--mode` 有值时传给 Host；否则由 Host 从记录恢复模式并校验其摘要。
    const opened = responseRecord(await (sessionId === undefined
      ? await activeHost.handle({ method: 'session.create', params: {} }, connection)
      : await activeHost.handle({ method: 'session.open', params: { sessionId, ...(modeFlag === undefined ? {} : { mode: modeFlag }) } }, connection)));
    const openedId = responseString(opened, 'sessionId');
    const eventsBefore = machineRunOutput
      ? responseRecord(await activeHost.handle({ method: 'session.read', params: { sessionId: openedId } }, connection)).events
      : undefined;
    const previousRunIds = new Set(Array.isArray(eventsBefore)
      ? eventsBefore.filter(isRecord).filter(event => event.kind === 'user' && isRecord(event.run))
        .map(event => (event.run as Record<string, unknown>).runId).filter((id): id is string => typeof id === 'string')
      : []);
    const terminalEvidence = async (requestedRunId?: string): Promise<{ runId?: string; state: string }> => {
      const snapshot = responseRecord(await activeHost.handle({ method: 'session.read', params: { sessionId: openedId } }, connection));
      if (!Array.isArray(snapshot.events)) throw new KernelError('host_response_invalid');
      const events = snapshot.events.filter(isRecord);
      const user = events.filter(event => event.kind === 'user' && isRecord(event.run))
        .find(event => {
          const acceptedRunId = (event.run as Record<string, unknown>).runId;
          return typeof acceptedRunId === 'string' && (requestedRunId === undefined
            ? !previousRunIds.has(acceptedRunId)
            : acceptedRunId === requestedRunId);
        });
      if (user === undefined) return { state: 'unknown' };
      const acceptedRunId = (user.run as Record<string, unknown>).runId;
      const terminal = events.find(event => event.kind === 'turn' && event.userSeq === user.seq);
      const state = terminal !== undefined && ['completed', 'failed', 'cancelled', 'interrupted'].includes(String(terminal.status))
        ? String(terminal.status)
        : 'unknown';
      return { runId: typeof acceptedRunId === 'string' ? acceptedRunId : undefined, state };
    };
    let result: Record<string, unknown>;
    try {
      result = responseRecord(await activeHost.handle({ method: 'run.start', params: { sessionId: openedId, input: text } }, connection));
    } catch (error) {
      if (!machineRunOutput) throw error;
      const fields = errorFields(error);
      let evidence: { runId?: string; state: string } | undefined;
      try {
        evidence = await terminalEvidence();
      } catch { /* 没有可验证的 Session 终态时保持状态未知。 */ }
      return {
        version: 1,
        status: 'failed',
        state: evidence?.state ?? 'unknown',
        sessionId: openedId,
        ...(evidence?.runId === undefined ? {} : { runId: evidence.runId }),
        errorCode: fields.code ?? 'cli_run_failed',
      };
    }
    const iterations = responseCount(result, 'iterations');
    const modelCalls = responseCount(result, 'modelCalls');
    if (!machineRunOutput) {
      console.error(t(`会话 ${openedId}：${iterations} 轮，调用模型 ${modelCalls} 次`, `Session ${openedId}: ${iterations} iterations, ${modelCalls} model calls`));
      return { version: 1, status: 'completed', sessionId: openedId };
    }
    const runId = responseString(result, 'runId');
    const evidence = await terminalEvidence(runId);
    const state = evidence.state;
    if (state !== 'completed') {
      return {
        version: 1,
        status: 'failed',
        state: typeof state === 'string' ? state : 'unknown',
        sessionId: openedId,
        runId,
        usage: { iterations, modelCalls },
        ...(state === 'unknown' ? { errorCode: 'run_terminal_state_unavailable' } : {}),
      };
    }
    return { version: 1, status: 'completed', state, sessionId: openedId, runId, usage: { iterations, modelCalls } };
  } finally {
    approvals?.close();
    try {
      await host?.release();
    } finally {
      storage.close();
    }
  }
}

if (invalidLanguage) {
  printFailure('language_invalid', t('--lang 只接受 zh、en 或 auto', '--lang accepts only zh, en, or auto'));
} else if (missingLangValue) {
  printFailure('language_invalid', t('--lang 需要 zh、en 或 auto', '--lang needs zh, en, or auto'));
} else if (missingConfigValue) {
  printFailure('cli_config_needs_a_value', t('--config 需要一个值', '--config needs a value'));
} else if (missingModeValue) {
  printFailure('cli_mode_needs_a_value', t('--mode 需要模式名称，例如 --mode full', '--mode needs a mode name, for example --mode full'));
} else if (missingProjectValue) {
  printFailure('cli_project_needs_a_value', t('--project 需要项目根目录，用于筛选列表', '--project needs a project root to filter the listing'));
} else if (missingGrantValue) {
  printFailure('agent_control_grant_required', t('--grant 需要已创建的 Agent Control 授权 ID', '--grant needs an existing Agent Control grant ID'));
} else if (grantFlag !== undefined && command !== 'mcp-server' && command !== 'acp' && command !== 'schedule') {
  printFailure('cli_grant_requires_mcp_server', t('--grant 只能与 mcp-server、acp 或 schedule 一起使用', '--grant is only valid with mcp-server, acp, or schedule'));
} else if (screenCaptureFlag && command !== undefined && !['run', 'resume', 'tui'].includes(command)) {
  printFailure('cli_screen_capture_flag_not_allowed', t('--allow-screen-capture 仅用于 run、resume 或 tui；MCP 截图须由可信界面明确创建授权。', '--allow-screen-capture is only valid for run, resume or tui; MCP screen capture requires a grant explicitly created in a trusted interface.'));
} else if (fullAccessFlag && command !== 'run' && command !== 'review') {
  printFailure('cli_full_access_flag_not_allowed', t('--allow-full-access 只能与 run 或 review 一起使用', '--allow-full-access is only valid with run or review'));
} else if (operatorFlag && command !== 'mcp-server' && command !== 'acp') {
  printFailure('cli_operator_requires_mcp_server', t('--operator 只能与 mcp-server 或 acp 一起使用', '--operator is only valid with mcp-server or acp'));
} else if (command === '--version' || command === '-v') {
  console.log(pkg.version);
} else if (command === 'tools') {
  // 默认任务只装载明确配置的最小工具清单。
  const kernel = await kernelOrFail();
  if (kernel) for (const name of kernel.list()) console.log(name);
} else if (command === 'extensions') {
  // 只读列出 CLI 会加载的扩展文件和被过滤的路径，不导入扩展代码。
  try {
    const { extensions } = await configSnapshot();
    for (const path of extensions.paths) console.log(path);
    if (extensions.paths.length === 0) {
      console.log(t('没有已加载的扩展', 'No extensions loaded'));
      console.log(t(`  已检查 ${extensions.installedDirectory}`, `  Looked in ${extensions.installedDirectory}`));
    }
    for (const diagnostic of extensions.ignored) console.error(`${diagnostic.code}\t${diagnostic.path}\t${diagnostic.detail}`);
  } catch (error) {
    const fields = errorFields(error);
    printFailure(fields.code ?? 'cli_extensions_failed', fields.detail);
  }
} else if (command === 'skills') {
  // 只读扫描配置的技能目录，报告成功加载和被忽略的条目；不启动 Kernel，也不读取模型配置。
  // 完整诊断留在日志中，提示词仅包含计数摘要。
  try {
    const directories = skillDirectories(process.cwd());
    const registry = await discoverSkills(directories);
    for (const skill of registry.skills) console.log(`${skill.name}\t${skill.root}`);
    if (registry.skills.length === 0) {
      // 没有发现技能时也列出已扫描的位置，便于排查技能为何未加载。
      console.log(t('没有已加载的技能', 'No skills loaded'));
      for (const directory of directories) console.log(t(`  已检查 ${directory}`, `  Looked in ${directory}`));
    }
    if (registry.diagnostics.length > 0) {
      console.error(t(`未加载：${registry.diagnostics.length}`, `Not loaded: ${registry.diagnostics.length}`));
      for (const diagnostic of registry.diagnostics) console.error(`${diagnostic.code}\t${diagnostic.detail}`);
    }
  } catch (error) {
    const fields = errorFields(error);
    printFailure(fields.code ?? 'cli_skills_failed', fields.detail);
  }
} else if (command === 'call') {
  const [name, argsJson] = rest;
  if (name === undefined) {
    printFailure('cli_call_needs_a_tool_name', t('call 需要工具名称', 'call needs a tool name'));
  } else {
    let args: unknown = {};
    try {
      args = argsJson === undefined ? {} : JSON.parse(argsJson);
    } catch {
      printFailure('cli_args_invalid_json', t('参数必须是有效的 JSON', 'arguments must be valid JSON'));
      args = undefined;
    }
    if (args !== undefined) {
      const kernel = await kernelOrFail();
      if (kernel) {
        try {
          const result = await kernel.call(name, args);
          console.log(isRecord(result) && typeof result.text === 'string' ? result.text : JSON.stringify(result, null, 2));
        } catch (error) {
          const fields = errorFields(error);
          printFailure(fields.code ?? 'cli_call_failed', fields.detail);
        }
      }
    }
  }
} else if (command === 'run') {
  const text = rest.join(' ').trim();
  if (text === '') {
    if (machineRunOutput) {
      console.log(JSON.stringify({ version: 1, status: 'failed', state: 'unknown', errorCode: 'cli_run_needs_the_user_text' }));
      process.exitCode = 1;
    } else printFailure('cli_run_needs_the_user_text', t('run 需要用户消息，例如 ligule run "read the note"', 'run needs a user message, for example ligule run "read the note"'));
  } else {
    try {
      const { config, extensions, layers } = await configSnapshot();
      const outcome = await runOneRound(config, resolveMode(config), extensions, layers, text, undefined, fullAccessFlag);
      if (machineRunOutput) {
        console.log(JSON.stringify(outcome));
        if (outcome.status !== 'completed') process.exitCode = 1;
      }
    } catch (error) {
      const fields = errorFields(error);
      if (machineRunOutput) {
        console.log(JSON.stringify({ version: 1, status: 'failed', state: 'unknown', ...(fields.code === undefined ? {} : { errorCode: fields.code }) }));
        process.exitCode = 1;
      } else printFailure(fields.code ?? 'cli_run_failed', fields.detail, fields.diagnostics);
    }
  }
} else if (command === 'resume') {
  // 恢复已有会话；记录不存在时返回错误，模式清单从记录中最后生效的设置恢复。
  const [sessionId, ...textParts] = rest;
  const text = textParts.join(' ').trim();
  if (sessionId === undefined) {
    printFailure('cli_resume_needs_the_session_id', t('resume 需要会话编号和用户消息，例如 ligule resume 5f3c "keep going"', 'resume needs a session ID and a user message, for example ligule resume 5f3c "keep going"'));
  } else if (text === '') {
    printFailure('cli_run_needs_the_user_text', t('resume 还需要用户消息，例如 ligule resume 5f3c "keep going"', 'resume also needs a user message, for example ligule resume 5f3c "keep going"'));
  } else {
    try {
      const { config, extensions, layers } = await configSnapshot();
      await runOneRound(config, resolveMode(config), extensions, layers, text, sessionId);
    } catch (error) {
      const fields = errorFields(error);
      printFailure(fields.code ?? 'cli_resume_failed', fields.detail, fields.diagnostics);
    }
  }
} else if (command === 'memory') {
  const [action, target, ...extra] = rest;
  const validAction = action === 'list' || action === 'consolidate' || action === 'forget';
  if (!validAction || extra.length > 0 || (action === 'forget' && (target === undefined || !target.includes('/'))) || (action !== 'forget' && target !== undefined)) {
    printFailure(
      'cli_memory_action_invalid',
      t('用法：ligule memory list | consolidate | forget <scope>/<slug>', 'Usage: ligule memory list | consolidate | forget <scope>/<slug>'),
    );
  } else {
    let host: ReturnType<typeof createHost> | undefined;
    let storage: ReturnType<typeof openHostRuntimeStorage> | undefined;
    try {
      const root = resolve(projectFlag ?? process.cwd());
      const { config, layers } = await configSnapshot(root);
      storage = openHostRuntimeStorage();
      host = createHost({ config, configLayers: layers, provider: hostProviderFromConfig(config), permissionControl: true, sqlite: storage.sqlite, durable: storage.durable });
      const connection: Pick<Connection, 'notify' | 'request'> = {
        notify() {},
        request: async () => { throw new KernelError('cli_interaction_unavailable'); },
      };
      if (action === 'list') {
        const result = responseRecord(await host.handle({ method: 'memory.list', params: { projectRoot: config.workspaceRoot } }, connection));
        if (jsonFlag) console.log(JSON.stringify(result));
        else {
          const items = Array.isArray(result.items) ? result.items.filter(isRecord) : [];
          if (result.enabled !== true) console.log(t('长期记忆未启用（可在用户配置 [memory] 中设置 enabled = true）', 'Long-term memory is disabled (set [memory].enabled = true in user config).'));
          else if (items.length === 0) console.log(t('没有已巩固的记忆条目', 'No consolidated memory items.'));
          else {
            for (const item of items) {
              console.log(`${String(item.scope)}/${String(item.slug)}${item.pinned === true ? ' [pinned]' : ''} (used ${String(item.usageCount ?? 0)}x)  ${String(item.title)} — ${String(item.summary)}`);
            }
          }
        }
      } else if (action === 'consolidate') {
        const result = responseRecord(await host.handle({ method: 'memory.consolidate', params: { projectRoot: config.workspaceRoot } }, connection));
        if (jsonFlag) console.log(JSON.stringify(result));
        else {
          console.log(t(
            `巩固完成：合并 ${String(result.consolidatedCount)} 项，淘汰 ${String(result.prunedCount)} 项，Git 已提交=${String(result.gitCommitted)}`,
            `Consolidated ${String(result.consolidatedCount)} items, pruned ${String(result.prunedCount)}, gitCommitted=${String(result.gitCommitted)}`,
          ));
          if (typeof result.warning === 'string' && result.warning !== '') console.error(result.warning);
        }
      } else {
        const slash = target!.lastIndexOf('/');
        const scope = slash > 0 ? target!.slice(0, slash) : '';
        const slug = slash > 0 ? target!.slice(slash + 1) : '';
        if (scope === '' || slug === '') {
          throw new KernelError('cli_memory_action_invalid', { detail: 'forget requires <scope>/<slug> with non-empty scope and slug' });
        }
        const result = responseRecord(await host.handle({ method: 'memory.forget', params: { scope, slug } }, connection));
        if (jsonFlag) console.log(JSON.stringify(result));
        else {
          console.log(result.removed === true
            ? t(`已删除记忆 ${scope}/${slug}`, `Forgot memory ${scope}/${slug}`)
            : t(`未找到记忆 ${scope}/${slug}`, `Memory ${scope}/${slug} not found`));
        }
      }
    } catch (error) {
      const fields = errorFields(error);
      printFailure(fields.code ?? 'cli_memory_failed', fields.detail);
    } finally {
      try {
        await host?.release();
      } finally {
        storage?.close();
      }
    }
  }
} else if (command === 'storage') {
  const [action, ...extra] = rest;
  if (extra.length !== 0 || !['inspect', 'cleanup'].includes(action ?? '') || (action === 'cleanup' && (jsonFlag || !process.stdin.isTTY))) {
    printFailure('cli_storage_action_invalid', t('用法：ligule storage inspect，或在交互式终端运行 ligule storage cleanup',
      'Usage: ligule storage inspect, or ligule storage cleanup in an interactive terminal'));
  } else {
    let host: ReturnType<typeof createHost> | undefined;
    let sqlite: SqliteDatabase | undefined;
    let approvals: ReturnType<typeof terminalApprovals> | undefined;
    try {
      const root = resolve(projectFlag ?? process.cwd());
      if (action === 'cleanup') {
        if (!await isTrusted(root)) throw new KernelError('workspace_trust_required');
      }
      const { config } = await configSnapshot(root);
      const dbPath = defaultStateDatabasePath();
      if (existsSync(dbPath)) {
        sqlite = openSqliteDatabase({ path: dbPath, readOnly: action === 'inspect' });
      }
      host = createHost({
        config,
        provider: hostProviderFromConfig(config),
        permissionControl: true,
        ...(sqlite === undefined ? {} : { sqlite }),
      });
      const connection: Pick<Connection, 'notify' | 'request'> = {
        notify() {}, request: async () => { throw new KernelError('cli_interaction_unavailable'); },
      };
      const projectRoot = config.workspaceRoot;
      const inspect = responseRecord(await host.handle({ method: 'storage.inspect', params: { projectRoot } }, connection));
      if (action === 'inspect') {
        if (jsonFlag) console.log(JSON.stringify(inspect));
        else {
          console.log(`${t('工作区数据', 'Workspace data')}: ${projectRoot}`);
          const folders = Array.isArray(inspect.folders) ? inspect.folders : [];
          for (const folder of folders) {
            if (!isRecord(folder)) continue;
            console.log(`  ${String(folder.kind)}: ${String(folder.bytes)} B, ${String(folder.entries)} ${t('项', 'entries')}${folder.complete === false ? ' (incomplete)' : ''}`);
          }
          if (isRecord(inspect.database)) {
            console.log(`${t('SQLite 状态库', 'SQLite state DB')}: schema v${String(inspect.database.schemaVersion ?? '?')}`);
            const tables = Array.isArray(inspect.database.tables) ? inspect.database.tables : [];
            for (const table of tables) {
              if (!isRecord(table)) continue;
              const rows = typeof table.rows === 'number' ? table.rows : 0;
              if (rows > 0) {
                console.log(`  ${String(table.table)}: ${rows} ${t('行', 'rows')} (${table.autoCleanable === true ? t('可按保留期清理', 'cleanable') : t('受保护', 'protected')})`);
              }
            }
          }
        }
      } else {
        let preview = responseRecord(await host.handle({ method: 'storage.cleanup.preview', params: { projectRoot, limit: 100 } }, connection));
        for (let page = 0; preview.complete === false && typeof preview.nextCursor === 'string'; page += 1) {
          if (page >= 200) throw new KernelError('image_cleanup_scan_incomplete');
          console.log(t(`核查 Session 引用：${String(preview.scannedSessions)}/${String(preview.totalSessions)}`,
            `Checking Session references: ${String(preview.scannedSessions)}/${String(preview.totalSessions)}`));
          preview = responseRecord(await host.handle({ method: 'storage.cleanup.preview',
            params: { projectRoot, limit: 100, cursor: preview.nextCursor } }, connection));
        }
        if (preview.complete !== true) throw new KernelError('image_cleanup_scan_incomplete');
        console.log(t(`可清理截图 ${String(preview.candidates)} 项；本批 ${Array.isArray(preview.ids) ? preview.ids.length : 0} 项。`,
          `Unreferenced screenshots: ${String(preview.candidates)}; this batch: ${Array.isArray(preview.ids) ? preview.ids.length : 0}.`));
        const garbage = Array.isArray(preview.garbage) ? preview.garbage.filter(isRecord) : [];
        for (const candidate of garbage) {
          console.log(`  · ${t('可回收受管残留', 'Reclaimable managed residue')}: ${String(candidate.id)} (${String(candidate.bytes)} B)`);
        }
        const dbCandidates = Array.isArray(preview.databaseCandidates) ? preview.databaseCandidates.filter(isRecord) : [];
        if (preview.databaseCandidates !== undefined) {
          console.log(t(`可清理数据库记录 ${dbCandidates.length} 项。`, `Cleanable database rows: ${dbCandidates.length}.`));
          for (const candidate of dbCandidates) {
            const extraId = typeof candidate.secondaryId === 'string' ? `:${candidate.secondaryId}` : '';
            console.log(`  · [DB] ${String(candidate.table)}:${String(candidate.id)}${extraId} (${String(candidate.reason)})`);
          }
          const dbProtected = Array.isArray(preview.databaseProtected) ? preview.databaseProtected.filter(isRecord) : [];
          for (const item of dbProtected) {
            console.log(`  · [DB ${t('保留', 'protected')}] ${String(item.table)}: ${String(item.count)} (${String(item.reason)})`);
          }
        }
        if ((Array.isArray(preview.ids) && preview.ids.length > 0) || garbage.length > 0 || dbCandidates.length > 0) {
          approvals = terminalApprovals();
          const answer = await approvals.ask(t('确认删除上列过期截图、受管残留与数据库候选记录？输入 delete 继续：',
            'Delete the listed expired screenshots, managed residue, and database candidates? Type delete to confirm: '));
          if (answer?.trim() !== 'delete') {
            console.log(t('已取消清理。', 'Cleanup cancelled.'));
          } else {
            const applied = responseRecord(await host.handle({ method: 'storage.cleanup.apply', params: {
              projectRoot, planId: responseString(preview, 'planId'), confirm: true,
            } }, connection));
            console.log(t(`已清理文件 ${String(applied.removed)} 项，释放 ${String(applied.bytesFreed)} 字节。`,
              `Removed ${String(applied.removed)} file items, freed ${String(applied.bytesFreed)} bytes.`));
            if (typeof applied.databaseRemoved === 'number') {
              console.log(t(`已清理数据库记录 ${applied.databaseRemoved} 项。`,
                `Removed ${applied.databaseRemoved} database rows.`));
            }
            if (Array.isArray(applied.skipped)) for (const skipped of applied.skipped) {
              if (isRecord(skipped)) console.log(`  ${t('跳过', 'Skipped')} ${String(skipped.id)}: ${String(skipped.reason)}`);
            }
            if (Array.isArray(applied.databaseSkipped)) for (const skipped of applied.databaseSkipped) {
              if (isRecord(skipped)) console.log(`  [DB ${t('跳过', 'Skipped')}] ${String(skipped.table)}:${String(skipped.id)}: ${String(skipped.reason)}`);
            }
          }
        }
      }
    } catch (error) {
      const fields = errorFields(error);
      printFailure(fields.code ?? 'cli_storage_failed', fields.detail);
    } finally {
      approvals?.close();
      await host?.release();
      sqlite?.close();
    }
  }
} else if (command === 'sessions') {
  // 只读扫描当前和旧工作区目录，不创建索引或迁移记录。
  try {
    const { config } = await configSnapshot(projectFlag);
    const started = Date.now();
    const listed = await listWorkspaceSessions(config, { projectRoot: projectFlag });
    if (jsonFlag) console.log(JSON.stringify(listed));
    else if (listed.length === 0) {
      console.log(t('没有会话记录', 'No sessions'));
      console.log(t(`  已检查 ${sessionDirectories(config).join('、')}`, `  Looked in ${sessionDirectories(config).join(', ')}`));
    } else {
      for (const item of listed) {
        const open = item.unanswered > 0 ? t(`  ${item.unanswered} 个调用尚无结果`, `  ${item.unanswered} calls without a result`) : '';
        console.log(`${item.updatedAt}  ${item.id}  ${t(`${item.events} 个事件`, `${item.events} events`)}  ${t('模式', 'mode')}:${item.mode?.name ?? '-'}${item.name === '' ? '' : `  "${item.name}"`}${item.archived ? t('  已归档', '  archived') : ''}${open}`);
      }
      console.error(t(`${listed.length} 个会话，扫描耗时 ${Date.now() - started} 毫秒`, `${listed.length} sessions, scanned in ${Date.now() - started} ms`));
    }
  } catch (error) {
    const fields = errorFields(error);
    printFailure(fields.code ?? 'cli_sessions_failed', fields.detail);
  }
} else if (command === 'workspaces') {
  // 只读 Host 持久化的工作区登记表，不启动 Kernel。
  // 登记表保留所有已登记工作区，不会因界面显示条数受限而丢失条目。
  try {
    const path = registryPathOf();
    const registry = await readRegistry(path);
    if (jsonFlag) console.log(JSON.stringify(registry));
    else if (registry.workspaces.length === 0) {
      console.log(t('没有已登记的工作区', 'No workspaces registered'));
      console.log(t(`  已检查 ${path}`, `  Looked in ${path}`));
    } else {
      for (const one of registry.workspaces) {
        console.log(`${one.lastSeen}  ${one.name}  ${one.directory}${one.identity === registry.default ? t('  默认', '  default') : ''}`);
      }
      console.error(t(`${registry.workspaces.length} 个工作区，清单位于 ${path}`, `${registry.workspaces.length} workspaces in ${path}`));
    }
  } catch (error) {
    const fields = errorFields(error);
    printFailure(fields.code ?? 'cli_workspaces_failed', fields.detail);
  }
} else if (command === 'policy') {
  // 从会话记录中汇总权限判定结果；不启动 Kernel 或打开会话。
  const [sessionId] = rest;
  if (sessionId === undefined) {
    printFailure('cli_policy_needs_the_session_id', t('policy 需要会话编号，例如 ligule policy 5f3c', 'policy needs a session ID, for example ligule policy 5f3c'));
  } else {
    try {
      const { config } = await configSnapshot();
      if (sessionId.includes('/') || sessionId.includes('\\') || sessionId.includes(':') || sessionId === '.' || sessionId === '..') {
        printFailure('session_id_invalid', t('会话编号格式无效', 'invalid session ID'));
      } else {
        const directory = sessionDirectories(config).find((candidate) => existsSync(join(candidate, `${sessionId}.jsonl`)));
        if (directory === undefined) {
          printFailure('session_not_found', t(`找不到会话 ${sessionId} 的记录`, `no record for session ${sessionId}`));
        } else {
          const counts = summarizeVerdicts(await createSessionLog({ directory, id: sessionId }).read());
          if (jsonFlag) console.log(JSON.stringify(counts));
          else if (counts.length === 0) console.log(t(`会话 ${sessionId} 没有判定记录`, `No decision records in session ${sessionId}`));
          else for (const line of formatPolicyCounts(counts)) console.log(line);
        }
      }
    } catch (error) {
      const fields = errorFields(error);
      printFailure(fields.code ?? 'cli_policy_failed', fields.detail);
    }
  }
} else if (command === 'goal') {
  const [subcommand, ...goalArgs] = rest;
  const readFlagValue = (args: readonly string[], name: string): string | undefined => {
    const index = args.indexOf(name);
    if (index === -1) return undefined;
    const value = args[index + 1];
    return value === undefined || value.startsWith('--') ? undefined : value;
  };
  const sessionId = readFlagValue(goalArgs, '--session');
  const maxRoundsRaw = readFlagValue(goalArgs, '--max-rounds');
  if (subcommand === undefined || !['get', 'status', 'set', 'pause', 'resume', 'clear'].includes(subcommand)) {
    printFailure('cli_goal_subcommand_invalid', t('用法：ligule goal get|set <目标>|pause|resume|clear --session <id> [--max-rounds <n>] [--json]', 'Usage: ligule goal get|set <objective>|pause|resume|clear --session <id> [--max-rounds <n>] [--json]'));
  } else if (sessionId === undefined || sessionId.trim() === '') {
    printFailure('cli_goal_needs_session', t('goal 需要 --session <id>', 'goal requires --session <id>'));
  } else {
    let objectiveParts: string[] = [];
    for (let i = 0; i < goalArgs.length; i += 1) {
      const token = goalArgs[i]!;
      if (token === '--session' || token === '--max-rounds') {
        i += 1;
        continue;
      }
      objectiveParts.push(token);
    }
    const objective = objectiveParts.join(' ').trim();
    const maxGoalRounds = maxRoundsRaw === undefined ? undefined : Number(maxRoundsRaw);
    if (subcommand === 'set' && objective === '') {
      printFailure('cli_goal_needs_objective', t('goal set 需要目标描述', 'goal set requires an objective'));
    } else if (maxGoalRounds !== undefined && (!Number.isInteger(maxGoalRounds) || maxGoalRounds < 1)) {
      printFailure('cli_goal_max_rounds_invalid', t('--max-rounds 必须是正整数', '--max-rounds must be a positive integer'));
    } else {
      try {
        const targetRoot = resolve(projectFlag ?? process.cwd());
        const { config, extensions, layers } = await configSnapshot(targetRoot);
        const storage = openHostRuntimeStorage();
        const hostInstance = createHost({
          config,
          configLayers: layers,
          extensions,
          provider: hostProviderFromConfig(config),
          sqlite: storage.sqlite,
          durable: storage.durable,
          ...resolveMode(config, targetRoot),
        });
        const connection: Pick<Connection, 'notify' | 'request'> = {
          notify: () => {},
          request: async (method) => { throw new KernelError('protocol_method_unknown', { detail: method }); },
        };
        try {
          await hostInstance.handle({
            method: 'session.open',
            params: { sessionId, ...(modeFlag === undefined ? {} : { mode: modeFlag }) },
          }, connection);
          let result: unknown;
          if (subcommand === 'get' || subcommand === 'status') {
            result = await hostInstance.handle({ method: 'goal.get', params: { sessionId } }, connection);
          } else if (subcommand === 'set') {
            result = await hostInstance.handle({
              method: 'goal.set',
              params: { sessionId, objective, ...(maxGoalRounds === undefined ? {} : { maxGoalRounds }) },
            }, connection);
          } else if (subcommand === 'pause') {
            result = await hostInstance.handle({ method: 'goal.pause', params: { sessionId } }, connection);
          } else if (subcommand === 'resume') {
            result = await hostInstance.handle({ method: 'goal.resume', params: { sessionId } }, connection);
          } else {
            result = await hostInstance.handle({ method: 'goal.clear', params: { sessionId } }, connection);
          }
          if (jsonFlag) {
            console.log(JSON.stringify(result));
          } else if (subcommand === 'get' || subcommand === 'status') {
            const goal = (result as { goal?: Record<string, unknown> | null }).goal;
            if (goal === null || goal === undefined) {
              console.log(t(`会话 ${sessionId} 没有活动目标`, `No active goal for session ${sessionId}`));
            } else {
              console.log(`${t('目标', 'Goal')}: ${String(goal.objective ?? '')}`);
              console.log(`${t('状态', 'Phase')}: ${String(goal.phase ?? 'unknown')} | ${t('轮次', 'Rounds')}: ${String(goal.roundsStarted ?? 0)}/${String(goal.maxGoalRounds ?? '?')}`);
            }
          } else if (subcommand === 'clear') {
            console.log(t(`已清除会话 ${sessionId} 的目标`, `Cleared goal for session ${sessionId}`));
          } else {
            const goal = result as Record<string, unknown>;
            console.log(`${t('目标', 'Goal')}: ${String(goal.objective ?? '')}`);
            console.log(`${t('状态', 'Phase')}: ${String(goal.phase ?? 'unknown')} | ${t('轮次', 'Rounds')}: ${String(goal.roundsStarted ?? 0)}/${String(goal.maxGoalRounds ?? '?')}`);
          }
        } finally {
          await hostInstance.release();
          storage.close();
        }
      } catch (error) {
        const fields = errorFields(error);
        printFailure(fields.code ?? 'cli_goal_failed', fields.detail);
      }
    }
  }
} else if (command === 'review') {
  const readFlagValue = (args: readonly string[], name: string): string | undefined => {
    const index = args.indexOf(name);
    if (index === -1) return undefined;
    const value = args[index + 1];
    return value === undefined || value.startsWith('--') ? undefined : value;
  };
  const objective = readFlagValue(rest, '--objective');
  const maxRoundsRaw = readFlagValue(rest, '--max-rounds');
  const diffFile = readFlagValue(rest, '--diff-file');
  const requestedSessionId = readFlagValue(rest, '--session');
  const maxRounds = maxRoundsRaw === undefined ? undefined : Number(maxRoundsRaw);
  if (objective === undefined || objective.trim() === '') {
    printFailure('cli_review_needs_objective', t('用法：ligule review --objective <文本> [--max-rounds <n>] [--diff-file <路径>] [--session <id>] [--json]', 'Usage: ligule review --objective <text> [--max-rounds <n>] [--diff-file <path>] [--session <id>] [--json]'));
  } else if (maxRounds !== undefined && (!Number.isInteger(maxRounds) || maxRounds < 1)) {
    printFailure('cli_review_max_rounds_invalid', t('--max-rounds 必须是正整数', '--max-rounds must be a positive integer'));
  } else {
    try {
      const reviewRoot = resolve(projectFlag ?? process.cwd());
      const { config, extensions, layers } = await configSnapshot(reviewRoot);
      const diff = diffFile === undefined ? undefined : readFileSync(resolve(reviewRoot, diffFile), 'utf8');
      const storage = openHostRuntimeStorage();
      const permission = fullAccessFlag ? await fullAccessPermission(config) : undefined;
      let approvals: ReturnType<typeof terminalApprovals> | undefined;
      const hostInstance = createHost({
        config,
        configLayers: layers,
        extensions,
        provider: hostProviderFromConfig(config),
        sqlite: storage.sqlite,
        durable: storage.durable,
        permissionControl: fullAccessFlag,
        ...(permission === undefined ? {} : { permission }),
        ...resolveMode(config, reviewRoot),
      });
      const connection: Pick<Connection, 'notify' | 'request'> = {
        notify: () => {},
        request: createApprovalRequestHandler(
          () => hostInstance,
          () => connection,
          () => {
            approvals ??= terminalApprovals();
            return approvals;
          },
        ),
      };
      try {
        let sessionId = requestedSessionId;
        if (sessionId === undefined) {
          const created = responseRecord(await hostInstance.handle({ method: 'session.create', params: {} }, connection));
          sessionId = responseString(created, 'sessionId');
        } else {
          await hostInstance.handle({
            method: 'session.open',
            params: { sessionId, ...(modeFlag === undefined ? {} : { mode: modeFlag }) },
          }, connection);
          if (fullAccessFlag) {
            await hostInstance.handle({
              method: 'permission.set',
              params: {
                sessionId,
                permissionProfile: 'full-access',
                permissionNetwork: 'unrestricted',
                confirmFullAccess: true,
                confirmNetwork: true,
              },
            }, connection);
          }
        }
        const result = await hostInstance.handle({
          method: 'review.adversarial',
          params: {
            sessionId,
            objective,
            ...(diff === undefined ? {} : { diff }),
            ...(maxRounds === undefined ? {} : { maxRounds }),
          },
        }, connection) as {
          converged: boolean;
          coverageComplete?: boolean;
          autoFixStoppedReason?: string;
          roundsCompleted: number;
          maxRounds: number;
          unresolvedFindings: readonly { id: string; severity: string; file?: string; line?: number; summary: string }[];
          dismissedFindings: readonly { id: string; reason: string }[];
        };
        if (jsonFlag) {
          console.log(JSON.stringify(result));
        } else {
          const incomplete = result.coverageComplete === false;
          console.log(`${t('审查结果', 'Review verdict')}: ${result.converged ? t('已收敛', 'converged') : incomplete ? t('覆盖不全', 'incomplete coverage') : t('未收敛', 'unresolved')} (${result.roundsCompleted}/${result.maxRounds})`);
          if (result.autoFixStoppedReason !== undefined) {
            console.log(t(`自动修复已停止：${result.autoFixStoppedReason}`, `Auto-fix stopped: ${result.autoFixStoppedReason}`));
          }
          if (incomplete) {
            console.log(t('注意：差异内容被截断，无法将已审部分无发现判定为全量通过。', 'Note: diff was truncated; zero findings in the reviewed slice does not establish full coverage.'));
          }
          if (result.unresolvedFindings.length === 0) {
            console.log(incomplete ? t('已审范围无未解决问题。', 'No unresolved findings in the reviewed slice.') : t('无未解决问题。', 'No unresolved findings.'));
          } else {
            for (const item of result.unresolvedFindings) {
              const loc = item.file === undefined ? '' : ` (${item.file}${item.line === undefined ? '' : `:${item.line}`})`;
              console.log(`- [${item.severity}] ${item.id}${loc}: ${item.summary}`);
            }
          }
          if (result.dismissedFindings.length > 0) {
            console.log(t(`已驳回：${result.dismissedFindings.length} 项`, `Dismissed: ${result.dismissedFindings.length}`));
          }
        }
      } finally {
        approvals?.close();
        await hostInstance.release();
        storage.close();
      }
    } catch (error) {
      const fields = errorFields(error);
      printFailure(fields.code ?? 'cli_review_failed', fields.detail);
    }
  }
} else if (command === 'web') {
  try {
    const {
      DEFAULT_WEB_HOST,
      DEFAULT_WEB_PORT,
      shouldAutoOpenBrowser,
      startWebServer,
    } = await import('@ligule/core/web.js');
    const { existsSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    let host = DEFAULT_WEB_HOST;
    let port = DEFAULT_WEB_PORT;
    let noOpen = false;
    let allowNonLoopback = false;
    let useDaemon = daemonFlag || process.env.LIGULE_DAEMON === '1';
    let staticDir: string | undefined;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (arg === '--no-open') noOpen = true;
      else if (arg === '--daemon') useDaemon = true;
      else if (arg === '--allow-non-loopback') allowNonLoopback = true;
      else if (arg === '--host') {
        const value = rest[++i];
        if (value === undefined || value.trim() === '') {
          throw new KernelError('cli_web_host_required', { detail: '--host requires a value' });
        }
        host = value;
      } else if (arg === '--port') {
        const rawPort = rest[++i];
        const parsedPort = Number(rawPort);
        if (rawPort === undefined || !Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
          throw new KernelError('cli_web_port_invalid', { detail: 'port must be an integer between 0 and 65535' });
        }
        port = parsedPort;
      } else if (arg === '--static-dir') {
        const value = rest[++i];
        if (value === undefined || value.trim() === '') {
          throw new KernelError('cli_web_static_dir_required', { detail: '--static-dir requires a value' });
        }
        staticDir = value;
      } else {
        throw new KernelError('cli_web_option_unknown', { detail: `unknown web option: ${arg}` });
      }
    }

    if (staticDir === undefined) {
      const cliDir = dirname(fileURLToPath(import.meta.url));
      const bundledWeb = resolve(cliDir, '../web');
      const workspaceDist = resolve(cliDir, '../../desktop/frontend/dist');
      if (existsSync(resolve(bundledWeb, 'index.html'))) staticDir = bundledWeb;
      else if (existsSync(resolve(workspaceDist, 'index.html'))) staticDir = workspaceDist;
      else {
        throw new Error('default Web workbench assets (index.html) were not found; pass --static-dir <dir> or install a release build');
      }
    } else if (!existsSync(resolve(staticDir, 'index.html'))) {
      throw new Error(`--static-dir must point to a directory containing index.html: ${staticDir}`);
    }

    const webWorkspaceRoot = projectFlag ?? process.cwd();
    const {
      createConnection,
      createInteractivePermissionContext,
      createMemoryConnectionPair,
      openHostRuntimeStorage,
      serveHost,
    } = await import('@ligule/core/tui.js');
    const {
      connectDaemonClient,
      readDaemonDescriptor,
    } = await import('@ligule/core/daemon.js');
    const bridges = new Map<unknown, { send(message: Record<string, unknown>): void; close(): void }>();
    let webStorage: ReturnType<typeof openHostRuntimeStorage> | undefined;
    let inProcessHost: ReturnType<typeof serveHost> | undefined;
    let webHostPair: ReturnType<typeof createMemoryConnectionPair> | undefined;
    let webHostClient: ReturnType<typeof createConnection> | undefined;
    let webSocketRefs = new Set<{ sendJson(payload: unknown): void }>();
    const pendingWebHostRequests = new Map<string, {
      readonly method: string;
      resolve(value: unknown): void;
      reject(error: Error): void;
    }>();
    const settlePendingWebHostRequests = (reason: string): void => {
      for (const [id, entry] of [...pendingWebHostRequests.entries()]) {
        pendingWebHostRequests.delete(id);
        if (entry.method === 'approval.request' || entry.method === 'question.request') {
          entry.resolve({ decision: 'unavailable', code: reason });
        } else {
          entry.reject(new Error(reason));
        }
      }
    };

    if (!useDaemon) {
      const { config, extensions, layers } = await configSnapshot(webWorkspaceRoot);
      const permission = await createInteractivePermissionContext({
        shellConfig: config,
        workspaceRoot: webWorkspaceRoot,
      });
      webStorage = openHostRuntimeStorage({ resume: true });
      webHostPair = createMemoryConnectionPair();
      inProcessHost = serveHost({
        input: webHostPair.host.input,
        output: webHostPair.host.output,
        config,
        provider: hostProviderFromConfig(config),
        policy: config.policy,
        extensions,
        interactive: true,
        permission,
        permissionControl: true,
        configLayers: layers,
        configStoreFor: (root, ownLayers) => createConfigStore({ projectRoot: root, layers: ownLayers }),
        loadEnvironment: projectEnvironment,
        sqlite: webStorage.sqlite,
        durable: webStorage.durable,
        ...resolveMode(config, webWorkspaceRoot),
      });
      webHostClient = createConnection(webHostPair.client);
      webHostClient.onNotification((notification) => {
        for (const ws of webSocketRefs) {
          ws.sendJson(notification);
        }
      });
      webHostClient.onRequest((request) => {
        if (webSocketRefs.size === 0) {
          if (request.method === 'approval.request' || request.method === 'question.request') {
            return { decision: 'unavailable', code: 'web_client_disconnected' };
          }
          throw new Error('web_client_disconnected');
        }
        return new Promise<unknown>((resolveReq, rejectReq) => {
          pendingWebHostRequests.set(request.id, {
            method: request.method,
            resolve: resolveReq,
            reject: rejectReq,
          });
          for (const ws of webSocketRefs) {
            ws.sendJson({ id: request.id, method: request.method, params: request.params });
          }
        });
      });
    }

    const pendingDaemonQueues = new Map<unknown, Record<string, unknown>[]>();
    const pendingDaemonInteractions = new Map<string, {
      readonly kind: 'approval' | 'question';
      readonly sessionId: string;
      readonly requestId: string;
    }>();
    const LONG_DAEMON_METHODS = new Set(['run.start', 'run.submit', 'session.compact', 'session.continue']);
    const MAX_PENDING_DAEMON_QUEUE = 64;

    const server = await startWebServer({
      host,
      port,
      allowNonLoopback,
      ...(staticDir === undefined ? {} : { staticDir }),
      onOpen(conn) {
        webSocketRefs.add(conn);
        if (!useDaemon) return;
        const earlyQueue: Record<string, unknown>[] = [];
        pendingDaemonQueues.set(conn, earlyQueue);
        void (async () => {
          const descriptor = await readDaemonDescriptor();
          if (conn.closed) {
            pendingDaemonQueues.delete(conn);
            return;
          }
          if (descriptor === undefined) {
            pendingDaemonQueues.delete(conn);
            conn.sendJson({ error: { code: 'daemon_not_running', message: 'No running Ligule daemon found' } });
            conn.close(1011, 'daemon_not_running');
            return;
          }
          const daemonClient = await connectDaemonClient(descriptor, 'web', { token: descriptor.token });
          if (conn.closed) {
            pendingDaemonQueues.delete(conn);
            daemonClient.close();
            return;
          }
          daemonClient.onNotification((notification) => {
            const payload = isRecord(notification.payload) ? notification.payload : {};
            const innerNotify = typeof payload.notify === 'string' ? payload.notify : notification.notify;
            if (innerNotify === 'approval.request' || innerNotify === 'question.request') {
              const requestId = typeof payload.requestId === 'string' ? payload.requestId : `daemon-req-${notification.cursor}`;
              const id = `daemon-${requestId}`;
              pendingDaemonInteractions.set(id, {
                kind: innerNotify === 'question.request' ? 'question' : 'approval',
                sessionId: notification.sessionId,
                requestId,
              });
              conn.sendJson({
                id,
                method: innerNotify,
                params: { ...payload, sessionId: notification.sessionId, cursor: notification.cursor, requestId },
              });
              return;
            }
            conn.sendJson({
              ...payload,
              notify: innerNotify,
              sessionId: notification.sessionId,
              cursor: notification.cursor,
            });
          });
          const sendToDaemon = (msg: Record<string, unknown>): void => {
            if (typeof msg.id === 'string' && msg.method === undefined && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))) {
              const interaction = pendingDaemonInteractions.get(msg.id);
              if (interaction !== undefined) {
                pendingDaemonInteractions.delete(msg.id);
                const respondMethod = interaction.kind === 'question' ? 'question.respond' : 'approval.respond';
                const responsePayload = isRecord(msg.result) ? msg.result : { decision: 'unavailable', code: 'web_client_error' };
                void daemonClient.request(respondMethod, {
                  sessionId: interaction.sessionId,
                  requestId: interaction.requestId,
                  response: responsePayload,
                }).catch((error) => {
                  const fields = errorFields(error);
                  conn.sendJson({ error: { code: fields.code ?? 'daemon_respond_failed', message: fields.detail ?? fields.message } });
                });
              } else {
                conn.sendJson({ error: { code: 'interaction_not_registered', message: `interaction ${msg.id} is not registered on the Web daemon bridge` } });
              }
              return;
            }
            if (typeof msg.id === 'string' && typeof msg.method === 'string') {
              const rawParams = isRecord(msg.params) ? msg.params : undefined;
              const params = webWorkspaceRoot !== undefined && rawParams?.projectRoot === undefined
                ? { ...(rawParams ?? {}), projectRoot: webWorkspaceRoot }
                : rawParams;
              const timeoutMs = LONG_DAEMON_METHODS.has(msg.method) ? 0 : undefined;
              void daemonClient.request(msg.method, params, timeoutMs).then(
                (result) => {
                  if ((msg.method === 'session.attach' || msg.method === 'session.replay') && isRecord(result)) {
                    const registerRestored = (kind: 'approval' | 'question', raw: Record<string, unknown>): void => {
                      const reqId = typeof raw.requestId === 'string' && raw.requestId !== '' ? raw.requestId : '';
                      const sid = typeof raw.sessionId === 'string' && raw.sessionId !== ''
                        ? raw.sessionId
                        : (typeof result.sessionId === 'string' ? result.sessionId : '');
                      if (reqId === '' || sid === '') return;
                      const entry = { kind, sessionId: sid, requestId: reqId };
                      pendingDaemonInteractions.set(reqId, entry);
                      pendingDaemonInteractions.set(`daemon-${reqId}`, entry);
                    };
                    if (Array.isArray(result.frames)) {
                      const settledInPage = new Set<string>();
                      for (const frame of result.frames) {
                        if (!isRecord(frame) || !isRecord(frame.payload)) continue;
                        const inner = typeof frame.payload.notify === 'string' ? frame.payload.notify : frame.kind;
                        if ((inner === 'approval.settled' || inner === 'question.settled' || inner === 'interaction.cancelled')
                          && typeof frame.payload.requestId === 'string') {
                          settledInPage.add(frame.payload.requestId);
                          pendingDaemonInteractions.delete(frame.payload.requestId);
                          pendingDaemonInteractions.delete(`daemon-${frame.payload.requestId}`);
                        }
                      }
                      for (const frame of result.frames) {
                        if (!isRecord(frame) || !isRecord(frame.payload)) continue;
                        const inner = typeof frame.payload.notify === 'string' ? frame.payload.notify : frame.kind;
                        if (inner === 'approval.request' || inner === 'question.request') {
                          if (typeof frame.payload.requestId === 'string' && settledInPage.has(frame.payload.requestId)) continue;
                          registerRestored(inner === 'question.request' ? 'question' : 'approval', frame.payload);
                        }
                      }
                    }
                    if (Array.isArray(result.pendingInteractions)) {
                      for (const item of result.pendingInteractions) {
                        if (isRecord(item)) {
                          registerRestored(item.kind === 'question' ? 'question' : 'approval', item);
                        }
                      }
                    }
                  }
                  conn.sendJson({ id: msg.id, result });
                },
                (error) => {
                  const fields = errorFields(error);
                  conn.sendJson({ id: msg.id, error: { code: fields.code ?? 'daemon_request_failed', message: fields.detail ?? fields.message } });
                },
              );
            }
          };
          bridges.set(conn, {
            send: sendToDaemon,
            close: () => { daemonClient.close(); },
          });
          pendingDaemonQueues.delete(conn);
          for (const queued of earlyQueue) {
            sendToDaemon(queued);
          }
        })().catch((error) => {
          pendingDaemonQueues.delete(conn);
          if (!conn.closed) {
            const fields = errorFields(error);
            conn.sendJson({ error: { code: fields.code ?? 'daemon_connect_failed', message: fields.detail ?? fields.message } });
            conn.close(1011, 'daemon_connect_failed');
          }
        });
      },
      onMessage(conn, message) {
        if (!isRecord(message)) return;
        if (message.type === 'ping') {
          conn.sendJson({ type: 'pong', clientKind: conn.clientKind });
          return;
        }
        if (useDaemon) {
          const bridge = bridges.get(conn);
          if (bridge !== undefined) {
            bridge.send(message);
          } else {
            const earlyQueue = pendingDaemonQueues.get(conn);
            if (earlyQueue !== undefined && earlyQueue.length < MAX_PENDING_DAEMON_QUEUE) {
              earlyQueue.push(message);
            }
          }
          return;
        }
        if (typeof message.id === 'string' && message.method === undefined && (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'))) {
          const pendingReq = pendingWebHostRequests.get(message.id);
          if (pendingReq !== undefined) {
            pendingWebHostRequests.delete(message.id);
            if (Object.hasOwn(message, 'error') && message.error !== undefined) {
              const errObj = isRecord(message.error) ? message.error : undefined;
              const detail = typeof errObj?.message === 'string' ? errObj.message : 'web_client_request_failed';
              pendingReq.reject(new Error(detail));
            } else {
              pendingReq.resolve(message.result);
            }
          }
          return;
        }
        if (webHostClient !== undefined && typeof message.id === 'string' && typeof message.method === 'string') {
          void webHostClient.request(message.method, message.params).then(
            (result) => conn.sendJson({ id: message.id, result }),
            (error) => {
              const fields = errorFields(error);
              conn.sendJson({ id: message.id, error: { code: fields.code ?? 'host_request_failed', message: fields.detail ?? fields.message } });
            },
          );
        }
      },
      onClose(conn) {
        webSocketRefs.delete(conn);
        pendingDaemonQueues.delete(conn);
        if (webSocketRefs.size === 0) {
          settlePendingWebHostRequests('web_client_disconnected');
        }
        const bridge = bridges.get(conn);
        if (bridge !== undefined) {
          bridges.delete(conn);
          bridge.close();
        }
      },
    });
    const autoOpen = shouldAutoOpenBrowser(process.env, noOpen);
    if (jsonFlag) {
      console.log(JSON.stringify({
        url: server.url,
        authUrl: server.authUrl,
        host: server.host,
        port: server.port,
        autoOpened: autoOpen,
        daemon: useDaemon,
        staticDir: staticDir ?? null,
      }));
    } else {
      console.log(`Ligule Web listening on ${server.url}`);
      console.log(`Auth URL: ${server.authUrl}`);
      if (!autoOpen) {
        console.log(`Port-forward hint: ssh -L ${server.port}:127.0.0.1:${server.port} <user>@<host>`);
      }
    }
    if (autoOpen) {
      const { spawn } = await import('node:child_process');
      const openCmd = process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', server.authUrl]] as const
        : process.platform === 'darwin'
          ? ['open', [server.authUrl]] as const
          : ['xdg-open', [server.authUrl]] as const;
      const opener = spawn(openCmd[0], [...openCmd[1]], { stdio: 'ignore', detached: true, windowsHide: true });
      opener.on('error', (error) => {
        console.error(t(`无法自动打开浏览器：${error.message}`, `Failed to open browser automatically: ${error.message}`));
      });
      opener.unref();
    }
    await new Promise<void>((resolveDone) => {
      const shutdown = () => {
        void (async () => {
          for (const bridge of bridges.values()) bridge.close();
          bridges.clear();
          webSocketRefs.clear();
          settlePendingWebHostRequests('web_server_closed');
          await server.close();
          if (webHostPair !== undefined && inProcessHost !== undefined) {
            webHostPair.client.output.end();
            await inProcessHost.release();
          }
          webStorage?.close();
        })().finally(() => resolveDone());
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    });
  } catch (error) {
    const fields = errorFields(error);
    printFailure(fields.code ?? 'cli_web_failed', fields.detail);
  }
} else if (command === 'exec-host') {
  const subcommand = rest[0];
  try {
    const {
      asExecHostHandle,
      createContainerExecHost,
      createExecHostRegistry,
      createLocalExecHost,
      createSshExecHost,
      parseContainerExecHostConfigs,
      parseSshExecHostConfigs,
    } = await import('@ligule/core/exec-host.js');
    const { loadConfigLayers } = await import('@ligule/core/tui.js');
    const layers = await loadConfigLayers({ projectRoot: projectFlag ?? process.cwd(), flags });
    const registry = createExecHostRegistry();
    const localHost = await createLocalExecHost({ cwd: projectFlag ?? process.cwd() });
    registry.register(localHost);
    for (const sshCfg of parseSshExecHostConfigs(layers.user)) {
      registry.register(createSshExecHost(sshCfg));
    }
    for (const containerCfg of parseContainerExecHostConfigs(layers.user)) {
      registry.register(createContainerExecHost(containerCfg));
    }
    try {
      if (subcommand === 'list') {
        const list = registry.list();
        if (jsonFlag) console.log(JSON.stringify(list, null, 2));
        else {
          for (const item of list) {
            console.log(`${item.handle}\t${item.kind}\t${item.displayName}`);
          }
        }
      } else if (subcommand === 'check') {
        const handleArg = rest[1];
        if (!handleArg) {
          printFailure('cli_exec_host_handle_required', t('exec-host check 需要指定 <handle>', 'exec-host check requires <handle>'));
        } else {
          const startedAt = Date.now();
          const targetHandle = asExecHostHandle(handleArg);
          const caps = await registry.probe(targetHandle);
          const elapsedMs = Date.now() - startedAt;
          const payload = {
            handle: targetHandle,
            protocol: `${caps.protocol.major}.${caps.protocol.minor}`,
            platform: caps.platform,
            runners: caps.sandbox.runners,
            enforcement: caps.sandbox.enforcement,
            capabilities: caps.capabilities,
            elapsedMs,
          };
          if (jsonFlag) console.log(JSON.stringify(payload, null, 2));
          else {
            console.log(`${payload.handle}: protocol=${payload.protocol} platform=${payload.platform} enforcement=${payload.enforcement} runners=${payload.runners.join(',') || 'none'} elapsedMs=${payload.elapsedMs}`);
          }
        }
      } else {
        printFailure(
          'cli_exec_host_subcommand_invalid',
          t('exec-host 需要子命令：list 或 check <handle>', 'exec-host requires a subcommand: list or check <handle>'),
        );
      }
    } finally {
      await registry.dispose();
    }
  } catch (error) {
    const fields = errorFields(error);
    printFailure(fields.code ?? 'cli_exec_host_failed', fields.detail);
  }
} else if (command === 'daemon') {
  const [subcommand] = rest;
  try {
    const {
      connectDaemonClient,
      createDaemonServer,
      isProcessAlive,
      loadDaemonUserConfig,
      readDaemonDescriptor,
    } = await import('@ligule/core/daemon.js');
    if (subcommand === 'start') {
      const detach = detachFlag;
      if (detach) {
        let existing;
        let failed = false;
        try {
          existing = await readDaemonDescriptor();
        } catch (error) {
          const fields = errorFields(error);
          printFailure(fields.code ?? 'daemon_descriptor_invalid', fields.detail);
          failed = true;
        }
        if (!failed && existing !== undefined && isProcessAlive(existing.pid)) {
          printFailure('daemon_already_running', t(
            `daemon 已在运行：pid=${existing.pid} endpoint=${existing.endpoint}`,
            `daemon is already running: pid=${existing.pid} endpoint=${existing.endpoint}`,
          ));
          failed = true;
        }
        if (!failed) {
          const { spawn } = await import('node:child_process');
          const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'daemon', 'start', ...(jsonFlag ? ['--json'] : [])], {
            detached: true,
            stdio: 'ignore',
            env: process.env,
          });
          let exitedEarly: number | null = null;
          child.once('exit', (code) => { exitedEarly = code ?? 1; });
          child.unref();
          const deadline = Date.now() + 5_000;
          let ready = await readDaemonDescriptor();
          let pingOk = false;
          while (Date.now() < deadline && exitedEarly === null) {
            if (ready !== undefined && ready.pid === child.pid && isProcessAlive(ready.pid)) {
              try {
                const probe = await connectDaemonClient(ready, 'cli');
                try {
                  await probe.request('ping', {}, 1_000);
                  pingOk = true;
                } finally {
                  probe.close();
                }
                break;
              } catch (probeError) {
                const code = errorFields(probeError).code;
                const transient = code === 'ECONNREFUSED' || code === 'ENOENT' || code === 'daemon_connection_error' || code === 'daemon_handshake_timeout';
                if (!transient) throw probeError;
              }
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
            ready = await readDaemonDescriptor();
          }
          if (!pingOk || ready === undefined || ready.pid !== child.pid || !isProcessAlive(ready.pid)) {
            printFailure('cli_daemon_start_timeout', t(
              `后台 daemon 启动失败${exitedEarly === null ? '（超时）' : `（退出码 ${exitedEarly}）`}`,
              `background daemon failed to start${exitedEarly === null ? ' (timeout)' : ` (exit code ${exitedEarly})`}`,
            ));
          } else if (jsonFlag) {
            console.log(JSON.stringify({
              running: true,
              detached: true,
              pid: ready.pid,
              instanceId: ready.instanceId,
              endpoint: ready.endpoint,
              protocolVersion: ready.protocolVersion,
              startedAt: ready.startedAt,
            }));
          } else {
            console.log(t(
              `daemon 已在后台启动：pid=${ready.pid} endpoint=${ready.endpoint}`,
              `daemon started in background: pid=${ready.pid} endpoint=${ready.endpoint}`,
            ));
          }
        }
      } else {
        const daemonUserConfig = await loadDaemonUserConfig();
        const server = createDaemonServer(daemonUserConfig);
        const descriptor = await server.start();
        if (jsonFlag) {
          console.log(JSON.stringify({
            running: true,
            pid: descriptor.pid,
            instanceId: descriptor.instanceId,
            endpoint: descriptor.endpoint,
            protocolVersion: descriptor.protocolVersion,
            startedAt: descriptor.startedAt,
          }));
        } else {
          console.log(t(
            `daemon 已启动：pid=${descriptor.pid} endpoint=${descriptor.endpoint}`,
            `daemon started: pid=${descriptor.pid} endpoint=${descriptor.endpoint}`,
          ));
        }
        await new Promise<void>((resolve) => {
          let closing = false;
          let timer: ReturnType<typeof setInterval> | undefined;
          const onSignal = () => { shutdown(); };
          const shutdown = () => {
            if (closing) return;
            closing = true;
            if (timer !== undefined) clearInterval(timer);
            process.off('SIGINT', onSignal);
            process.off('SIGTERM', onSignal);
            void server.stop().finally(() => resolve());
          };
          process.once('SIGINT', onSignal);
          process.once('SIGTERM', onSignal);
          timer = setInterval(() => {
            void readDaemonDescriptor().then((current) => {
              if (current === undefined || current.instanceId !== descriptor.instanceId) {
                shutdown();
              }
            }).catch((error) => {
              console.error(String(error));
              shutdown();
            });
          }, 250);
          timer.unref();
        });
      }
    } else if (subcommand === 'status') {
      const descriptor = await readDaemonDescriptor();
      if (descriptor === undefined || !isProcessAlive(descriptor.pid)) {
        if (jsonFlag) console.log(JSON.stringify({ running: false }));
        else console.log(t('daemon 未运行', 'daemon is not running'));
        process.exitCode = 1;
      } else {
        const client = await connectDaemonClient(descriptor, 'cli');
        try {
          const status = await client.request<Record<string, unknown>>('daemon.status');
          if (jsonFlag) console.log(JSON.stringify({ running: true, ...status }));
          else console.log(t(
            `daemon 运行中：pid=${String(status.pid)} endpoint=${String(status.endpoint)} clients=${String(status.connectedClients)} workspaces=${String(status.workspaceCount)}`,
            `daemon running: pid=${String(status.pid)} endpoint=${String(status.endpoint)} clients=${String(status.connectedClients)} workspaces=${String(status.workspaceCount)}`,
          ));
        } finally {
          client.close();
        }
      }
    } else if (subcommand === 'stop') {
      const descriptor = await readDaemonDescriptor();
      if (descriptor === undefined || !isProcessAlive(descriptor.pid)) {
        if (jsonFlag) console.log(JSON.stringify({ stopped: false, running: false }));
        else console.log(t('daemon 未运行', 'daemon is not running'));
      } else {
        const client = await connectDaemonClient(descriptor, 'cli', { token: descriptor.token });
        try {
          await client.request('daemon.stop');
        } finally {
          client.close();
        }
        const deadline = Date.now() + 5_000;
        let stopped = false;
        while (Date.now() < deadline) {
          const remaining = await readDaemonDescriptor();
          if (remaining === undefined || remaining.instanceId !== descriptor.instanceId) {
            stopped = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        if (!stopped) {
          if (jsonFlag) {
            console.log(JSON.stringify({
              stopped: false,
              error: { code: 'cli_daemon_stop_timeout', detail: `daemon pid ${descriptor.pid} did not exit within 5000ms` },
            }));
          } else {
            console.error(t(
              `daemon 停止超时：pid=${descriptor.pid} 仍在运行`,
              `daemon stop timed out: pid=${descriptor.pid} is still active`,
            ));
          }
          process.exitCode = 1;
        } else if (jsonFlag) {
          console.log(JSON.stringify({ stopped: true, pid: descriptor.pid, instanceId: descriptor.instanceId }));
        } else {
          console.log(t(`daemon 已停止：pid=${descriptor.pid}`, `daemon stopped: pid=${descriptor.pid}`));
        }
      }
    } else {
      printFailure(
        'cli_daemon_subcommand_invalid',
        t('daemon 需要子命令：start、status 或 stop', 'daemon requires a subcommand: start, status, or stop'),
      );
    }
  } catch (error) {
    const fields = errorFields(error);
    printFailure(fields.code ?? 'cli_daemon_failed', fields.detail);
  }
} else if (command === 'security') {
  try {
    const sub = rest[0] ?? 'scan';
    if (sub !== 'scan') {
      throw new KernelError('cli_security_subcommand_invalid', { detail: 'expected: security scan [--path <dir>] [--json]' });
    }
    const targets: string[] = [];
    for (let i = 1; i < rest.length; i += 1) {
      const token = rest[i];
      if (token === '--path' && rest[i + 1]) {
        targets.push(rest[i + 1]!);
        i += 1;
      } else {
        throw new KernelError('cli_security_arg_invalid', { detail: String(token) });
      }
    }
    if (targets.length === 0) {
      const { homedir } = await import('node:os');
      const { dataRoot } = await import('@ligule/core/tui.js');
      const root = dataRoot();
      targets.push(
        join(root, 'extensions'),
        join(root, 'skills'),
        join(root, 'config.toml'),
        join(homedir(), '.agents', 'skills'),
        join(process.cwd(), '.agents', 'skills'),
        join(process.cwd(), '.ligule', 'skills'),
        join(process.cwd(), '.ligule', 'modes'),
        join(process.cwd(), '.ligule', 'mcp.json'),
        join(process.cwd(), '.ligule', 'config.toml'),
        join(process.cwd(), '.ligule', 'config.local.toml'),
      );
    }
    const { scanSecurityTargets } = await import('@ligule/core/security.js');
    const report = await scanSecurityTargets(targets);
    if (jsonFlag) {
      console.log(JSON.stringify({ ok: !report.blocked, report }));
    } else {
      console.log(`scanned=${report.scannedFiles} critical=${report.counts.critical} high=${report.counts.high} medium=${report.counts.medium} low=${report.counts.low} blocked=${report.blocked}`);
      for (const finding of report.findings) {
        console.log(`${finding.severity.toUpperCase()}\t${finding.ruleId}\t${finding.file}:${finding.line ?? 0}\t${finding.summary}`);
      }
    }
    if (report.blocked) {
      process.exitCode = 1;
    }
  } catch (error) {
    const fields = errorFields(error);
    printFailure(fields.code ?? 'cli_security_failed', fields.detail);
  }
} else if (command === 'eval-gate') {
  try {
    const { readFile } = await import('node:fs/promises');
    const {
      activateInitialBaseline,
      listAudit,
      recordCandidate,
      runPairedEvaluation,
    } = await import('@ligule/core/eval-gate.js');
    const storage = openHostRuntimeStorage({ resume: false });
    try {
      const sub = rest[0] ?? 'audit';
      if (sub === 'record') {
        let configPath: string | undefined;
        let label: string | undefined;
        let traceRef: string | undefined;
        let evidenceRef: string | undefined;
        for (let i = 1; i < rest.length; i += 1) {
          const token = rest[i];
          if (token === '--config') { configPath = rest[i + 1]; i += 1; }
          else if (token === '--label') { label = rest[i + 1]; i += 1; }
          else if (token === '--trace-ref') { traceRef = rest[i + 1]; i += 1; }
          else if (token === '--evidence-ref') { evidenceRef = rest[i + 1]; i += 1; }
          else throw new KernelError('cli_eval_gate_arg_invalid', { detail: String(token) });
        }
        if (!configPath) throw new KernelError('cli_eval_gate_config_required');
        const config = JSON.parse(await readFile(configPath, 'utf8')) as unknown;
        const recorded = recordCandidate(storage.sqlite, {
          config,
          ...(label === undefined ? {} : { label }),
          ...(traceRef === undefined ? {} : { traceRef }),
          ...(evidenceRef === undefined ? {} : { evidenceRef }),
        });
        console.log(jsonFlag ? JSON.stringify({ ok: true, candidate: recorded }) : `${recorded.contentHash}\t${recorded.id}`);
      } else if (sub === 'activate-initial') {
        const candidateHash = rest[1];
        let evidenceRef: string | undefined;
        for (let i = 2; i < rest.length; i += 1) {
          const token = rest[i];
          if (token === '--evidence-ref') { evidenceRef = rest[i + 1]; i += 1; }
          else throw new KernelError('cli_eval_gate_arg_invalid', { detail: String(token) });
        }
        if (!candidateHash) throw new KernelError('cli_eval_gate_hash_required');
        const active = activateInitialBaseline(storage.sqlite, {
          candidateHash,
          ...(evidenceRef === undefined ? {} : { evidenceRef }),
        });
        console.log(jsonFlag ? JSON.stringify({ ok: true, active }) : `${active.slot}\t${active.candidateId}`);
      } else if (sub === 'run') {
        let candidateHash: string | undefined;
        let baselineHash: string | undefined;
        let measurementsPath: string | undefined;
        let evidenceRef: string | undefined;
        let minSamples = 1;
        let minMeanDelta = 0;
        let minWinRate = 0.5;
        const seeds: number[] = [];
        for (let i = 1; i < rest.length; i += 1) {
          const token = rest[i];
          if (token === '--candidate') { candidateHash = rest[i + 1]; i += 1; }
          else if (token === '--baseline') { baselineHash = rest[i + 1]; i += 1; }
          else if (token === '--seed') {
            const rawSeed = rest[i + 1];
            const parsedSeed = Number(rawSeed);
            if (rawSeed === undefined || !Number.isSafeInteger(parsedSeed)) {
              throw new KernelError('cli_eval_gate_seed_invalid', { detail: String(rawSeed) });
            }
            seeds.push(parsedSeed);
            i += 1;
          }
          else if (token === '--measurements') { measurementsPath = rest[i + 1]; i += 1; }
          else if (token === '--evidence-ref') { evidenceRef = rest[i + 1]; i += 1; }
          else if (token === '--min-samples') { minSamples = Number(rest[i + 1]); i += 1; }
          else if (token === '--min-mean-delta') { minMeanDelta = Number(rest[i + 1]); i += 1; }
          else if (token === '--min-win-rate') { minWinRate = Number(rest[i + 1]); i += 1; }
          else throw new KernelError('cli_eval_gate_arg_invalid', { detail: String(token) });
        }
        if (!candidateHash || !baselineHash || !measurementsPath || seeds.length === 0) {
          throw new KernelError('cli_eval_gate_args_required');
        }
        const measurements = JSON.parse(await readFile(measurementsPath, 'utf8')) as Parameters<typeof runPairedEvaluation>[1]['measurements'];
        const outcome = runPairedEvaluation(storage.sqlite, {
          candidateHash,
          baselineHash,
          seeds,
          measurements,
          minSamples,
          minMeanDelta,
          minWinRate,
          ...(evidenceRef === undefined ? {} : { evidenceRef }),
        });
        console.log(jsonFlag ? JSON.stringify({ ok: true, result: outcome }) : `${outcome.verdict}\t${outcome.runId}\t${outcome.reason}`);
      } else if (sub === 'audit') {
        const entries = listAudit(storage.sqlite);
        if (jsonFlag) {
          console.log(JSON.stringify({ ok: true, audit: entries }));
        } else {
          for (const entry of entries) {
            console.log(`${entry.createdAt}\t${entry.action}\t${entry.fromCandidateId ?? '-'}\t${entry.toCandidateId ?? '-'}\t${entry.reason}`);
          }
        }
      } else {
        throw new KernelError('cli_eval_gate_subcommand_invalid', { detail: 'expected record|activate-initial|run|audit' });
      }
    } finally {
      storage.close();
    }
  } catch (error) {
    const fields = errorFields(error);
    printFailure(fields.code ?? 'cli_eval_gate_failed', fields.detail);
  }
} else if (command === 'im') {
  try {
    const sub = rest[0] ?? 'status';
    if (sub !== 'status') {
      throw new KernelError('cli_im_subcommand_invalid', { detail: 'expected: im status' });
    }
    const { readDaemonControlDescriptor, connectDaemonClient } = await import('@ligule/core/daemon.js');
    let source: 'daemon' | 'sqlite' = 'sqlite';
    let imStatus: {
      adapters: readonly string[];
      allowlistChats: number;
      allowlistSenders: number;
      pendingMessages: number;
      receiptsByStatus: Record<string, number>;
    } | undefined;
    const desc = await readDaemonControlDescriptor();
    if (desc !== undefined) {
      let client: Awaited<ReturnType<typeof connectDaemonClient>> | undefined;
      try {
        client = await connectDaemonClient(desc, 'cli', { token: desc.controlToken });
      } catch (connectError) {
        const code = (connectError as NodeJS.ErrnoException | undefined)?.code;
        if (code !== 'ENOENT' && code !== 'ECONNREFUSED') {
          throw connectError;
        }
      }
      if (client !== undefined) {
        try {
          imStatus = await client.request('im.status', {}) as typeof imStatus;
          source = 'daemon';
        } finally {
          client.close();
        }
      }
    }
    if (imStatus === undefined) {
      const { createImService } = await import('@ligule/core/im.js');
      const storage = openHostRuntimeStorage({ resume: false });
      try {
        imStatus = createImService({ db: storage.sqlite }).status();
      } finally {
        storage.close();
      }
    }
    if (jsonFlag) {
      console.log(JSON.stringify({ ok: true, source, status: imStatus }));
    } else {
      console.log(`source=${source}`);
      console.log(`adapters=${imStatus.adapters.join(',') || 'none'}`);
      console.log(`allowlist_chats=${imStatus.allowlistChats} allowlist_senders=${imStatus.allowlistSenders}`);
      console.log(`pending_messages=${imStatus.pendingMessages}`);
      console.log(`receipts confirmed=${imStatus.receiptsByStatus.confirmed} failed=${imStatus.receiptsByStatus.failed} partial=${imStatus.receiptsByStatus.partial} uncertain=${imStatus.receiptsByStatus.uncertain}`);
    }
  } catch (error) {
    const fields = errorFields(error);
    printFailure(fields.code ?? 'cli_im_failed', fields.detail);
  }
} else if (command === 'schedule') {
  try {
    const {
      addAutomation,
      listAutomations,
      removeAutomation,
      setAutomationEnabled,
    } = await import('@ligule/core/automation.js');
    const storage = openHostRuntimeStorage({ resume: false });
    try {
      const sub = rest[0] ?? 'list';
      if (sub === 'list') {
        const items = listAutomations(storage.sqlite);
        if (jsonFlag) {
          console.log(JSON.stringify({ ok: true, automations: items }));
        } else if (items.length === 0) {
          console.log(t('没有已注册的定时例程', 'No scheduled automations'));
        } else {
          for (const item of items) {
            console.log(`${item.id}\t${item.kind}\t${item.enabled ? 'enabled' : 'disabled'}\t${item.scheduleExpr ?? '-'}\t${item.grantId}\t${item.name}`);
          }
        }
      } else if (sub === 'add') {
        let name: string | undefined;
        let kind: 'cron' | 'webhook' = 'cron';
        let cronExpr: string | undefined;
        let promptTemplate: string | undefined;
        for (let i = 1; i < rest.length; i += 1) {
          const token = rest[i];
          if (token === '--name') { name = rest[i + 1]; i += 1; }
          else if (token === '--kind') {
            const v = rest[i + 1];
            i += 1;
            if (v !== 'cron' && v !== 'webhook') {
              throw new KernelError('cli_schedule_arg_invalid', { detail: `--kind must be cron or webhook, got ${String(v)}` });
            }
            kind = v;
          }
          else if (token === '--cron') { cronExpr = rest[i + 1]; i += 1; }
          else if (token === '--prompt') { promptTemplate = rest[i + 1]; i += 1; }
          else throw new KernelError('cli_schedule_arg_invalid', { detail: String(token) });
        }
        if (!name || !grantFlag || !promptTemplate || (kind === 'cron' && !cronExpr)) {
          throw new KernelError('cli_schedule_args_required', { detail: 'usage: schedule add [--kind cron|webhook] --name <n> [--cron "<expr>"] --grant <id> --prompt "<text>" [--project <root>]' });
        }
        const { realpath } = await import('node:fs/promises');
        const workspace = await realpath(projectFlag ?? process.cwd());
        const { isTrusted } = await import('@ligule/core/kernel/workspace-trust.js');
        if (!(await isTrusted(workspace))) {
          throw new KernelError('control_project_untrusted', { detail: workspace });
        }
        const { delegationPathOf, requireDelegationGrant } = await import('@ligule/core/tui.js');
        await requireDelegationGrant(delegationPathOf(), grantFlag, workspace);
        const created = addAutomation(storage.sqlite, {
          kind,
          name,
          workspaceIdentity: workspace,
          ...(kind === 'cron' ? { scheduleExpr: cronExpr } : {}),
          grantId: grantFlag,
          promptTemplate,
        });
        let daemonNotified = false;
        try {
          const { connectDaemonClient, isProcessAlive, readDaemonControlDescriptor } = await import('@ligule/core/daemon.js');
          const descriptor = await readDaemonControlDescriptor();
          if (descriptor !== undefined && isProcessAlive(descriptor.pid)) {
            const client = await connectDaemonClient(descriptor, 'cli');
            try {
              await client.request('automation.reconcile', {}, 2_000);
              daemonNotified = true;
            } finally {
              client.close();
            }
          }
        } catch (notifyError) {
          const code = errorFields(notifyError).code;
          if (code !== 'ENOENT' && code !== 'ECONNREFUSED') {
            process.stderr.write(`schedule_daemon_notify_failed: ${code ?? String(notifyError)}\n`);
          }
        }
        console.log(jsonFlag ? JSON.stringify({ ok: true, automation: created, daemonNotified }) : `${created.id}\t${created.name}\t${created.nextRunAt ?? ''}`);
      } else if (sub === 'enable' || sub === 'disable') {
        const id = rest[1];
        if (!id) throw new KernelError('cli_schedule_id_required');
        if (sub === 'enable') {
          const existing = listAutomations(storage.sqlite).find((item) => item.id === id);
          if (existing === undefined) throw new KernelError('automation_not_found', { detail: id });
          const { isTrusted } = await import('@ligule/core/kernel/workspace-trust.js');
          if (!(await isTrusted(existing.workspaceIdentity))) {
            throw new KernelError('control_project_untrusted', { detail: existing.workspaceIdentity });
          }
          const { delegationPathOf, requireDelegationGrant } = await import('@ligule/core/tui.js');
          await requireDelegationGrant(delegationPathOf(), existing.grantId, existing.workspaceIdentity);
        }
        const updated = setAutomationEnabled(storage.sqlite, id, sub === 'enable');
        let daemonNotified = false;
        if (sub === 'enable') {
          try {
            const { connectDaemonClient, isProcessAlive, readDaemonControlDescriptor } = await import('@ligule/core/daemon.js');
            const descriptor = await readDaemonControlDescriptor();
            if (descriptor !== undefined && isProcessAlive(descriptor.pid)) {
              const client = await connectDaemonClient(descriptor, 'cli');
              try {
                await client.request('automation.reconcile', {}, 2_000);
                daemonNotified = true;
              } finally {
                client.close();
              }
            }
          } catch (notifyError) {
            const code = errorFields(notifyError).code;
            if (code !== 'ENOENT' && code !== 'ECONNREFUSED') {
              process.stderr.write(`schedule_daemon_notify_failed: ${code ?? String(notifyError)}\n`);
            }
          }
        }
        console.log(jsonFlag ? JSON.stringify({ ok: true, automation: updated, ...(sub === 'enable' ? { daemonNotified } : {}) }) : `${updated.id}\t${updated.enabled ? 'enabled' : 'disabled'}`);
      } else if (sub === 'remove') {
        const id = rest[1];
        if (!id) throw new KernelError('cli_schedule_id_required');
        const removed = removeAutomation(storage.sqlite, id);
        if (!removed) throw new KernelError('automation_not_found', { detail: id });
        console.log(jsonFlag ? JSON.stringify({ ok: true, removed: id }) : id);
      } else {
        throw new KernelError('cli_schedule_subcommand_invalid', { detail: 'expected list|add|enable|disable|remove' });
      }
    } finally {
      storage.close();
    }
  } catch (error) {
    const fields = errorFields(error);
    printFailure(fields.code ?? 'cli_schedule_failed', fields.detail);
  }
} else if (command === 'mcp-server') {
  try {
    if (projectFlag === undefined || rest.length > 0 || jsonFlag) throw new KernelError('control_project_required');
    const { serveMcp } = await import('@ligule/core/host/mcp-server.js');
    await serveMcp({ projectRoot: projectFlag, version: pkg.version, flags, modeName: modeFlag, operator: operatorFlag, grantId: grantFlag });
  } catch (error) {
    const { controlErrorCode } = await import('@ligule/core/host/control.js');
    process.stderr.write(`${controlErrorCode(error)}\n`);
    process.exitCode = 1;
  }
} else if (command === 'acp') {
  try {
    if (projectFlag === undefined || rest.length > 0 || jsonFlag) throw new KernelError('control_project_required');
    const { startAcpServer } = await import('@ligule/core/acp.js');
    await startAcpServer({ projectRoot: projectFlag, version: pkg.version, flags, modeName: modeFlag, operator: operatorFlag, grantId: grantFlag });
  } catch (error) {
    const { controlErrorCode } = await import('@ligule/core/host/control.js');
    process.stderr.write(`${controlErrorCode(error)}\n`);
    process.exitCode = 1;
  }
} else if (command === 'host') {
  // Desktop 或脚本启动此进程后，双方通过 stdio 逐行交换 JSON；本地不开放网络端口。
  let storage: ReturnType<typeof openHostRuntimeStorage> | undefined;
  try {
    const { config, extensions, layers } = await configSnapshot();
    storage = openHostRuntimeStorage({ resume: true });
    process.once('exit', () => storage?.close());
    // 启动端负责解析可写配置层的路径；Host 只接收层名、允许字段和读取版本。
    // 同时传入四层配置以便报告值的来源；`--config` 层只读。
    // `ligule host` 提供配置写入接口，普通 TUI 和 `ligule run` 不开放此入口。
    serveHost({
      config,
      // 模型尚未配置时仍启动 Host，以便客户端先写入设置；提交任务时再报告缺少的字段。
      provider: hostProviderFromConfig(config),
      policy: config.policy,
      permission: await createInteractivePermissionContext({ shellConfig: config, workspaceRoot: config.workspaceRoot }),
      extensions,
      loadEnvironment: projectEnvironment,
      // 由 Desktop 或脚本启动时，客户端可以回答模型提问和审批请求。
      interactive: true,
      // 将四层配置交给 Host，由 Host 为每个项目环境创建可写层的存储。
      // 启动端解析路径和文件名；Host 只接收层名、允许字段和读取版本。
      configLayers: layers,
      configStoreFor: (projectRoot, ownLayers) => createConfigStore({ projectRoot, layers: ownLayers }),
      sqlite: storage.sqlite,
      durable: storage.durable,
      onClose: () => {
        storage?.close();
      },
      ...resolveMode(config),
    });
  } catch (error) {
    storage?.close();
    const fields = errorFields(error);
    printFailure(fields.code ?? 'cli_host_failed', fields.detail);
  }
} else if (command === 'tui' || command === undefined) {
  // TUI 是另一个 Host 协议客户端，在同一进程中通过内存连接通信，只处理协议帧。
  // TUI 需要交互式终端；管道不支持 raw mode、按键输入或屏幕重绘。
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    printFailure('tui_terminal_required', t('tui 需要交互式终端；在脚本中请使用 ligule run', 'tui needs an interactive terminal; use ligule run from a script'));
  } else {
    try {
      configureTerminalColors(process.env);
      const { confirmWorkspaceTrust } = await import('./tui/trust.js');
      // 在读取项目配置和资源前确认目录信任；用户拒绝时不创建 Host 或会话。
      if (await confirmWorkspaceTrust(process.cwd(), { locale: locale ?? languageOf('auto') })) {
        const { config, extensions, layers } = await configSnapshot();
        const { runTui } = await import('./tui/start.js');
        await runTui({
          config,
          screenCaptureConsent: screenCaptureFlag,
          provider: hostProviderFromConfig(config),
          policy: config.policy,
          extensions,
          locale,
          daemon: daemonFlag || process.env.LIGULE_DAEMON === '1',
          ...resolveMode(config),
          configLayers: layers,
          configStoreFor: (projectRoot, ownLayers) => createConfigStore({ projectRoot, layers: ownLayers }),
          loadEnvironment: projectEnvironment,
        });
      }
    } catch (error) {
      const fields = errorFields(error);
      const missing = fields.code === 'ERR_MODULE_NOT_FOUND' && /Cannot find package '(marked|highlight\.js|string-width)'/.test(fields.message ?? String(error));
      printFailure(missing ? 'tui_dependency_missing' : fields.code ?? 'cli_tui_failed',
        missing ? t('tui 需要可选依赖：npm install marked highlight.js string-width', 'the terminal UI requires optional dependencies: npm install marked highlight.js string-width') : fields.detail);
    }
  }
} else if (command === '--help' || command === '-h') {
  if (locale === undefined) {
    try { setLocale((await configSnapshot()).config); } catch { setLocale(undefined); }
  }
  console.log(t(`ligule ${pkg.version} - 开发版本，请勿用于正式环境。`, `ligule ${pkg.version} - development build; do not use in production.`));
  console.log(t('命令：tools、skills、extensions、sessions、workspaces、storage inspect|cleanup、policy <session-id>、goal get|set|pause|resume|clear --session <id>、review --objective <text> [--max-rounds <n>] [--diff-file <path>] [--session <id>]、memory list|consolidate|forget <scope>/<slug>、exec-host list|check <handle>、web [--port <n>] [--host 127.0.0.1] [--static-dir <dir>] [--daemon] [--no-open]、daemon start|status|stop、run <text>、resume <id> <text>、call <tool> [json-args]、tui、host、--version', 'Commands: tools, skills, extensions, sessions, workspaces, storage inspect|cleanup, policy <session-id>, goal get|set|pause|resume|clear --session <id>, review --objective <text> [--max-rounds <n>] [--diff-file <path>] [--session <id>], memory list|consolidate|forget <scope>/<slug>, exec-host list|check <handle>, web [--port <n>] [--host 127.0.0.1] [--static-dir <dir>] [--daemon] [--no-open], daemon start|status|stop, run <text>, resume <id> <text>, call <tool> [json-args], tui, host, --version'));
  console.log(t('直接运行 ligule 打开终端界面；tui 子命令仍可使用。', 'Run ligule without a command to open the terminal UI; the tui subcommand remains available.'));
  console.log(t('mcp-server --project <绝对目录>：启动本地 stdio MCP 控制器；默认只读。使用 --grant <ID> 引用可信界面预先创建的外控授权。', 'mcp-server --project <absolute-directory>: start a local stdio MCP controller; read-only by default. Use --grant <ID> to reference a grant created in a trusted interface.'));
  console.log(t('mcp-server --operator：明确授权该本地 MCP 客户端读取并回应真实待决的审批/提问，以及修改会话级设置；Policy 的拒绝规则仍生效。', 'mcp-server --operator: authorize this local MCP client to review and answer real pending approvals/questions and change session settings; Policy denials remain in force.'));
  console.log(t('acp --project <绝对目录> [--grant <ID>] [--operator]：启动实验性本地 stdio ACP（Agent Client Protocol）服务端；默认拒绝需审批操作。', 'acp --project <absolute-directory> [--grant <ID>] [--operator]: start the experimental local stdio ACP (Agent Client Protocol) server; denies approval-required actions by default.'));
  console.log(t('schedule list|add|enable|disable|remove：管理持久化 Cron 定时例程（add 需要 --name、--cron、--grant、--prompt）。', 'schedule list|add|enable|disable|remove: manage persistent Cron automations (add requires --name, --cron, --grant, --prompt).'));
  console.log(t('im status：查看 IM 自动化服务适配器、白名单计数、待处理消息与回执状态摘要（不含凭据）。', 'im status: show IM automation adapters, allowlist counts, pending messages, and receipt summary (no credentials).'));
  console.log(t('eval-gate record|activate-initial|run|audit：基于 SQLite 只增审计表的 Harness 自评回归门禁。', 'eval-gate record|activate-initial|run|audit: Harness evaluation regression gate backed by append-only SQLite audit tables.'));
  console.log(t('security scan [--path <dir>] [--json]：AgentShield 静态安全扫描；命中 critical 风险时返回非零退出码。', 'security scan [--path <dir>] [--json]: AgentShield static security scan; exits non-zero when critical findings are detected.'));
  console.log(t('run/resume/tui --allow-screen-capture：明确允许本进程的会话及内部子代理截图；不改变工具模式、Shell 权限或其他授权。', 'run/resume/tui --allow-screen-capture: explicitly permit screen capture by this process’s Sessions and internal children; tool modes, shell permissions and other grants remain independent.'));
  console.log(t('run/review --allow-full-access：本次运行明确使用本机完整文件、进程和网络权限；命令以当前操作系统用户身份运行，不提供 OS 沙箱。Policy 审批和拒绝规则仍生效；此选项不受配置文件控制。',
    'run/review --allow-full-access: explicitly grant this run full local file, process, and network permissions. Commands run as the current OS user without an OS sandbox. Policy approvals and denials still apply; config files cannot enable this option.'));
  console.log(t('选项：--config <key.path=value>（可重复）、--mode <name>、--project <绝对目录>、--grant <ID>、--operator、--daemon、--detach、--json、--lang <zh|en|auto>', 'Options: --config <key.path=value> (repeatable), --mode <name>, --project <absolute-directory>, --grant <ID>, --operator, --daemon, --detach, --json, --lang <zh|en|auto>'));
  console.log(t('--json 与 run 一起使用时输出机器可读终态，不包含回答正文；失败以非零状态退出。', '--json with run prints a machine-readable terminal result without response text; failures exit non-zero.'));
  console.log(t('run、tui 和 host 从配置读取 model.api、model.baseURL 与 model.model；密钥由 model.apiKeyEnv 指定，未设置时读取 LIGULE_API_KEY。', 'run, tui and host read model.api, model.baseURL and model.model from config; the key uses model.apiKeyEnv, or LIGULE_API_KEY when unset.'));
  console.log(t('run、tui 和 host 默认使用 minimal 模式；--mode 可覆盖 mode 配置。tools 和 call 不读取模式。', 'run, tui and host use the minimal mode by default; --mode overrides the mode config. tools and call do not read a mode.'));
  console.log(t('skills 列出已加载的技能与未加载原因；它不读取模型配置。', 'skills lists loaded skills and why others were skipped; it does not read model config.'));
  console.log(t('个人配置位于 ~/.ligule；可用绝对路径设置 LIGULE_HOME。', 'Personal config lives in ~/.ligule; set LIGULE_HOME to use an absolute path.'));
} else {
  // 未知命令应以失败状态退出，避免脚本把帮助文本误判为成功。
  printFailure('cli_command_unknown', t(`“${command}”不是有效命令；运行 ligule --help 查看命令列表`, `"${command}" is not a command; run ligule --help to list commands`));
}
