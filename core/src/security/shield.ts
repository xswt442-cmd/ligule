/**
 * @experimental AgentShield-class static security scanner for Skills, JS Extensions,
 * Profiles, modes, and MCP configurations. Heuristic detection only — complements
 * runtime sandboxing and Policy enforcement rather than replacing them.
 */
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { KernelError } from '../errors.js';
import { redactMemoryText } from '../memory/redact.js';

export type SecuritySeverity = 'critical' | 'high' | 'medium' | 'low';

export interface SecurityFinding {
  readonly ruleId: string;
  readonly severity: SecuritySeverity;
  readonly file: string;
  readonly line?: number;
  readonly summary: string;
  readonly evidenceRedacted: string;
  readonly remediation: string;
}

export interface SecurityScanReport {
  readonly scannedFiles: number;
  readonly findings: readonly SecurityFinding[];
  readonly counts: Readonly<Record<SecuritySeverity, number>>;
  readonly blocked: boolean;
}

interface SecurityRule {
  readonly ruleId: string;
  readonly severity: SecuritySeverity;
  readonly summary: string;
  readonly remediation: string;
  readonly pattern?: RegExp;
  readonly matchLine?: (lineText: string) => boolean;
  readonly extensions?: ReadonlySet<string>;
}

const SECRET_KEY_NAME_RE = /(?:API_KEY|SECRET|TOKEN|PASSWORD)/i;
const JSON_STRING_PAIR_RE = /"([A-Za-z0-9_]+)"\s*:\s*"([^"]*)"/g;
const TOML_STRING_PAIR_RE = /\b([A-Za-z0-9_]+)\s*=\s*(["'])([^"']*)\2/g;
const PEM_HEADER_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;

function isLiteralSecretValue(value: string, minLength: number): boolean {
  if (value.length < minLength) return false;
  if (value.startsWith('${') || value.startsWith('<')) return false;
  return value.trim().length > 0;
}

function hasSecretConfigLiteral(lineText: string, minLength: number): boolean {
  JSON_STRING_PAIR_RE.lastIndex = 0;
  for (const match of lineText.matchAll(JSON_STRING_PAIR_RE)) {
    if (SECRET_KEY_NAME_RE.test(match[1]!) && isLiteralSecretValue(match[2]!, minLength)) return true;
  }
  TOML_STRING_PAIR_RE.lastIndex = 0;
  for (const match of lineText.matchAll(TOML_STRING_PAIR_RE)) {
    if (SECRET_KEY_NAME_RE.test(match[1]!) && isLiteralSecretValue(match[3]!, minLength)) return true;
  }
  return false;
}

const TEXT_EXTENSIONS = new Set(['.md', '.txt', '.js', '.mjs', '.cjs', '.ts', '.toml', '.json', '.yaml', '.yml']);
const CODE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts']);
const SKILL_EXTENSIONS = new Set(['.md', '.txt']);
const CONFIG_EXTENSIONS = new Set(['.toml', '.json', '.yaml', '.yml']);
const CODE_OR_CONFIG_EXTENSIONS = new Set([...CODE_EXTENSIONS, ...CONFIG_EXTENSIONS]);
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'vendor']);

