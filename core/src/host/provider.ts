import { KernelError } from '../kernel/error.js';
import type { ConfigSnapshot } from '../kernel/config.js';
import {
  createDefaultModelService,
  type RuntimeGenerationOptions,
  type RuntimeModelProvider,
} from '../runtime/index.js';
import { resolveModel, type ModelRole, type ModelSelection } from '../kernel/model-services.js';

export type HostGenerationOptions = RuntimeGenerationOptions;
export type HostProvider = RuntimeModelProvider;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function modelSelectionOf(model: Record<string, unknown>): ModelSelection | undefined {
  return isRecord(model.selection) && typeof model.selection.provider === 'string' && typeof model.selection.model === 'string'
    ? { provider: model.selection.provider, model: model.selection.model }
    : undefined;
}

const defaultModelService = createDefaultModelService();

/** 选择配置声明的接口格式和能力；凭据在发送请求时解析。 */
export function providerFromConfig(config: ConfigSnapshot, generation: HostGenerationOptions = {}): HostProvider {
  if (!isRecord(config.model)) throw new KernelError('host_model_config_missing', { detail: 'config.model.baseURL and config.model.model' });
  // Validate selection upfront so callers receive the canonical error shape.
  resolveModel(config.model);
  return defaultModelService.resolveProvider(config, generation);
}

/** 按角色解析配置声明的模型服务与模型；未配置角色继承 primary 或默认模型。 */
export function roleProviderFromConfig(
  config: ConfigSnapshot,
  role: ModelRole,
  generation: HostGenerationOptions = {},
): HostProvider {
  if (!isRecord(config.model)) throw new KernelError('host_model_config_missing', { detail: 'config.model.baseURL and config.model.model' });
  resolveModel(config.model);
  return defaultModelService.resolveRoleProvider(config, role, generation);
}

function pendingProvider(error: KernelError): HostProvider {
  const refuse = () => { throw error; };
  return {
    name: 'pending', model: null, pending: true, withModel: refuse, withGeneration: refuse,
    stream: async function* () { refuse(); },
  };
}

/** 未配置模型服务时 Host 仍可处理配置请求；开始轮次时明确返回配置错误。 */
export function hostProviderFromConfig(config: ConfigSnapshot, generation: HostGenerationOptions = {}): HostProvider {
  try {
    return providerFromConfig(config, generation);
  } catch (error) {
    const code = isRecord(error) && typeof error.code === 'string' ? error.code : undefined;
    if (!['host_model_config_missing', 'provider_api_form_required', 'provider_base_url_required', 'provider_model_required', 'model_service_not_found', 'model_not_available'].includes(code ?? '')) throw error;
    if (!(error instanceof KernelError)) throw error;
    return pendingProvider(error);
  }
}
