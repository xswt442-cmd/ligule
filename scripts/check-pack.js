// npm tarball 的文件白名单与入口检查。真实消费者安装和运行由 verify-install.js 覆盖。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { BUNDLED_SPREADSHEET, PUBLISHED_DOCUMENTS, releaseManifest } from './pack-release.js';

const repo = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
if (args[0] === '--') args.shift();
if (args.length !== 0 && (args.length !== 2 || args[0] !== '--work-root')) {
  throw new Error('usage: pnpm --filter ligule run check-pack [--work-root testplace/tmp/<new-directory>]');
}
const temporaryParent = join(repo, 'testplace', 'tmp');
mkdirSync(temporaryParent, { recursive: true });
const canonicalTestplace = realpathSync(join(repo, 'testplace'));
const resolvedTemporaryParent = realpathSync(temporaryParent);
if (resolvedTemporaryParent !== join(canonicalTestplace, 'tmp')) throw new Error('testplace/tmp must not resolve outside the workspace testplace directory');
let packDir = join(repo, 'testplace', 'pack');
if (args[0] === '--work-root') {
  packDir = resolve(repo, args[1]);
  const relativeWorkRoot = relative(resolvedTemporaryParent, packDir);
  const actualParent = realpathSync(dirname(packDir));
  const parentMatches = process.platform === 'win32'
    ? actualParent.toLowerCase() === resolvedTemporaryParent.toLowerCase()
    : actualParent === resolvedTemporaryParent;
  if (relativeWorkRoot === '' || relativeWorkRoot === '..' || relativeWorkRoot.startsWith(`..${sep}`) || isAbsolute(relativeWorkRoot)
    || !parentMatches) {
    throw new Error('check-pack work root must be a new direct child of testplace/tmp');
  }
  if (existsSync(packDir)) throw new Error(`check-pack work root already exists: ${packDir}`);
  mkdirSync(packDir);
}
const work = join(packDir, 'check');

if (!existsSync(join(repo, 'tui', 'dist', 'index.js')) || !existsSync(join(repo, 'core', 'dist', 'index.js'))) {
  throw new Error('TUI or Core build output is missing; run `pnpm run build` before checking the packaged artifact');
}

function collectTargets(value, found = []) {
  if (typeof value === 'string') found.push(value);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) collectTargets(item, found);
  return found;
}

rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });

try {
  const pkg = releaseManifest();
  const tarball = `${pkg.name}-${pkg.version}.tgz`;
  mkdirSync(packDir, { recursive: true });
  execFileSync(process.execPath, [join(repo, 'scripts', 'pack-release.js'), packDir], { cwd: repo, stdio: 'inherit' });
  const tarballPath = join(packDir, tarball);
  if (!existsSync(tarballPath)) throw new Error(`npm pack did not produce ${tarballPath}`);

  const tarExecutable = process.platform === 'win32'
    ? join(process.env.SystemRoot ?? 'C:\\WINDOWS', 'System32', 'tar.exe')
    : 'tar';
  execFileSync(tarExecutable, ['-xzf', tarballPath, '-C', work], { cwd: repo, stdio: 'inherit' });
  const shipped = join(work, 'package');
  const manifest = JSON.parse(readFileSync(join(shipped, 'package.json'), 'utf8'));
  if (manifest.bin?.ligule !== './dist/cli.js') throw new Error(`${tarball} is missing the ligule CLI entry required by the MCP server command`);
  if (JSON.stringify(manifest.dependencies) !== JSON.stringify(pkg.dependencies)) {
    throw new Error(`${tarball} does not carry the release manifest's dependencies`);
  }
  if (JSON.stringify(manifest.optionalDependencies) !== JSON.stringify(pkg.optionalDependencies)) {
    throw new Error(`${tarball} does not carry the release manifest's optional dependencies`);
  }
  const analyzer = 'dependency-cruiser';
  if (Object.hasOwn(manifest.dependencies ?? {}, analyzer)
    || Object.hasOwn(manifest.optionalDependencies ?? {}, analyzer)
    || Object.hasOwn(manifest.devDependencies ?? {}, analyzer)
    || manifest.bundledDependencies?.includes(analyzer) === true
    || existsSync(join(shipped, 'node_modules', analyzer))) {
    throw new Error(`${analyzer} must remain a workspace-only development dependency`);
  }
  const bundledCore = join(shipped, 'node_modules', '@ligule', 'core');
  if (!existsSync(join(bundledCore, 'dist', 'index.js')) || !existsSync(join(bundledCore, 'modes', 'minimal.toml'))
    || !existsSync(join(bundledCore, 'README.md')) || !existsSync(join(bundledCore, 'LICENSE'))) {
    throw new Error(`${tarball} is missing the bundled @ligule/core runtime, modes, README, or license`);
  }
  if (!existsSync(join(bundledCore, 'dist', 'kernel', 'agent-presets.js'))
    || ['research', 'implement', 'verify'].some(name => !existsSync(join(bundledCore, 'agents', `${name}.toml`)))) {
    throw new Error(`${tarball} is missing the bundled child agent presets or resolver`);
  }
  if (['grill.md', 'task-to-pr.md'].some(name => !existsSync(join(bundledCore, 'prompts', name)))) {
    throw new Error(`${tarball} is missing bundled built-in prompts (grill.md, task-to-pr.md)`);
  }
  if (!existsSync(join(bundledCore, 'dist', 'host', 'control.js'))) {
    throw new Error(`${tarball} is missing the Host control module required by the MCP server`);
  }
  const coreManifest = JSON.parse(readFileSync(join(bundledCore, 'package.json'), 'utf8'));
  if (coreManifest.dependencies !== undefined || coreManifest.optionalDependencies !== undefined) {
    throw new Error(`${tarball} must declare external Core dependencies in the public package manifest`);
  }
  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
    if (name !== '@ligule/core' && name !== BUNDLED_SPREADSHEET && existsSync(join(shipped, 'node_modules', name))) {
      throw new Error(`${tarball} must install ${name} on the consumer instead of bundling its build-platform tree`);
    }
  }
  const spreadsheet = join(shipped, 'node_modules', BUNDLED_SPREADSHEET);
  const spreadsheetManifest = JSON.parse(readFileSync(join(spreadsheet, 'package.json'), 'utf8'));
  if (spreadsheetManifest.version !== pkg.dependencies[BUNDLED_SPREADSHEET]
    || !existsSync(join(spreadsheet, 'xlsx.js')) || !existsSync(join(spreadsheet, 'LICENSE'))
    || Object.keys({ ...spreadsheetManifest.dependencies, ...spreadsheetManifest.optionalDependencies }).length !== 0) {
    throw new Error(`${tarball} must contain the dependency-free spreadsheet parser and its license`);
  }
  for (const name of PUBLISHED_DOCUMENTS) {
    const guide = join(shipped, 'docs', name);
    if (!existsSync(guide)) throw new Error(`${tarball} is missing the user guide docs/${name}`);
    if (!readFileSync(guide).equals(readFileSync(join(repo, 'docs', name)))) {
      throw new Error(`${tarball} carries a copy of docs/${name} that differs from the maintained guide`);
    }
  }
  if (!existsSync(join(shipped, 'web', 'index.html')) || !existsSync(join(shipped, 'web', 'assets'))) {
    throw new Error(`${tarball} is missing the bundled default Web workbench under web/`);
  }
  for (const testPath of ['test', 'tests', 'core/test', 'core/tests', 'tui/test', 'tui/tests']) {
    if (existsSync(join(shipped, testPath))) throw new Error(`${tarball} must not contain test files: ${testPath}`);
  }
  for (const testPath of ['test', 'tests']) {
    if (existsSync(join(bundledCore, testPath))) throw new Error(`${tarball} must not bundle Core test fixtures: ${testPath}`);
  }
  const declared = [...collectTargets(manifest.exports), ...collectTargets(manifest.bin)];
  if (declared.length === 0) throw new Error('package.json declares neither exports nor bin, nothing to check');
  for (const target of declared) {
    if (!existsSync(join(shipped, target))) throw new Error(`${tarball} is missing ${target}, which package.json points at`);
  }
  process.stdout.write(`pack check ok: ${tarball}\n`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
