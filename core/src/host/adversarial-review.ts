/**
 * Zero-history multi-round adversarial review loop with optional heterogeneous reviewer model.
 *
 * Each round constructs a brand-new model request containing only the objective, current diff,
 * affected file excerpts, recent test results, and previously dismissed findings with reasons.
 * No main-agent chat history or chain-of-thought is ever passed to the reviewer.
 *
 * @experimental Introduced in v0.1.9; contract may evolve before v0.2.0.
 */
import { KernelError } from '../kernel/error.js';
import type { ModelMessage, ModelProvider, ModelTool } from '../kernel/loop.js';
import { usageEvent } from '../session/usage.js';

export type FindingSeverity = 'must_fix' | 'should_fix' | 'nit';

export const DEFAULT_ADVERSARIAL_MAX_ROUNDS = 5;
export const MAX_ADVERSARIAL_ROUNDS = 10;
export const DEFAULT_MAX_DIFF_BYTES = 64 * 1024;

export interface ReviewFinding {
  readonly id: string;
  readonly severity: FindingSeverity;
  readonly file?: string;
  readonly line?: number;
  readonly summary: string;
  readonly problem: string;
  readonly fix: string;
  readonly riskIfSkipped: string;
}

export interface DismissedFinding {
  readonly id: string;
  readonly summary: string;
  readonly reason: string;
  readonly evidence?: string;
}

export interface FindingResolution {
  readonly id: string;
  readonly action: 'fixed' | 'rejected' | 'unconfirmed';
  readonly reason?: string;
  readonly evidence?: string;
}

export interface AdversarialRoundResolution {
  readonly resolutions: readonly FindingResolution[];
  readonly nextDiff: string;
  readonly nextAffectedFiles?: readonly AffectedFileExcerpt[];
  readonly nextTestSummary?: string;
  readonly stopReason?: string;
}

export interface AffectedFileExcerpt {
  readonly path: string;
  readonly excerpt: string;
}

export interface AdversarialReviewRound {
  readonly round: number;
  readonly findings: readonly ReviewFinding[];
  readonly mustFixCount: number;
  readonly shouldFixCount: number;
  readonly nitCount: number;
  readonly diffTruncated: boolean;
  readonly coverageComplete?: boolean;
  readonly resolutions: readonly FindingResolution[];
}

export interface AdversarialReviewInput {
  readonly objective: string;
  readonly acceptanceCriteria?: readonly string[];
  readonly initialDiff: string;
  readonly affectedFiles?: readonly AffectedFileExcerpt[];
  readonly testSummary?: string;
  readonly initialDismissedFindings?: readonly DismissedFinding[];
  readonly maxRounds?: number;
  readonly maxDiffBytes?: number;
  readonly timeoutMs?: number;
  readonly requireZeroShouldFix?: boolean;
  readonly signal?: AbortSignal;
  /**
   * Returns a fresh reviewer provider (for example via `resolveRoleProvider(config, 'reviewer')`).
   */
  readonly provider: () => ModelProvider;
  /**
   * Optional usage hook called once per reviewer round with `purpose: 'reviewer'`.
   */
  readonly onUsage?: (event: ReturnType<typeof usageEvent>) => void;
  /** Optional bounded read-only workspace file loader exposed to the fresh reviewer. */
  readonly readWorkspaceFile?: (relativePath: string, signal?: AbortSignal) => Promise<{ readonly path: string; readonly content: string; readonly truncated: boolean }>;
  readonly maxFileReadsPerRound?: number;
  /**
   * Invoked after a non-converged round so the main agent can fix issues or reject them with reasons.
   * When omitted, the loop stops after the first round and returns unresolved findings.
   */
  readonly resolveFindings?: (
    findings: readonly ReviewFinding[],
    round: number,
  ) => Promise<AdversarialRoundResolution>;
}

export interface AdversarialReviewResult {
  readonly converged: boolean;
  readonly coverageComplete?: boolean;
  readonly autoFixStoppedReason?: string;
  readonly roundsCompleted: number;
  readonly maxRounds: number;
  readonly rounds: readonly AdversarialReviewRound[];
  readonly unresolvedFindings: readonly ReviewFinding[];
  readonly dismissedFindings: readonly DismissedFinding[];
}

