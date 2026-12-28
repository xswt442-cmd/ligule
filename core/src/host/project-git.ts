import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { constants, realpathSync } from 'node:fs';
import { lstat, open as openFile, readlink, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { isWithin, resolveWithin } from '../capability/paths.js';
import { KernelError } from '../kernel/error.js';
import {
  effectiveGitConfigNames,
  GIT_EXECUTABLE,
  hasExecutableGitFilterKey,
  runBoundedGit,
  sameFsPath,
  type GitProcessResult,
} from '../capability/git-safety.js';

const STATUS_TIMEOUT_MS = 5_000;
const STATUS_MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_STATUS_ENTRIES = 500;
const MAX_DIFF_BYTES = 128 * 1024;
const MAX_GIT_PATH_LENGTH = 4096;

export type ProjectGitStatusEntry = {
  readonly path: string;
  readonly sourcePath?: string;
  readonly kind: 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'unmerged' | 'untracked' | 'other';
  readonly staged: boolean;
  readonly unstaged: boolean;
  readonly untracked: boolean;
};

export type ProjectGitStatusResult = {
  readonly state: 'ready' | 'not_repository' | 'unsupported_filter' | 'unsupported_scope'
    | 'unavailable' | 'timed_out' | 'output_too_large' | 'invalid_path';
  readonly files: readonly ProjectGitStatusEntry[];
  readonly truncated: boolean;
};

export type ProjectGitDiffResult = {
  readonly state: ProjectGitStatusResult['state'] | 'ready' | 'no_change' | 'file_not_changed' | 'untracked' | 'binary';
  readonly path: string;
  readonly staged: string | null;
  readonly unstaged: string | null;
};

export function projectGitDiffVersion(diff: ProjectGitDiffResult): string | undefined {
  if (diff.state !== 'ready') return undefined;
  return createHash('sha256').update(JSON.stringify([diff.path, diff.staged, diff.unstaged])).digest('hex');
}

function boundedGit(args: readonly string[], cwd: string, maxOutputBytes = STATUS_MAX_OUTPUT_BYTES): Promise<GitProcessResult> {
  return runBoundedGit(args, cwd, { maxOutputBytes, timeoutMs: STATUS_TIMEOUT_MS });
}

const samePath = sameFsPath;

function safeRelativePath(value: string): string | undefined {
  if (value.length === 0 || value.length > MAX_GIT_PATH_LENGTH || /[\u0000-\u001f\u007f]/u.test(value)) return undefined;
  if (process.platform !== 'win32' && value.includes('\\')) return undefined;
  const normalized = process.platform === 'win32' ? value.replaceAll('\\', '/') : value;
  if (normalized.startsWith('/') || /^[a-z]:/iu.test(normalized) || normalized.startsWith('//')) return undefined;
  const parts = normalized.split('/');
  if (parts.some(part => part === '' || part === '.' || part === '..')) return undefined;
  return parts.join('/');
}

function parseStatus(bytes: Buffer): { entries: ProjectGitStatusEntry[]; invalid: boolean } {
  let records: string[];
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    records = bytes.toString('binary').split('\0').filter(record => record !== '').map(record => {
      const raw = Buffer.from(record, 'binary');
      return decoder.decode(raw);
    });
  } catch {
    return { entries: [], invalid: true };
  }
  const entries: ProjectGitStatusEntry[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    if (record.length < 4 || record[2] !== ' ') return { entries: [], invalid: true };
    const x = record[0]!;
    const y = record[1]!;
    const path = safeRelativePath(record.slice(3));
    if (path === undefined) return { entries: [], invalid: true };
    const rename = x === 'R' || y === 'R';
    const copy = x === 'C' || y === 'C';
    const sourcePath = rename || copy ? safeRelativePath(records[++index] ?? '') : undefined;
    if ((rename || copy) && sourcePath === undefined) return { entries: [], invalid: true };
    const untracked = x === '?' && y === '?';
    const kind = untracked ? 'untracked'
      : x === 'U' || y === 'U' ? 'unmerged'
        : rename ? 'renamed'
          : copy ? 'copied'
            : x === 'A' || y === 'A' ? 'added'
              : x === 'D' || y === 'D' ? 'deleted'
                : x === 'M' || y === 'M' || x === 'T' || y === 'T' ? 'modified' : 'other';
    entries.push({ path, ...(sourcePath === undefined ? {} : { sourcePath }), kind,
      staged: !untracked && x !== ' ', unstaged: !untracked && y !== ' ', untracked });
  }
  entries.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  return { entries, invalid: false };
}