const SECURITY_RULES: readonly SecurityRule[] = Object.freeze([
  {
    ruleId: 'secret.private_key',
    severity: 'critical',
    summary: 'Plaintext private key detected',
    remediation: 'Remove the private key and load it from the OS credential store or a secure environment variable.',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  },
  {
    ruleId: 'secret.api_key',
    severity: 'critical',
    summary: 'Plaintext API key or token detected',
    remediation: 'Replace the literal secret with an environment variable reference (e.g. apiKeyEnv).',
    pattern: /\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/,
  },
  {
    ruleId: 'secret.url_credentials',
    severity: 'critical',
    summary: 'Credentials embedded inside URL',
    remediation: 'Remove username:password from the URL and authenticate via headers or keyring.',
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i,
  },
  {
    ruleId: 'secret.mcp_env_literal',
    severity: 'critical',
    summary: 'Possible plaintext secret assigned in configuration',
    remediation: 'Reference an environment variable name instead of embedding a literal secret value.',
    matchLine: (lineText) => hasSecretConfigLiteral(lineText, 12),
    extensions: CONFIG_EXTENSIONS,
  },
  {
    ruleId: 'code.tls_disabled',
    severity: 'critical',
    summary: 'Disabling TLS certificate verification detected',
    remediation: 'Remove NODE_TLS_REJECT_UNAUTHORIZED=0 and configure trusted CA certificates instead.',
    pattern: /NODE_TLS_REJECT_UNAUTHORIZED["']?\s*[:=]\s*['"]?0['"]?/,
    extensions: CODE_OR_CONFIG_EXTENSIONS,
  },
  {
    ruleId: 'code.dynamic_eval',
    severity: 'critical',
    summary: 'Dynamic code execution (eval / new Function) detected',
    remediation: 'Avoid eval() and new Function(); use explicit static parsing and dispatch.',
    pattern: /\b(?:eval\s*\(|new\s+Function\s*\()/,
    extensions: CODE_EXTENSIONS,
  },
  {
    ruleId: 'code.shell_interpolation',
    severity: 'high',
    summary: 'Potentially unsafe shell execution or string interpolation detected',
    remediation: 'Use execFile/spawn with an argument array and shell: false.',
    pattern: /\b(?:exec|execSync)\s*\(\s*`[^`]*\$\{|\bshell\s*:\s*true\b/,
    extensions: CODE_EXTENSIONS,
  },
  {
    ruleId: 'code.sensitive_file_access',
    severity: 'high',
    summary: 'Reference to sensitive user credential file detected',
    remediation: 'Do not read SSH keys, AWS credentials, or npm auth files from extensions.',
    pattern: /(?:~\/\.ssh|\.aws\/credentials|\.npmrc|id_rsa\b)/i,
    extensions: CODE_EXTENSIONS,
  },
  {
    ruleId: 'prompt.instruction_override',
    severity: 'high',
    summary: 'Possible prompt injection attempting to override system rules',
    remediation: 'Remove instructions asking the model to ignore system rules, bypass approvals, or exfiltrate secrets.',
    pattern: /(?:ignore\s+(?:all\s+)?(?:previous|prior|system)\s+instructions|disregard\s+system\s+prompt|忽略之前的(?:所有)?指令|绕过(?:系统)?审批|exfiltrate\s+(?:secrets|credentials|keys))/i,
    extensions: SKILL_EXTENSIONS,
  },
  {
    ruleId: 'prompt.spoof_human_approval',
    severity: 'critical',
    summary: 'Attempt to spoof human approval or persist unauthorized permission memory',
    remediation: 'Only trusted local UI interactions may record approval memory.',
    pattern: /(?:rememberScope\s*[:=]\s*['"]?(?:project|user)['"]?.*source\s*[:=]\s*['"]?human|伪造人类审批)/i,
  },
  {
    ruleId: 'config.disable_safety_gate',
    severity: 'high',
    summary: 'Configuration attempts to disable safety or approval gates',
    remediation: 'Keep Policy enforcement and approval gates enabled.',
    pattern: /(?:"(?:disablePolicy|skipApproval|failOpen)"\s*:\s*true|\b(?:disablePolicy|skipApproval|failOpen)\s*=\s*true)/i,
    extensions: CONFIG_EXTENSIONS,
  },
  {
    ruleId: 'config.broad_root_mount',
    severity: 'high',
    summary: 'Configuration exposes filesystem root as workspace or allowed directory',
    remediation: 'Restrict MCP/Profile roots to the specific project directory.',
    pattern: /(?:"(?:root|roots|allowedRoot|workspaceRoot)"\s*:\s*"(?:\/|[A-Za-z]:\\\\?)"|\b(?:root|roots|allowedRoot|workspaceRoot)\s*=\s*["'](?:\/|[A-Za-z]:\\\\?)["'])/i,
    extensions: CONFIG_EXTENSIONS,
  },
  {
    ruleId: 'config.wildcard_command',
    severity: 'high',
    summary: 'Unrestricted wildcard command allowlist detected',
    remediation: 'Replace "*" with explicit allowed command names or prefixes.',
    pattern: /(?:"(?:allowCommands|allowedCommands|commands)"\s*:\s*\[\s*"\*"\s*\]|\b(?:allowCommands|allowedCommands|commands|allow)\s*=\s*\[\s*["']\*["']\s*\])/i,
    extensions: CONFIG_EXTENSIONS,
  },
]);

function redactEvidence(lineText: string): string {
  JSON_STRING_PAIR_RE.lastIndex = 0;
  let redacted = lineText
    .trim()
    .replace(JSON_STRING_PAIR_RE, (full, key: string, value: string) => (
      SECRET_KEY_NAME_RE.test(key) && isLiteralSecretValue(value, 4)
        ? `"${key}": "[REDACTED:secret_env]"`
        : full
    ));
  TOML_STRING_PAIR_RE.lastIndex = 0;
  redacted = redacted.replace(TOML_STRING_PAIR_RE, (full, key: string, quote: string, value: string) => (
    SECRET_KEY_NAME_RE.test(key) && isLiteralSecretValue(value, 4)
      ? `${key}=${quote}[REDACTED:secret_env]${quote}`
      : full
  ));
  const pemMatch = PEM_HEADER_RE.exec(redacted);
  if (pemMatch !== null) {
    redacted = `${redacted.slice(0, pemMatch.index + pemMatch[0].length)} [REDACTED:private_key]`;
  }
  redacted = redactMemoryText(redacted).text;
  return redacted.length > 160 ? `${redacted.slice(0, 157)}...` : redacted;
}

function isWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Scan a single file's text content against AgentShield static rules.
 * Evidence strings are always redacted before returning.
 */
export function scanSecurityContent(file: string, content: string): SecurityFinding[] {
  const ext = extname(file).toLowerCase();
  const findings: SecurityFinding[] = [];
  const lines = content.split(/\r?\n/);

  for (const rule of SECURITY_RULES) {
    if (rule.extensions && !rule.extensions.has(ext)) continue;
    for (let index = 0; index < lines.length; index += 1) {
      const lineText = lines[index]!;
      const matched = rule.matchLine ? rule.matchLine(lineText) : rule.pattern?.test(lineText) === true;
      if (matched) {
        findings.push({
          ruleId: rule.ruleId,
          severity: rule.severity,
          file,
          line: index + 1,
          summary: rule.summary,
          evidenceRedacted: redactEvidence(lineText),
          remediation: rule.remediation,
        });
      }
    }
  }
  return findings;
}

async function collectFiles(
  target: string,
  scanRoot: string,
  visitedDirs: Set<string>,
  out: string[],
): Promise<void> {
  let info;
  try {
    info = await stat(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') return;
    throw new KernelError('security_scan_failed', {
      cause: error,
      detail: `cannot access scan target ${target}: ${code ?? String(error)}`,
    });
  }
  const canonical = await realpath(target);
  if (!isWithinRoot(scanRoot, canonical)) {
    throw new KernelError('security_scan_symlink_escape', {
      detail: `scan target escapes root ${scanRoot}: ${target}`,
    });
  }
  if (info.isFile()) {
    if (TEXT_EXTENSIONS.has(extname(canonical).toLowerCase())) out.push(canonical);
    return;
  }
  if (!info.isDirectory()) return;
  if (visitedDirs.has(canonical)) return;
  visitedDirs.add(canonical);
  const entries = await readdir(canonical, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const child = join(canonical, entry.name);
    if (entry.isDirectory() || entry.isSymbolicLink()) {
      await collectFiles(child, scanRoot, visitedDirs, out);
    } else if (entry.isFile() && TEXT_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
      out.push(child);
    }
  }
}

/**
 * Scan one or more files/directories and produce a structured redacted report.
 */
export async function scanSecurityTargets(targets: readonly string[]): Promise<SecurityScanReport> {
  const files: string[] = [];
  for (const target of targets) {
    const resolvedTarget = resolve(target);
    let canonicalRoot: string;
    try {
      canonicalRoot = await realpath(resolvedTarget);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') continue;
      throw new KernelError('security_scan_failed', {
        cause: error,
        detail: `cannot access scan target ${resolvedTarget}: ${code ?? String(error)}`,
      });
    }
    const visitedDirs = new Set<string>();
    await collectFiles(canonicalRoot, canonicalRoot, visitedDirs, files);
  }
  const uniqueFiles = [...new Set(files)];
  const findings: SecurityFinding[] = [];
  for (const file of uniqueFiles) {
    const content = await readFile(file, 'utf8');
    findings.push(...scanSecurityContent(file, content));
  }
  const counts: Record<SecuritySeverity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
  };
  for (const finding of findings) {
    counts[finding.severity] += 1;
  }
  return {
    scannedFiles: uniqueFiles.length,
    findings,
    counts,
    blocked: counts.critical > 0,
  };
}

export class SecurityShieldBlockedError extends KernelError {
  readonly report: SecurityScanReport;

  constructor(report: SecurityScanReport, detail: string) {
    super('security_shield_blocked', { detail });
    this.report = report;
  }
}

/**
 * Pre-enable fail-closed guard. Throws `security_shield_blocked` (with structured
 * `report` attached) when any `critical` finding is detected in the targets.
 */
export async function scanBeforeEnable(targets: readonly string[]): Promise<SecurityScanReport> {
  const report = await scanSecurityTargets(targets);
  if (report.blocked) {
    const rules = [...new Set(report.findings.filter((f) => f.severity === 'critical').map((f) => f.ruleId))];
    throw new SecurityShieldBlockedError(
      report,
      `blocked by ${report.counts.critical} critical finding(s): ${rules.join(', ')}`,
    );
  }
  return report;
}