const VALID_SEVERITIES = new Set<FindingSeverity>(['must_fix', 'should_fix', 'nit']);

const REVIEWER_SYSTEM_PROMPT = [
  'You are an independent, zero-history adversarial code reviewer.',
  'You have no access to the implementer chat history. Judge strictly from the objective, diff, affected file excerpts, test summary, and dismissed findings provided below.',
  'Do not re-raise any finding already listed in dismissedFindings unless the new diff introduces a distinct regression.',
  'Respond with ONLY a valid JSON object matching this schema:',
  '{"findings":[{"id":"string","severity":"must_fix|should_fix|nit","file":"optional string","line":1,"summary":"string","problem":"string","fix":"string","riskIfSkipped":"string"}]}',
  'When there are no issues, return {"findings":[]}.',
].join('\n');

function truncateDiff(diff: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  const bytes = Buffer.from(diff, 'utf8');
  if (bytes.length <= maxBytes) {
    return { text: diff, truncated: false };
  }
  const sliced = bytes.subarray(0, maxBytes).toString('utf8');
  return {
    text: `${sliced}\n\n[truncated: showing ${maxBytes} of ${bytes.length} bytes]`,
    truncated: true,
  };
}

export function buildFreshReviewerPrompt(input: {
  readonly objective: string;
  readonly acceptanceCriteria?: readonly string[];
  readonly diff: string;
  readonly maxDiffBytes: number;
  readonly affectedFiles?: readonly AffectedFileExcerpt[];
  readonly testSummary?: string;
  readonly dismissedFindings: readonly DismissedFinding[];
}): { readonly system: string; readonly user: string; readonly diffTruncated: boolean } {
  const { text: diffText, truncated } = truncateDiff(input.diff, input.maxDiffBytes);
  const sections: string[] = [
    `## Objective\n${input.objective.trim()}`,
  ];
  if (input.acceptanceCriteria !== undefined && input.acceptanceCriteria.length > 0) {
    sections.push(`## Acceptance Criteria\n${input.acceptanceCriteria.map((item) => `- ${item}`).join('\n')}`);
  }
  sections.push(`## Git Diff\n\`\`\`diff\n${diffText}\n\`\`\``);
  if (input.affectedFiles !== undefined && input.affectedFiles.length > 0) {
    const fileBlocks = input.affectedFiles.map((file) => `### ${file.path}\n\`\`\`\n${file.excerpt}\n\`\`\``);
    sections.push(`## Affected Files\n${fileBlocks.join('\n\n')}`);
  }
  if (input.testSummary !== undefined && input.testSummary.trim() !== '') {
    sections.push(`## Recent Test & Check Results\n${input.testSummary.trim()}`);
  }
  if (input.dismissedFindings.length > 0) {
    const dismissedJson = JSON.stringify(input.dismissedFindings, null, 2);
    sections.push(`## Dismissed Findings (do not repeat without new regression)\n\`\`\`json\n${dismissedJson}\n\`\`\``);
  }
  return {
    system: REVIEWER_SYSTEM_PROMPT,
    user: sections.join('\n\n'),
    diffTruncated: truncated,
  };
}

function extractJsonObject(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed);
  if (fenced !== null) return fenced[1]!.trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) return trimmed.slice(start, end + 1);
  return trimmed;
}

