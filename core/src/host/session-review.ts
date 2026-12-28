import { createConfig, type ConfigSnapshot } from '../kernel/config.js';
import { KernelError } from '../kernel/error.js';
import { hasRoleRoute, type ModelRole } from '../kernel/model-services.js';
import type { LoggerBackend } from '../kernel/log.js';
import type { PolicyReviewRecord, PolicyReviewRequest, PolicyRule } from '../kernel/policy.js';
import type { ReviewFacts } from '../kernel/reviewer.js';
import type { SessionLog } from '../session/session.js';
import type { DelegationGrant } from './agent-control.js';
import type { HostGenerationOptions, HostProvider } from './provider.js';
import { inactiveGrantOutcome, isGrantActive, selectReviewEvidence, staleReviewOutcome } from './review-evidence.js';
import { createSessionReviewer, narrowReviewerSettings, reviewerRouteFields, reviewerSettings } from './reviewer.js';
import { runAdversarialReview, type AdversarialReviewInput, type AdversarialReviewResult } from './adversarial-review.js';
import type { HostSessionBase, ProjectEnvironment } from './types.js';

export function trustedReviewerConfig({ config, layers }: Pick<ProjectEnvironment, 'config' | 'layers'>): ConfigSnapshot | undefined {
  const trusted = Object.keys(layers).length === 0
    ? undefined
    : createConfig({ user: layers.user ?? {}, flag: layers.flag ?? {} });
  const fields = reviewerRouteFields(trusted ?? config);
  if (fields.length > 0) {
    throw new KernelError('reviewer_route_removed', {
      detail: `the [reviewer] table still sets ${fields.join(', ')}; the reviewer always uses the session model, so remove those fields`,
    });
  }
  return trusted;
}

interface SessionReviewContext {
  readonly id: string;
  readonly projectRoot: string;
  readonly config: ConfigSnapshot;
  readonly trustedConfig?: ConfigSnapshot;
  readonly configuredRules?: PolicyRule[];
  readonly session: SessionLog;
  readonly state: Pick<HostSessionBase, 'reviewEvidence' | 'generation' | 'permission' | 'sessionPolicyRules'>;
  readonly workspaceTrusted: boolean;
  readonly logger?: Pick<LoggerBackend, 'log'>;
  readonly initialGrant?: DelegationGrant;
  readonly resolveRoleProvider?: (role: ModelRole, generation?: HostGenerationOptions, model?: Record<string, unknown>) => HostProvider;
  refreshGrant?(): Promise<DelegationGrant | undefined>;
}

function reviewRuleOf(rule: PolicyRule, source: 'session' | 'config'): NonNullable<ReviewFacts['rules']>[number] {
  return {
    tool: rule.tool,
    decision: rule.decision,
    source,
    ...(rule.match === undefined ? {} : { match: rule.match }),
    ...(rule.target === undefined ? {} : { target: rule.target }),
    ...(rule.path === undefined ? {} : { path: rule.path }),
    ...(rule.argsHash === undefined ? {} : { argsHash: rule.argsHash }),
  };
}