function empty(state: ProjectGitStatusResult['state']): ProjectGitStatusResult {
  return { state, files: [], truncated: false };
}

// 仓库配置里的内容过滤器会在 Git 读取工作区内容时启动外部程序。`--local` 作用域不会展开
// `include`/`includeIf`，而 `git status` 一定会展开它们；因此安全检查必须读取同一份有效配置，
// 而不是只看 .git/config 里直接写着的键。
const hasExecutableConfigKey = hasExecutableGitFilterKey;
const effectiveConfigNames = effectiveGitConfigNames;

function configListingFailure(result: GitProcessResult): ProjectGitStatusResult | undefined {
  if (result.kind === 'timeout') return empty('timed_out');
  if (result.kind === 'output_too_large') return empty('output_too_large');
  if (result.kind !== 'exit' || result.code !== 0) return empty('unavailable');
  return undefined;
}

export async function readProjectGitStatus(projectRoot: string, boundary: string): Promise<ProjectGitStatusResult> {
  if (GIT_EXECUTABLE === undefined) return empty('unavailable');
  let root: string;
  let scope: string;
  try { root = realpathSync(projectRoot); }
  catch { return empty('unavailable'); }
  try { scope = realpathSync(boundary); }
  catch { return empty('unsupported_scope'); }
  const top = await boundedGit(['rev-parse', '--show-toplevel'], root, 16 * 1024);
  if (top.kind !== 'exit') return empty(top.kind === 'timeout' ? 'timed_out' : top.kind === 'output_too_large' ? 'output_too_large' : 'unavailable');
  if (top.code !== 0) return empty('not_repository');
  let repositoryRoot: string;
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    repositoryRoot = realpathSync(decoder.decode(top.stdout).trim());
  } catch { return empty('unavailable'); }
  if (!samePath(repositoryRoot, root)) return empty('not_repository');
  // Git 的路径与 diff 都以仓库根为基准；当会话的文件边界更窄时，按仓库根读取会返回边界外的
  // 路径与内容，因此这里明确拒绝，而不是过滤一个可能漏项的列表。
  if (!samePath(scope, repositoryRoot)) return empty('unsupported_scope');

  const config = await effectiveConfigNames(root);
  const configFailure = configListingFailure(config);
  if (configFailure !== undefined) return configFailure;
  if (config.kind !== 'exit') return empty('unavailable');
  if (hasExecutableConfigKey(config.stdout)) return empty('unsupported_filter');

  const status = await boundedGit(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all', '--renames', '--no-ahead-behind'], root);
  if (status.kind === 'timeout') return empty('timed_out');
  if (status.kind === 'output_too_large') return empty('output_too_large');
  if (status.kind === 'unavailable' || status.code !== 0) return empty('unavailable');

  // 配置可能在预检与读取之间被替换；一旦有效配置真的变了，就丢弃这次结果并拒绝，
  // 而不是把可能已经启动过外部程序的读取当成安全结果返回。
  const recheck = await effectiveConfigNames(root);
  const recheckFailure = configListingFailure(recheck);
  if (recheckFailure !== undefined) return recheckFailure;
  if (recheck.kind !== 'exit' || !recheck.stdout.equals(config.stdout) || hasExecutableConfigKey(recheck.stdout)) {
    return empty('unsupported_filter');
  }
  const parsed = parseStatus(status.stdout);
  if (parsed.invalid) return empty('invalid_path');
  const truncated = parsed.entries.length > MAX_STATUS_ENTRIES;
  return { state: 'ready', files: parsed.entries.slice(0, MAX_STATUS_ENTRIES), truncated };
}

function requestedPath(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_GIT_PATH_LENGTH
    || /[\u0000-\u001f\u007f]/u.test(value)) throw new KernelError('project_file_path_invalid');
  const normalized = process.platform === 'win32' ? value.replaceAll('\\', '/') : value;
  if (normalized.startsWith('/') || /^[a-z]:/iu.test(normalized) || normalized.startsWith('//')) {
    throw new KernelError('project_file_path_invalid');
  }
  const parts = normalized.split('/');
  if (parts.some(part => part === '' || part === '.' || part === '..')) throw new KernelError('project_file_path_invalid');
  return parts.join('/');
}