export function parseAdversarialReviewReply(raw: string): readonly ReviewFinding[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJsonObject(raw));
  } catch (cause) {
    throw new KernelError('adversarial_review_reply_invalid', {
      cause,
      detail: 'reviewer response was not valid JSON',
    });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new KernelError('adversarial_review_reply_invalid', {
      detail: 'reviewer response must be a JSON object',
    });
  }
  const findingsRaw = (parsed as Record<string, unknown>).findings;
  if (!Array.isArray(findingsRaw)) {
    throw new KernelError('adversarial_review_reply_invalid', {
      detail: 'reviewer response must include a findings array',
    });
  }
  const findings: ReviewFinding[] = [];
  for (let index = 0; index < findingsRaw.length; index += 1) {
    const item = findingsRaw[index];
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new KernelError('adversarial_review_reply_invalid', {
        detail: `finding[${index}] must be an object`,
      });
    }
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' && obj.id.trim() !== '' ? obj.id.trim() : `f-${index + 1}`;
    const severity = obj.severity;
    if (typeof severity !== 'string' || !VALID_SEVERITIES.has(severity as FindingSeverity)) {
      throw new KernelError('adversarial_review_reply_invalid', {
        detail: `finding[${index}].severity must be must_fix, should_fix, or nit`,
      });
    }
    for (const field of ['summary', 'problem', 'fix', 'riskIfSkipped'] as const) {
      if (typeof obj[field] !== 'string' || obj[field].trim() === '') {
        throw new KernelError('adversarial_review_reply_invalid', {
          detail: `finding[${index}].${field} must be a non-empty string`,
        });
      }
    }
    findings.push(Object.freeze({
      id,
      severity: severity as FindingSeverity,
      ...(typeof obj.file === 'string' && obj.file.trim() !== '' ? { file: obj.file.trim() } : {}),
      ...(typeof obj.line === 'number' && Number.isInteger(obj.line) && obj.line > 0 ? { line: obj.line } : {}),
      summary: (obj.summary as string).trim(),
      problem: (obj.problem as string).trim(),
      fix: (obj.fix as string).trim(),
      riskIfSkipped: (obj.riskIfSkipped as string).trim(),
    }));
  }
  return findings;
}

function isConverged(findings: readonly ReviewFinding[], requireZeroShouldFix: boolean): boolean {
  const mustFix = findings.filter((item) => item.severity === 'must_fix').length;
  if (mustFix > 0) return false;
  if (requireZeroShouldFix) {
    const shouldFix = findings.filter((item) => item.severity === 'should_fix').length;
    if (shouldFix > 0) return false;
  }
  return true;
}

