import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { basename } from 'node:path';

const serialCore = new Set([
  'document.test.ts',
  'exec.test.ts',
  'finite-command-host-crash.test.ts',
  'managed-process-host.test.ts',
  'managed-process.test.ts',
  'mcp-process.test.ts',
  'sandbox-linux.test.ts',
  'session-lock.test.ts',
  'windows-appcontainer-acl.test.ts',
  'windows-appcontainer-guardian.test.ts',
  'windows-appcontainer-process.test.ts',
  'windows-command.test.ts',
  'windows-restricted-process.test.ts',
]);
const serialIntegration = new Set(['development-workflow.test.ts', 'session-close.test.ts']);
const suite = process.argv[2];
const serial = suite === 'core' ? serialCore : suite === 'integration' ? serialIntegration : undefined;
if (serial === undefined) throw new Error('expected a core or integration suite');

const hook = new URL('../tests/hooks/isolated-data-root.ts', import.meta.url).href;
const reporter = new URL('./test-summary-reporter.mjs', import.meta.url).href;
const files = globSync('tests/*.test.ts').sort();
if (files.length === 0) throw new Error(`no tests found for ${suite}`);
const parallelFiles = files.filter(file => !serial.has(basename(file)));
const serialFiles = files.filter(file => serial.has(basename(file)));
let failed = false;
for (const [concurrency, group] of [[4, parallelFiles], [1, serialFiles]]) {
  if (group.length === 0) continue;
  const result = spawnSync(process.execPath, [
    '--experimental-strip-types', '--test', `--test-concurrency=${concurrency}`,
    `--test-reporter=${reporter}`, '--import', hook, ...group,
  ], { stdio: 'inherit', windowsHide: true });
  if (result.error !== undefined) throw result.error;
  failed ||= result.status !== 0;
}
if (failed) process.exitCode = 1;
