import { spawn } from 'node:child_process';
import { constants, accessSync, realpathSync, statSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';

export const DEFAULT_GIT_TIMEOUT_MS = 5_000;
export const DEFAULT_GIT_MAX_OUTPUT_BYTES = 1024 * 1024;
export const DEFAULT_GIT_MAX_ERROR_BYTES = 16 * 1024;

const WINDOWS_ENVIRONMENT_KEYS = ['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP'] as const;
const EXECUTABLE_CONFIG_KEY = /^filter\.[\s\S]+\.(?:clean|smudge|process)$/u;

export type GitProcessResult =
  | { readonly kind: 'exit'; readonly code: number; readonly stdout: Buffer; readonly stderr: Buffer }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'output_too_large' }
  | { readonly kind: 'unavailable' };

export function findGitExecutable(): string | undefined {
  const pathValue = process.env.PATH ?? process.env.Path ?? '';
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  for (const directory of pathValue.split(delimiter)) {
    if (directory === '') continue;
    const candidate = resolve(directory, name);
    try {
      const info = statSync(candidate);
      if (!info.isFile()) continue;
      if (process.platform !== 'win32') accessSync(candidate, constants.X_OK);
      return realpathSync(candidate);
    } catch { /* Keep searching the Host's fixed PATH. */ }
  }
  return undefined;
}

export const GIT_EXECUTABLE: string | undefined = findGitExecutable();

export function createSafeGitEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  const available = new Map(Object.entries(process.env).map(([key, value]) => [key.toUpperCase(), value]));
  for (const name of WINDOWS_ENVIRONMENT_KEYS) {
    const value = available.get(name);
    if (value !== undefined) environment[name] = value;
  }
  environment.GIT_CONFIG_NOSYSTEM = '1';
  environment.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  environment.GIT_ATTR_NOSYSTEM = '1';
  environment.GIT_OPTIONAL_LOCKS = '0';
  environment.GIT_TERMINAL_PROMPT = '0';
  environment.GIT_PAGER = 'cat';
  environment.PAGER = 'cat';
  environment.GIT_NO_LAZY_FETCH = '1';
  environment.LC_ALL = 'C';
  return environment;
}

export const GIT_ENVIRONMENT: NodeJS.ProcessEnv = createSafeGitEnvironment();

export function runBoundedGit(
  args: readonly string[],
  cwd: string,
  options: {
    readonly maxOutputBytes?: number;
    readonly maxErrorBytes?: number;
    readonly timeoutMs?: number;
    readonly repositoryFiles?: { readonly index: string; readonly objects: string };
  } = {},
): Promise<GitProcessResult> {
  if (GIT_EXECUTABLE === undefined) return Promise.resolve({ kind: 'unavailable' });
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_GIT_MAX_OUTPUT_BYTES;
  const maxErrorBytes = options.maxErrorBytes ?? DEFAULT_GIT_MAX_ERROR_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  return new Promise((resolveResult) => {
    let child;
    try {
      child = spawn(
        GIT_EXECUTABLE,
        [
          '--no-pager',
          '-c', 'core.fsmonitor=false',
          '-c', 'core.untrackedCache=false',
          '-c', 'core.quotepath=false',
          '-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`,
          ...args,
        ],
        {
          cwd,
          env: options.repositoryFiles === undefined ? GIT_ENVIRONMENT : {
            ...GIT_ENVIRONMENT,
            GIT_INDEX_FILE: options.repositoryFiles.index,
            GIT_OBJECT_DIRECTORY: options.repositoryFiles.objects,
          },
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
    } catch {
      resolveResult({ kind: 'unavailable' });
      return;
    }

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let overflow = false;
    let settled = false;
    const finish = (result: GitProcessResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    timer.unref();
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxOutputBytes) {
        overflow = true;
        child.kill();
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > maxErrorBytes) {
        overflow = true;
        child.kill();
        return;
      }
      stderr.push(chunk);
    });
    child.once('error', () => finish({ kind: 'unavailable' }));
    child.once('close', (code: number | null) => {
      if (timedOut) finish({ kind: 'timeout' });
      else if (overflow) finish({ kind: 'output_too_large' });
      else if (code === null) finish({ kind: 'unavailable' });
      else finish({
        kind: 'exit',
        code,
        stdout: Buffer.concat(stdout, stdoutBytes),
        stderr: Buffer.concat(stderr, stderrBytes),
      });
    });
  });
}

export function sameFsPath(left: string, right: string): boolean {
  const canonical = (value: string): string => {
    try {
      return realpathSync.native(value);
    } catch {
      return resolve(value);
    }
  };
  const normalizedLeft = canonical(left);
  const normalizedRight = canonical(right);
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

export function hasExecutableGitFilterKey(bytes: Buffer): boolean {
  for (const name of bytes.toString('latin1').split('\0')) {
    if (name !== '' && EXECUTABLE_CONFIG_KEY.test(name.toLowerCase())) return true;
  }
  return false;
}

export function effectiveGitConfigNames(root: string): Promise<GitProcessResult> {
  return runBoundedGit(['config', '--null', '--name-only', '--list'], root, { maxOutputBytes: 64 * 1024 });
}