function diffText(result: GitProcessResult): { state?: ProjectGitDiffResult['state']; text: string | null } {
  if (result.kind === 'timeout') return { state: 'timed_out', text: null };
  if (result.kind === 'output_too_large') return { state: 'output_too_large', text: null };
  if (result.kind === 'unavailable' || result.code !== 0) return { state: 'unavailable', text: null };
  if (!isUtf8(result.stdout) || result.stdout.includes(0)) return { state: 'binary', text: null };
  const text = new TextDecoder('utf-8', { fatal: true }).decode(result.stdout);
  if (text.includes('Binary files ') || text.includes('GIT binary patch')) return { state: 'binary', text: null };
  return { text: text === '' ? null : text };
}

function diffFailure(state: ProjectGitDiffResult['state'], path: string): ProjectGitDiffResult {
  return { state, path, staged: null, unstaged: null };
}

export async function readProjectGitDiff(projectRoot: string, boundary: string, pathValue: unknown): Promise<ProjectGitDiffResult> {
  const path = requestedPath(pathValue);
  const status = await readProjectGitStatus(projectRoot, boundary);
  if (status.state !== 'ready') return diffFailure(status.state, path);
  const entry = status.files.find(file => file.path === path || file.sourcePath === path);
  if (entry === undefined) return diffFailure(status.truncated ? 'output_too_large' : 'file_not_changed', path);
  if (entry.untracked) return diffFailure('untracked', entry.path);

  const root = realpathSync(projectRoot);
  const paths = [...new Set([entry.path, ...(entry.sourcePath === undefined ? [] : [entry.sourcePath])])];
  const diffArgs = ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--find-renames', '--unified=3'];
  const [stagedResult, unstagedResult] = await Promise.all([
    entry.staged
      ? boundedGit([...diffArgs, '--cached', '--', ...paths], root, MAX_DIFF_BYTES)
      : Promise.resolve({ kind: 'exit' as const, code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }),
    entry.unstaged
      ? boundedGit([...diffArgs, '--', ...paths], root, MAX_DIFF_BYTES)
      : Promise.resolve({ kind: 'exit' as const, code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }),
  ]);
  const staged = diffText(stagedResult);
  const unstaged = diffText(unstagedResult);
  const failure = staged.state ?? unstaged.state;
  if (failure !== undefined) return diffFailure(failure, entry.path);
  if (staged.text === null && unstaged.text === null) return diffFailure('no_change', entry.path);
  return { state: 'ready', path: entry.path, staged: staged.text, unstaged: unstaged.text };
}

/**
 * Collect a bounded unified git diff across the entire workspace (staged + unstaged against HEAD,
 * or staged + unstaged separately when no HEAD exists yet).
 */
export function formatUntrackedSymlinkDiff(entryPath: string, linkTarget: string): string {
  if (linkTarget.length === 0) {
    return `diff --git a/${entryPath} b/${entryPath}\nnew file mode 120000\n`;
  }
  const endsWithNewline = linkTarget.endsWith('\n');
  const rawLines = (endsWithNewline ? linkTarget.slice(0, -1) : linkTarget).split('\n');
  const hunkRange = rawLines.length === 1 ? '+1' : `+1,${rawLines.length}`;
  const body = rawLines.map((line) => `+${line}`).join('\n');
  const noNewline = endsWithNewline ? '' : '\n\\ No newline at end of file';
  return `diff --git a/${entryPath} b/${entryPath}\nnew file mode 120000\n--- /dev/null\n+++ b/${entryPath}\n@@ -0,0 ${hunkRange} @@\n${body}${noNewline}\n`;
}

