import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const RESTRICTED_HOST_ENVIRONMENT_KEYS = new Set([
  'NODE_OPTIONS',
  'NODE_PATH',
  'ELECTRON_RUN_AS_NODE',
  'LIGULE_DESKTOP_CSP_NONCE',
]);

export interface RuntimeLocationOptions {
  resourcesPath?: string;
  appPath?: string;
  repositoryRoot?: string;
  environment?: NodeJS.ProcessEnv;
  node?: string;
}

export interface HostRuntime {
  node: string;
  hostEntry: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export function resolveHostRuntime(options: RuntimeLocationOptions): HostRuntime {
  const environment = options.environment ?? process.env;
  const resourcesPath = options.resourcesPath;
  const bundledApp = resourcesPath === undefined ? undefined : join(resourcesPath, 'app');
  const hostEntry = resourcesPath !== undefined
    ? join(bundledApp as string, 'node_modules', '@ligule', 'core', 'dist', 'host', 'desktop-entry.js')
    : options.repositoryRoot === undefined ? undefined : join(options.repositoryRoot, 'core', 'dist', 'host', 'desktop-entry.js');
  if (hostEntry === undefined || !existsSync(hostEntry)) throw new Error('Core Host entry was not found at its fixed runtime location');
  const appRoot = resourcesPath !== undefined ? bundledApp as string : options.repositoryRoot as string;
  const node = resourcesPath !== undefined
    ? join(resourcesPath, 'node', process.platform === 'win32' ? 'node.exe' : 'node')
    : options.node;
  if (node === undefined || !existsSync(node)) throw new Error('The pinned Node runtime was not found at its fixed location');
  const pinRoot = resourcesPath === undefined ? join(appRoot, 'desktop') : options.appPath;
  if (pinRoot === undefined) throw new Error('The packaged application path is required to resolve the Node runtime pin');
  const pin = JSON.parse(readFileSync(join(pinRoot, 'node-pin.json'), 'utf8')) as { version?: unknown } | null;
  if (typeof pin?.version !== 'string' || !/^v24\.\d+\.\d+$/u.test(pin.version)) throw new Error('The Node runtime pin is invalid');
  validateNode(node, pin.version, environment);
  return {
    node,
    hostEntry: resolve(hostEntry),
    cwd: resolve(appRoot),
    env: sanitizedHostEnvironment(environment),
  };
}

export function sanitizedHostEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...environment };
  for (const name of Object.keys(result)) {
    if (RESTRICTED_HOST_ENVIRONMENT_KEYS.has(name.toUpperCase())) delete result[name];
  }
  return result;
}

function validateNode(node: string, expectedVersion: string, environment: NodeJS.ProcessEnv): void {
  let version: string;
  try {
    version = execFileSync(node, ['--version'], {
      env: sanitizedHostEnvironment(environment),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 5_000,
    }).trim();
  } catch {
    throw new Error('The configured Node runtime could not be verified');
  }
  if (version !== expectedVersion) throw new Error(`The Host requires Node.js ${expectedVersion}`);
}
