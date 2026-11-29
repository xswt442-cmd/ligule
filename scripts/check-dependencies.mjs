import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, readdirSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { verifyDependencyFixtures } from '../tests/helpers/dependency-guard-fixtures.mjs';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const config = join(repositoryRoot, 'dependency-cruiser.cjs');
const tempRoot = join(repositoryRoot, 'testplace', 'tmp');
const analyzerRoot = realpathSync(join(repositoryRoot, 'node_modules', 'dependency-cruiser'));
const analyzerManifest = JSON.parse(readFileSync(join(analyzerRoot, 'package.json'), 'utf8'));
const expectedAnalyzerVersion = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8'))
  .devDependencies?.['dependency-cruiser'];
const analyzerEntry = typeof analyzerManifest.bin === 'string' ? analyzerManifest.bin : analyzerManifest.bin?.depcruise;
if (typeof expectedAnalyzerVersion !== 'string' || analyzerManifest.version !== expectedAnalyzerVersion
  || typeof analyzerEntry !== 'string') {
  throw new Error('dependency_cruiser_install_mismatch: install the locked workspace dev dependencies');
}
const analyzerCli = resolve(analyzerRoot, analyzerEntry);
const relativeAnalyzerCli = relative(analyzerRoot, analyzerCli);
if (relativeAnalyzerCli === '..' || relativeAnalyzerCli.startsWith(`..${sep}`) || isAbsolute(relativeAnalyzerCli)
  || !existsSync(analyzerCli)) {
  throw new Error('dependency_cruiser_cli_not_found: install the locked workspace dev dependencies');
}

function dependencyCruiser(args, cwd = repositoryRoot) {
  const result = spawnSync(process.execPath, [analyzerCli, ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  return { status: result.status ?? 1, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

function assertStatus(result, expected, label, expectedText) {
  if (result.status !== expected) {
    throw new Error(`${label}: expected exit ${expected}, got ${result.status}\n${result.output}`);
  }
  if (expectedText !== undefined && !result.output.includes(expectedText)) {
    throw new Error(`${label}: expected diagnostic ${JSON.stringify(expectedText)}\n${result.output}`);
  }
}

function assertInsideTemp(path, root) {
  const relativePath = relative(root, path);
  if (path === root || relativePath === '' || relativePath === '..'
    || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    throw new Error('dependency_fixture_cleanup_outside_temp_root');
  }
}

async function writeFixture(root, path, source) {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, source, 'utf8');
}

// dependency-cruiser 无法解析 workspace 的 `@ligule/core/tui.js`（exports + 符号链接），
// 这条边会以 unknown/couldNotResolve 出现，npm-dev 规则看不到它。这里用 TypeScript AST
// 直接检查 renderer 源码：import/export/动态导入只要是运行时绑定，或指向 core/src、core/dist，
// 都算违规；非静态的动态导入无法证明不是 Core，直接拒绝。
function importIsTypeOnly(node) {
  const clause = node.importClause;
  if (clause === undefined) return false; // 副作用导入是运行时依赖
  if (clause.isTypeOnly) return true;
  if (clause.name !== undefined) return false; // default 绑定是值
  const bindings = clause.namedBindings;
  if (bindings === undefined) return false;
  if (ts.isNamespaceImport(bindings)) return false;
  return bindings.elements.length > 0 && bindings.elements.every(element => element.isTypeOnly);
}

function exportIsTypeOnly(node) {
  if (node.isTypeOnly) return true;
  const clause = node.exportClause;
  if (clause === undefined) return false; // export * 是运行时依赖
  if (ts.isNamespaceExport(clause)) return false;
  return clause.elements.length > 0 && clause.elements.every(element => element.isTypeOnly);
}

function staticModuleText(node) {
  if (node === undefined) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

function scanRendererCoreRuntimeImports(root) {
  const sourceRoot = join(root, 'desktop', 'frontend', 'src');
  if (!existsSync(sourceRoot)) return [];
  const files = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.(?:ts|tsx|mts|cts)$/.test(entry.name)) files.push(path);
    }
  };
  walk(sourceRoot);
  const isCoreSpecifier = (path, specifier) => {
    if (!specifier.startsWith('.')) return /^@ligule\/core(?:\/|$)/.test(specifier);
    const target = resolve(dirname(path), specifier);
    const normalized = target.split(sep).join('/');
    return /\/core\/(?:src|dist)(?:\/|$)/.test(normalized);
  };
  const violations = [];
  for (const path of files) {
    const text = readFileSync(path, 'utf8');
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true,
      path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node) => {
      if (ts.isImportDeclaration(node)) {
        const specifier = staticModuleText(node.moduleSpecifier);
        if (specifier !== null && specifier !== undefined && isCoreSpecifier(path, specifier) && !importIsTypeOnly(node)) {
          violations.push(`${path}: ${specifier}`);
        }
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
        const specifier = staticModuleText(node.moduleSpecifier);
        if (specifier !== null && specifier !== undefined && isCoreSpecifier(path, specifier) && !exportIsTypeOnly(node)) {
          violations.push(`${path}: ${specifier}`);
        }
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const specifier = staticModuleText(node.arguments[0]);
        if (specifier === null) violations.push(`${path}: computed dynamic import`);
        else if (specifier !== undefined && isCoreSpecifier(path, specifier)) violations.push(`${path}: ${specifier} (dynamic)`);
      } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        const specifier = staticModuleText(node.arguments[0]);
        if (specifier === null) violations.push(`${path}: computed require`);
        else if (specifier !== undefined && isCoreSpecifier(path, specifier)) violations.push(`${path}: ${specifier} (require)`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return violations;
}

await verifyDependencyFixtures({
  repositoryRoot, config, tempRoot, assertInsideTemp, writeFixture, dependencyCruiser,
  assertStatus, scanRendererCoreRuntimeImports,
});

const repositoryCoreRuntimeImports = scanRendererCoreRuntimeImports(repositoryRoot);
if (repositoryCoreRuntimeImports.length > 0) {
  throw new Error(`renderer_runtime_core_import: ${repositoryCoreRuntimeImports.join('; ')}`);
}

const normal = dependencyCruiser([
  '--config', config,
  '--output-type', 'err',
  'core/src', 'tui/src', 'desktop/electron', 'desktop/frontend/src',
]);
assertStatus(normal, 0, 'normal_source_scan');
process.stdout.write(normal.output);