export async function readProjectWorkspaceDiff(projectRoot: string, boundary: string): Promise<string> {
  const status = await readProjectGitStatus(projectRoot, boundary);
  if (status.state !== 'ready') {
    throw new KernelError('adversarial_review_diff_unavailable', { detail: `git status state: ${status.state}` });
  }
  if (status.truncated) {
    throw new KernelError('adversarial_review_diff_unavailable', { detail: 'git status output was truncated' });
  }
  const root = realpathSync(projectRoot);
  const diffArgs = ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--find-renames', '--unified=3'];
  const parts: string[] = [];
  let totalBytes = 0;
  const appendPart = (text: string) => {
    const bytes = Buffer.byteLength(text, 'utf8');
    if (totalBytes + bytes > MAX_DIFF_BYTES) {
      throw new KernelError('adversarial_review_diff_unavailable', { detail: `workspace diff exceeded ${MAX_DIFF_BYTES} bytes` });
    }
    totalBytes += bytes;
    parts.push(text);
  };
  const headCheck = await runBoundedGit(['rev-parse', '--verify', '--quiet', 'HEAD'], root, { timeoutMs: STATUS_TIMEOUT_MS });
  if (headCheck.kind === 'exit' && headCheck.code === 0) {
    const headDiff = await boundedGit([...diffArgs, 'HEAD'], root, MAX_DIFF_BYTES);
    if (headDiff.kind !== 'exit' || headDiff.code !== 0) {
      throw new KernelError('adversarial_review_diff_unavailable', { detail: `git diff HEAD failed (${headDiff.kind})` });
    }
    if (headDiff.stdout.length > 0) appendPart(headDiff.stdout.toString('utf8'));
  } else {
    const [stagedResult, unstagedResult] = await Promise.all([
      boundedGit([...diffArgs, '--cached'], root, MAX_DIFF_BYTES),
      boundedGit([...diffArgs], root, MAX_DIFF_BYTES),
    ]);
    if (stagedResult.kind !== 'exit' || stagedResult.code !== 0) {
      throw new KernelError('adversarial_review_diff_unavailable', { detail: `staged git diff failed (${stagedResult.kind})` });
    }
    if (unstagedResult.kind !== 'exit' || unstagedResult.code !== 0) {
      throw new KernelError('adversarial_review_diff_unavailable', { detail: `unstaged git diff failed (${unstagedResult.kind})` });
    }
    if (stagedResult.stdout.length > 0) appendPart(stagedResult.stdout.toString('utf8'));
    if (unstagedResult.stdout.length > 0) appendPart(unstagedResult.stdout.toString('utf8'));
  }
  const realBoundary = await realpath(boundary);
  for (const entry of status.files) {
    if (!entry.untracked) continue;
    const rawEntryPath = resolve(root, entry.path);
    if (!isWithin(realBoundary, rawEntryPath)) {
      throw new KernelError('adversarial_review_diff_unavailable', { detail: `untracked entry escapes boundary: ${entry.path}` });
    }
    const rawInfo = await lstat(rawEntryPath);
    if (rawInfo.isSymbolicLink()) {
      const linkTarget = await readlink(rawEntryPath);
      appendPart(formatUntrackedSymlinkDiff(entry.path, linkTarget));
      continue;
    }
    if (!rawInfo.isFile()) {
      throw new KernelError('adversarial_review_diff_unavailable', { detail: `untracked entry is not a regular file: ${entry.path}` });
    }
    const resolvedPath = await resolveWithin(realBoundary, entry.path, { cwd: root });
    const remaining = MAX_DIFF_BYTES - totalBytes;
    const flags = constants.O_RDONLY
      | (process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW ?? 0))
      | (typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0);
    const handle = await openFile(resolvedPath, flags);
    let fileBytes: Buffer;
    try {
      const fdInfo = await handle.stat();
      const linkInfo = await lstat(resolvedPath);
      const currentReal = await realpath(resolvedPath);
      if (linkInfo.isSymbolicLink() || !fdInfo.isFile() || !linkInfo.isFile()
        || !isWithin(realBoundary, currentReal) || currentReal !== resolvedPath
        || fdInfo.dev !== linkInfo.dev || fdInfo.ino !== linkInfo.ino) {
        throw new KernelError('adversarial_review_diff_unavailable', { detail: `untracked entry changed or is not a regular file: ${entry.path}` });
      }
      const buffer = Buffer.allocUnsafe(remaining + 1);
      const { bytesRead } = await handle.read(buffer, 0, remaining + 1, 0);
      if (bytesRead > remaining) {
        throw new KernelError('adversarial_review_diff_unavailable', { detail: `workspace diff including untracked file ${entry.path} exceeded ${MAX_DIFF_BYTES} bytes` });
      }
      fileBytes = buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
    if (!isUtf8(fileBytes)) {
      appendPart(`diff --git a/${entry.path} b/${entry.path}\nnew file mode 100644\nBinary files /dev/null and b/${entry.path} differ\n`);
      continue;
    }
    const content = fileBytes.toString('utf8');
    const lines = content === '' ? [] : content.replace(/\r?\n$/u, '').split(/\r?\n/u);
    const body = lines.map((line) => `+${line}`).join('\n');
    const hunk = lines.length === 0
      ? `diff --git a/${entry.path} b/${entry.path}\nnew file mode 100644\n`
      : `diff --git a/${entry.path} b/${entry.path}\nnew file mode 100644\n--- /dev/null\n+++ b/${entry.path}\n@@ -0,0 +1,${lines.length} @@\n${body}\n`;
    appendPart(hunk);
  }
  return parts.join('\n');
}
