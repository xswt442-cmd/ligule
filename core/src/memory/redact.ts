/**
 * Fail-closed secret redaction applied to all extracted memories before persistence.
 *
 * @experimental Introduced in v0.1.6; contract may evolve before v0.2.0.
 */
import { KernelError } from '../errors.js';

export interface RedactionResult {
  readonly text: string;
  readonly redactedCount: number;
  readonly categories: readonly string[];
}

interface RedactionRule {
  readonly category: string;
  readonly pattern: RegExp;
  readonly replacement: string | ((match: string, ...groups: string[]) => string);
}

const REDACTION_RULES: readonly RedactionRule[] = Object.freeze([
  {
    category: 'private_key',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
    replacement: '[REDACTED:private_key]',
  },
  {
    category: 'url_credentials',
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+:[^/\s@]+)@/giu,
    replacement: '$1[REDACTED:url_credentials]@',
  },
  {
    category: 'api_key',
    pattern: /\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/gu,
    replacement: '[REDACTED:api_key]',
  },
  {
    category: 'bearer_token',
    pattern: /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{12,}/giu,
    replacement: '$1 [REDACTED:bearer_token]',
  },
  {
    category: 'basic_auth',
    pattern: /\b(Basic)\s+[A-Za-z0-9+/=]{8,}/giu,
    replacement: '$1 [REDACTED:basic_auth]',
  },
  {
    category: 'secret_env',
    pattern: /\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD)[A-Z0-9_]*)\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/giu,
    replacement: '$1=[REDACTED:secret_env]',
  },
]);

/**
 * Redact credentials, tokens, private keys, and URL passwords from memory text.
 * Fails closed by throwing `memory_redaction_failed` on non-string input or runtime error.
 */
export function redactMemoryText(input: string): RedactionResult {
  if (typeof input !== 'string') {
    throw new KernelError('memory_redaction_failed', { detail: 'memory text must be a string' });
  }
  try {
    let text = input;
    let redactedCount = 0;
    const categories = new Set<string>();
    for (const rule of REDACTION_RULES) {
      let matched = false;
      text = text.replace(rule.pattern, (...args: unknown[]) => {
        matched = true;
        redactedCount += 1;
        if (typeof rule.replacement === 'string') {
          return rule.replacement.replace(/\$(\d+)/gu, (_, idx: string) => String(args[Number(idx)] ?? ''));
        }
        return rule.replacement(String(args[0]), ...args.slice(1).map(String));
      });
      if (matched) categories.add(rule.category);
    }
    return {
      text,
      redactedCount,
      categories: [...categories],
    };
  } catch (error) {
    throw new KernelError('memory_redaction_failed', {
      cause: error,
      detail: 'failed to redact extracted memory content',
    });
  }
}