export function createSessionReview({
  id, projectRoot, config, trustedConfig, configuredRules, session, state, workspaceTrusted, logger, initialGrant, resolveRoleProvider, refreshGrant,
}: SessionReviewContext) {
  const merged = reviewerSettings(config);
  const trusted = trustedConfig === undefined ? merged : reviewerSettings(trustedConfig);
  if (merged === undefined || trusted === undefined) return undefined;
  const settings = narrowReviewerSettings(merged, trusted);
  const ignoredRouteFields = reviewerRouteFields(config);
  if (ignoredRouteFields.length > 0) {
    try {
      logger?.log?.('reviewer ignores route fields from an untrusted configuration layer', {
        sessionId: id, fields: ignoredRouteFields.join(','),
      });
    } catch { /* 记录失败不影响会话 */ }
  }
  let liveGrant = initialGrant;
  let grantCheckFailed = false;
  const grantInactive = () => grantCheckFailed || (liveGrant !== undefined && !isGrantActive(liveGrant));
  async function refresh() {
    if (refreshGrant === undefined) return;
    try {
      liveGrant = await refreshGrant();
      grantCheckFailed = false;
    } catch {
      grantCheckFailed = true;
    }
  }
  const reviewer = createSessionReviewer({
    settings,
    provider: () => {
      const ceiling = liveGrant?.maxOutputTokens === undefined
        ? settings.maxOutputTokens
        : Math.min(settings.maxOutputTokens, liveGrant.maxOutputTokens);
      const generationModel = state.generation.model;
      if (resolveRoleProvider !== undefined && generationModel !== undefined && hasRoleRoute(generationModel, 'reviewer')) {
        return resolveRoleProvider('reviewer', { outputTokensCeiling: ceiling }, generationModel);
      }
      return state.generation.provider.withGeneration({ outputTokensCeiling: ceiling });
    },
    factsOf: (request): ReviewFacts => ({
      tool: request.tool,
      args: request.input,
      ...(request.command === undefined ? {} : { command: request.command }),
      policyMode: request.policy,
      permission: { profile: state.permission.profile, network: state.permission.network },
      boundary: projectRoot,
      workingDirectory: projectRoot,
      workspaceTrusted,
      ...(request.reason === undefined ? {} : { reason: request.reason }),
      userInstructions: (state.reviewEvidence?.constraints ?? []).filter(item => item.source === 'user').map(item => item.text),
      ...(state.reviewEvidence === undefined ? {} : { evidence: state.reviewEvidence }),
      rules: [
        ...state.sessionPolicyRules.map(rule => reviewRuleOf(rule, 'session')),
        ...(configuredRules ?? []).map(rule => reviewRuleOf(rule, 'config')),
      ],
      ...(liveGrant === undefined ? {} : {
        grant: {
          id: liveGrant.id, active: !grantInactive(), scope: liveGrant.projectRoot,
          ...(liveGrant.allowedPolicies === undefined ? {} : { allowedPolicies: liveGrant.allowedPolicies }),
        },
      }),
    }),
    logger(message, detail) {
      try { logger?.log?.(message, { ...detail, sessionId: id }); } catch { /* 记录失败不影响审批结果 */ }
    },
    onUsage(event) {
      if (event === null) return;
      void session.append(event).catch((error: unknown) => {
        try { logger?.log?.('failed to record reviewer usage', { sessionId: id, session_error: String(error) }); } catch { /* 忽略 */ }
      });
    },
  });

  async function recordReview(request: PolicyReviewRequest): Promise<PolicyReviewRecord> {
    const startedAt = Date.now();
    await refresh();
    const evidence = await selectReviewEvidence(session, { tool: request.tool });
    const appendAudit = async (record: PolicyReviewRecord): Promise<void> => {
      try {
        await session.append({
          kind: 'policyReview', ignorable: true, at: new Date().toISOString(), tool: request.tool, review: record.decision,
          ...(record.reasonCode === undefined ? {} : { reasonCode: record.reasonCode }),
          make: 'session-reviewer', durationMs: Date.now() - startedAt,
          ...(record.includedSeqs === undefined || record.includedSeqs.length === 0 ? {} : { evidenceSeqs: [...record.includedSeqs] }),
          ...(record.reason === undefined ? {} : { reason: record.reason }),
        });
      } catch (error) {
        try {
          logger?.log?.('failed to record the review decision', { sessionId: id,
            code: error instanceof KernelError ? error.code : 'session_write_failed' });
        } catch { /* 日志故障不改变已有复审结果。 */ }
      }
    };
    state.reviewEvidence = evidence;
    let outcome: PolicyReviewRecord;
    if (evidence === undefined) outcome = staleReviewOutcome();
    else if (grantInactive()) outcome = inactiveGrantOutcome();
    else {
      outcome = await reviewer.review(request);
      await refresh();
      if (outcome.decision === 'allow' && grantInactive()) outcome = inactiveGrantOutcome();
    }
    await appendAudit(outcome);
    return outcome;
  }
  return { reviewer, recordReview };
}

export interface SessionAdversarialReviewOptions extends Omit<AdversarialReviewInput, 'provider' | 'onUsage'> {
  readonly id: string;
  readonly session: SessionLog;
  readonly state: Pick<HostSessionBase, 'generation'>;
  readonly grant?: DelegationGrant;
  readonly refreshGrant?: () => Promise<DelegationGrant | undefined>;
  readonly authorizeModel?: (role: ModelRole) => void;
  readonly resolveRoleProvider?: (role: ModelRole, generation?: HostGenerationOptions, model?: Record<string, unknown>) => HostProvider;
  readonly logger?: Pick<LoggerBackend, 'log'>;
}

export async function runSessionAdversarialReview(
  options: SessionAdversarialReviewOptions,
): Promise<AdversarialReviewResult> {
  const { id, session, state, grant, refreshGrant, authorizeModel, resolveRoleProvider, logger, ...reviewInput } = options;
  let activeGrant = grant;
  const ensureGrantActive = async () => {
    if (grant === undefined) return;
    if (refreshGrant !== undefined) activeGrant = await refreshGrant();
    if (activeGrant === undefined || !isGrantActive(activeGrant)) {
      throw new KernelError('delegation_grant_inactive', { detail: 'grant is no longer active for adversarial review' });
    }
  };
  await ensureGrantActive();
  const genOptions: HostGenerationOptions | undefined = activeGrant?.maxOutputTokens === undefined
    ? undefined
    : { outputTokensCeiling: activeGrant.maxOutputTokens };
  return await runAdversarialReview({
    ...reviewInput,
    provider: () => {
      if (grant !== undefined && (activeGrant === undefined || !isGrantActive(activeGrant))) {
        throw new KernelError('delegation_grant_inactive', { detail: 'grant became inactive during adversarial review' });
      }
      const generationModel = state.generation.model;
      const useReviewerRoute = resolveRoleProvider !== undefined && generationModel !== undefined && hasRoleRoute(generationModel, 'reviewer');
      authorizeModel?.(useReviewerRoute ? 'reviewer' : 'primary');
      if (useReviewerRoute) {
        return resolveRoleProvider!('reviewer', genOptions, generationModel);
      }
      return genOptions === undefined
        ? state.generation.provider
        : state.generation.provider.withGeneration(genOptions);
    },
    ...(reviewInput.resolveFindings === undefined ? {} : {
      resolveFindings: async (findings, round) => {
        await ensureGrantActive();
        return await reviewInput.resolveFindings!(findings, round);
      },
    }),
    onUsage(event) {
      if (event === null) return;
      void session.append(event).catch((error: unknown) => {
        try { logger?.log?.('failed to record adversarial reviewer usage', { sessionId: id, session_error: String(error) }); } catch { /* logging must not break review result */ }
      });
    },
  });
}