export async function runAdversarialReview(input: AdversarialReviewInput): Promise<AdversarialReviewResult> {
  if (typeof input.objective !== 'string' || input.objective.trim() === '') {
    throw new KernelError('adversarial_review_objective_required', { detail: 'objective must be a non-empty string' });
  }
  const maxRounds = input.maxRounds ?? DEFAULT_ADVERSARIAL_MAX_ROUNDS;
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > MAX_ADVERSARIAL_ROUNDS) {
    throw new KernelError('adversarial_review_max_rounds_invalid', {
      detail: `maxRounds must be an integer between 1 and ${MAX_ADVERSARIAL_ROUNDS}`,
    });
  }
  const maxDiffBytes = input.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
  if (!Number.isInteger(maxDiffBytes) || maxDiffBytes < 256) {
    throw new KernelError('adversarial_review_max_diff_invalid', { detail: 'maxDiffBytes must be at least 256' });
  }
  const requireZeroShouldFix = input.requireZeroShouldFix === true;

  let currentDiff = input.initialDiff;
  let currentFiles = input.affectedFiles;
  let currentTestSummary = input.testSummary;
  const dismissedFindings: DismissedFinding[] = [...(input.initialDismissedFindings ?? [])];
  const rounds: AdversarialReviewRound[] = [];

  for (let round = 1; round <= maxRounds; round += 1) {
    if (input.signal?.aborted) {
      throw new KernelError('adversarial_review_cancelled', { detail: `cancelled before round ${round}` });
    }
    const { system, user, diffTruncated } = buildFreshReviewerPrompt({
      objective: input.objective,
      ...(input.acceptanceCriteria === undefined ? {} : { acceptanceCriteria: input.acceptanceCriteria }),
      diff: currentDiff,
      maxDiffBytes,
      ...(currentFiles === undefined ? {} : { affectedFiles: currentFiles }),
      ...(currentTestSummary === undefined ? {} : { testSummary: currentTestSummary }),
      dismissedFindings,
    });

    const provider = input.provider();
    const reviewerTools: readonly ModelTool[] = input.readWorkspaceFile === undefined
      ? []
      : [{
          name: 'read_workspace_file',
          description: 'Read a bounded excerpt of a workspace file outside the diff to verify callers or invariants.',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string', minLength: 1, maxLength: 512 } },
            required: ['path'],
            additionalProperties: false,
          },
        }];
    const maxFileReads = input.maxFileReadsPerRound ?? 8;
    let fileReads = 0;
    const conversation: ModelMessage[] = [{ role: 'user', text: user }];
    const textParts: string[] = [];
    let finishReason: string | undefined;
    const roundTimeoutMs = input.timeoutMs ?? 60_000;
    const roundController = new AbortController();
    const timer = setTimeout(() => roundController.abort(new KernelError('adversarial_review_timeout')), roundTimeoutMs);
    timer.unref();
    const onAbort = () => roundController.abort(input.signal?.reason);
    if (input.signal?.aborted) onAbort();
    else input.signal?.addEventListener('abort', onAbort, { once: true });
    let lastRequest: { system: string; tools: readonly ModelTool[]; messages: typeof conversation } = {
      system,
      tools: reviewerTools,
      messages: conversation,
    };
    try {
      for (let step = 0; step <= maxFileReads; step += 1) {
        textParts.length = 0;
        finishReason = undefined;
        const stepEvents: unknown[] = [];
        const stepToolCalls: { id: string; name: string; args: unknown }[] = [];
        lastRequest = { system, tools: reviewerTools, messages: conversation };
        try {
          for await (const event of provider.stream(lastRequest, { signal: roundController.signal })) {
            stepEvents.push(event);
            if (event.type === 'tool-call') {
              if (input.readWorkspaceFile === undefined || event.name !== 'read_workspace_file') {
                throw new KernelError('adversarial_review_tool_call_forbidden', {
                  detail: `reviewer unexpectedly requested tool call "${event.name}"`,
                });
              }
              stepToolCalls.push({ id: event.id, name: event.name, args: event.args });
              continue;
            }
            if (event.type === 'text') textParts.push(event.text);
            if (event.type === 'finish') finishReason = event.reason;
          }
        } finally {
          if (input.onUsage !== undefined) {
            const event = usageEvent(lastRequest, stepEvents, 'reviewer', { unknownWhenUnreported: true });
            if (event !== null) input.onUsage(event);
          }
        }
        if (finishReason === undefined) {
          throw new KernelError('adversarial_review_incomplete', { detail: 'reviewer stream ended without a finish event' });
        }
        if (finishReason === 'length' || finishReason === 'max_tokens') {
          throw new KernelError('adversarial_review_incomplete', { detail: `reviewer output truncated (${finishReason})` });
        }
        if (stepToolCalls.length === 0) break;
        if (step === maxFileReads) {
          throw new KernelError('adversarial_review_file_read_limit', {
            detail: `reviewer exceeded max read_workspace_file calls (${maxFileReads})`,
          });
        }
        conversation.push({ role: 'assistant', text: textParts.join(''), toolCalls: stepToolCalls });
        for (const call of stepToolCalls) {
          fileReads += 1;
          const filePath = typeof (call.args as Record<string, unknown> | null)?.path === 'string'
            ? (call.args as Record<string, unknown>).path as string
            : '';
          try {
            if (fileReads > maxFileReads) {
              throw new KernelError('adversarial_review_file_read_limit', { detail: `exceeded ${maxFileReads} reads` });
            }
            const loaded = await new Promise<{ readonly path: string; readonly content: string; readonly truncated: boolean }>((resolveRead, rejectRead) => {
              if (roundController.signal.aborted) {
                rejectRead(roundController.signal.reason ?? new KernelError('adversarial_review_timeout'));
                return;
              }
              const abortRead = () => rejectRead(roundController.signal.reason ?? new KernelError('adversarial_review_timeout'));
              roundController.signal.addEventListener('abort', abortRead, { once: true });
              input.readWorkspaceFile!(filePath, roundController.signal).then(
                (value) => {
                  roundController.signal.removeEventListener('abort', abortRead);
                  resolveRead(value);
                },
                (err: unknown) => {
                  roundController.signal.removeEventListener('abort', abortRead);
                  rejectRead(err);
                },
              );
            });
            conversation.push({
              role: 'tool',
              id: call.id,
              tool: call.name,
              content: loaded.truncated ? `${loaded.content}\n[truncated]` : loaded.content,
              failed: false,
            });
          } catch (error) {
            conversation.push({
              role: 'tool',
              id: call.id,
              tool: call.name,
              content: error instanceof Error ? error.message : String(error),
              failed: true,
              code: error instanceof KernelError ? error.code : 'file_read_failed',
            });
          }
        }
      }
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
    }

    const findings = parseAdversarialReviewReply(textParts.join(''));
    const mustFixCount = findings.filter((item) => item.severity === 'must_fix').length;
    const shouldFixCount = findings.filter((item) => item.severity === 'should_fix').length;
    const nitCount = findings.filter((item) => item.severity === 'nit').length;
    const coverageComplete = !diffTruncated;

    if (isConverged(findings, requireZeroShouldFix) && coverageComplete) {
      rounds.push(Object.freeze({
        round,
        findings,
        mustFixCount,
        shouldFixCount,
        nitCount,
        diffTruncated,
        coverageComplete,
        resolutions: [],
      }));
      return Object.freeze({
        converged: true,
        coverageComplete,
        roundsCompleted: round,
        maxRounds,
        rounds: Object.freeze(rounds),
        unresolvedFindings: Object.freeze([]),
        dismissedFindings: Object.freeze(dismissedFindings),
      });
    }

    if (round === maxRounds || input.resolveFindings === undefined || (isConverged(findings, requireZeroShouldFix) && !coverageComplete)) {
      rounds.push(Object.freeze({
        round,
        findings,
        mustFixCount,
        shouldFixCount,
        nitCount,
        diffTruncated,
        coverageComplete,
        resolutions: [],
      }));
      return Object.freeze({
        converged: false,
        coverageComplete,
        roundsCompleted: round,
        maxRounds,
        rounds: Object.freeze(rounds),
        unresolvedFindings: Object.freeze(
          findings.filter((item) => item.severity === 'must_fix' || (requireZeroShouldFix && item.severity === 'should_fix')),
        ),
        dismissedFindings: Object.freeze(dismissedFindings),
      });
    }

    const resolution = await input.resolveFindings(findings, round);
    if (resolution.stopReason !== undefined && resolution.stopReason !== '') {
      rounds.push(Object.freeze({
        round,
        findings,
        mustFixCount,
        shouldFixCount,
        nitCount,
        diffTruncated,
        coverageComplete,
        resolutions: Object.freeze([...resolution.resolutions]),
      }));
      return Object.freeze({
        converged: false,
        coverageComplete,
        autoFixStoppedReason: resolution.stopReason,
        roundsCompleted: round,
        maxRounds,
        rounds: Object.freeze(rounds),
        unresolvedFindings: Object.freeze(
          findings.filter((item) => item.severity === 'must_fix' || (requireZeroShouldFix && item.severity === 'should_fix')),
        ),
        dismissedFindings: Object.freeze(dismissedFindings),
      });
    }
    const findingById = new Map(findings.map((item) => [item.id, item]));
    for (const item of resolution.resolutions) {
      if (item.action === 'rejected') {
        const original = findingById.get(item.id);
        if (original !== undefined) {
          dismissedFindings.push(Object.freeze({
            id: original.id,
            summary: original.summary,
            reason: item.reason?.trim() || 'Rejected by implementer',
            ...(item.evidence === undefined ? {} : { evidence: item.evidence }),
          }));
        }
      }
    }
    rounds.push(Object.freeze({
      round,
      findings,
      mustFixCount,
      shouldFixCount,
      nitCount,
      diffTruncated,
      coverageComplete,
      resolutions: Object.freeze([...resolution.resolutions]),
    }));
    currentDiff = resolution.nextDiff;
    if (resolution.nextAffectedFiles !== undefined) currentFiles = resolution.nextAffectedFiles;
    if (resolution.nextTestSummary !== undefined) currentTestSummary = resolution.nextTestSummary;
  }

  return Object.freeze({
    converged: false,
    coverageComplete: rounds.every((r) => !r.diffTruncated),
    roundsCompleted: maxRounds,
    maxRounds,
    rounds: Object.freeze(rounds),
    unresolvedFindings: Object.freeze([]),
    dismissedFindings: Object.freeze(dismissedFindings),
  });
}
