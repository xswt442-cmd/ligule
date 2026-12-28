import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';

export async function verifyDependencyFixtures({ repositoryRoot, config, tempRoot, assertInsideTemp, writeFixture, dependencyCruiser, assertStatus, scanRendererCoreRuntimeImports }) {
  await mkdir(tempRoot, { recursive: true });
  const canonicalTestplace = await realpath(join(repositoryRoot, 'testplace'));
  const canonicalTempRoot = await realpath(tempRoot);
  if (canonicalTempRoot !== join(canonicalTestplace, 'tmp')) {
    throw new Error('dependency_fixture_temp_root_not_testplace_tmp');
  }
  const fixtureRoot = await mkdtemp(join(canonicalTempRoot, 'dependency-guard-'));
  try {
    const canonicalFixtureRoot = await realpath(fixtureRoot);
    assertInsideTemp(canonicalFixtureRoot, canonicalTempRoot);

    await writeFixture(fixtureRoot, 'core/package.json', '{"name":"fixture-core","devDependencies":{"typescript":"5.9.3"}}\n');
    await writeFixture(fixtureRoot, 'core/src/entry.ts', "import '../../tui/src/entry.js';\n");
    await writeFixture(fixtureRoot, 'tui/src/entry.ts', 'export {};\n');
    const reverseDependency = dependencyCruiser([
      '--config', config,
      '--output-type', 'err',
      'core/src', 'tui/src',
    ], fixtureRoot);
    assertStatus(reverseDependency, 1, 'core_to_tui_negative_fixture', 'core-no-client-imports');

    await writeFixture(fixtureRoot, 'core/src/session/session.ts', 'export const createSessionLog = (): void => {};\n');
    await writeFixture(fixtureRoot, 'tui/src/deep.ts', "import { createSessionLog } from '../../core/src/session/session.js';\nexport const read = createSessionLog;\n");
    const clientDeepImport = dependencyCruiser([
      '--config', config,
      '--output-type', 'err',
      'tui/src/deep.ts',
    ], fixtureRoot);
    assertStatus(clientDeepImport, 1, 'client_deep_core_import_negative_fixture', 'clients-use-core-entry');

    await writeFixture(fixtureRoot, 'node_modules/@ligule/core/package.json', '{"name":"@ligule/core","version":"0.0.0","type":"module","exports":{".":"./index.js"}}\n');
    await writeFixture(fixtureRoot, 'node_modules/@ligule/core/index.js', 'export const createSessionLog = () => {};\n');
    await writeFixture(fixtureRoot, 'tui/src/public.ts', "import { createSessionLog } from '@ligule/core';\nexport const read = createSessionLog;\n");
    const clientPublicImport = dependencyCruiser([
      '--config', config,
      '--output-type', 'err',
      'tui/src/public.ts',
    ], fixtureRoot);
    assertStatus(clientPublicImport, 0, 'client_public_core_entry_positive_fixture');

    await writeFixture(fixtureRoot, 'core/src/host/host.ts', 'export const createHost = (): void => {};\n');
    await writeFixture(fixtureRoot, 'core/src/session/leak.ts', "import { createHost } from '../host/host.js';\nexport const build = createHost;\n");
    const sessionIntoHost = dependencyCruiser([
      '--config', config,
      '--output-type', 'err',
      'core/src/session/leak.ts',
    ], fixtureRoot);
    assertStatus(sessionIntoHost, 1, 'core_internal_host_import_negative_fixture', 'core-entry-owns-host');

    await writeFixture(fixtureRoot, 'core/src/index.ts', "import { createHost } from './host/host.js';\nexport const host = createHost;\n");
    const entryIntoHost = dependencyCruiser([
      '--config', config,
      '--output-type', 'err',
      'core/src/index.ts',
    ], fixtureRoot);
    assertStatus(entryIntoHost, 0, 'core_entry_host_import_positive_fixture');

    await writeFixture(fixtureRoot, 'core/src/kernel/leak.ts', "import { host } from '../index.js';\nexport const leaked = host;\n");
    const domainIntoEntry = dependencyCruiser([
      '--config', config,
      '--output-type', 'err',
      'core/src/kernel/leak.ts',
    ], fixtureRoot);
    assertStatus(domainIntoEntry, 1, 'core_domain_entry_import_negative_fixture', 'core-domains-avoid-entry-imports');

    await writeFixture(fixtureRoot, 'core/src/capability/component.ts', 'export const capability = (): void => {};\n');
    await writeFixture(fixtureRoot, 'core/src/wire.ts', "import { capability } from './capability/component.js';\nexport type Wired = typeof capability;\n");
    const wireIntoAssembly = dependencyCruiser([
      '--config', config,
      '--output-type', 'err',
      'core/src/wire.ts',
    ], fixtureRoot);
    assertStatus(wireIntoAssembly, 1, 'wire_product_assembly_negative_fixture', 'wire-entry-avoids-product-assembly');

    await writeFixture(fixtureRoot, 'core/src/wire.ts', "import type { capability } from './capability/component.js';\nexport type Wired = typeof capability;\n");
    const wireTypesOnly = dependencyCruiser([
      '--config', config,
      '--output-type', 'err',
      'core/src/wire.ts',
    ], fixtureRoot);
    assertStatus(wireTypesOnly, 1, 'wire_type_import_negative_fixture', 'wire-entry-avoids-product-assembly');

    await writeFixture(fixtureRoot, 'core/src/dev-runtime.ts', "import * as ts from 'typescript';\nexport const version = ts.version;\n");
    const developmentRuntime = dependencyCruiser([
      '--config', config,
      '--output-type', 'err',
      'core/src/dev-runtime.ts',
    ], fixtureRoot);
    assertStatus(developmentRuntime, 1, 'runtime_dev_dependency_negative_fixture', 'production-runtime-no-dev-dependencies');

    await writeFixture(fixtureRoot, 'core/src/dev-type-only.ts', "import type { ScriptTarget } from 'typescript';\nexport type Target = ScriptTarget;\n");
    const developmentTypeOnly = dependencyCruiser([
      '--config', config,
      '--output-type', 'err',
      'core/src/dev-type-only.ts',
    ], fixtureRoot);
    assertStatus(developmentTypeOnly, 0, 'type_only_dev_dependency_positive_fixture');

    await writeFixture(fixtureRoot, 'desktop/package.json', '{"name":"fixture-desktop","devDependencies":{"electron":"44.7.0","typescript":"5.9.3"}}\n');
    await writeFixture(fixtureRoot, 'node_modules/electron/package.json', '{"name":"electron","version":"44.7.0","main":"index.js"}\n');
    await writeFixture(fixtureRoot, 'node_modules/electron/index.js', 'export const app = { isReady: () => true };\n');
    await writeFixture(fixtureRoot, 'desktop/electron/main.ts', "import { app } from 'electron';\nexport const ready = app.isReady();\n");
    const electronHostApi = dependencyCruiser([
      '--config', config,
      '--output-type', 'err',
      'desktop/electron/main.ts',
    ], fixtureRoot);
    assertStatus(electronHostApi, 0, 'electron_host_runtime_provider_positive_fixture');

    await writeFixture(fixtureRoot, 'desktop/electron/dev-runtime.ts', "import * as ts from 'typescript';\nexport const version = ts.version;\n");
    const desktopDevelopmentRuntime = dependencyCruiser([
      '--config', config,
      '--output-type', 'err',
      'desktop/electron',
    ], fixtureRoot);
    assertStatus(desktopDevelopmentRuntime, 1, 'desktop_runtime_dev_dependency_negative_fixture', 'desktop-main-no-runtime-dev-dependencies');

    // v0.1.5 layered boundary fixtures: capability -> runtime/durable/daemon, durable -> host/daemon, runtime -> daemon
    await writeFixture(fixtureRoot, 'core/src/runtime/svc.ts', 'export const svc = 1;\n');
    await writeFixture(fixtureRoot, 'core/src/durable/eng.ts', 'export const eng = 1;\n');
    await writeFixture(fixtureRoot, 'core/src/daemon/srv.ts', 'export const srv = 1;\n');
    await writeFixture(fixtureRoot, 'core/src/capability/leak-runtime.ts', "import { svc } from '../runtime/svc.js';\nexport const x = svc;\n");
    assertStatus(
      dependencyCruiser(['--config', config, '--output-type', 'err', 'core/src/capability/leak-runtime.ts'], fixtureRoot),
      1,
      'capability_to_runtime_negative_fixture',
      'capability-no-kernel-or-session-runtime-imports',
    );
    await writeFixture(fixtureRoot, 'core/src/capability/leak-durable.ts', "import { eng } from '../durable/eng.js';\nexport const x = eng;\n");
    assertStatus(
      dependencyCruiser(['--config', config, '--output-type', 'err', 'core/src/capability/leak-durable.ts'], fixtureRoot),
      1,
      'capability_to_durable_negative_fixture',
      'capability-no-kernel-or-session-runtime-imports',
    );
    await writeFixture(fixtureRoot, 'core/src/capability/leak-daemon.ts', "import { srv } from '../daemon/srv.js';\nexport const x = srv;\n");
    assertStatus(
      dependencyCruiser(['--config', config, '--output-type', 'err', 'core/src/capability/leak-daemon.ts'], fixtureRoot),
      1,
      'capability_to_daemon_negative_fixture',
      'capability-no-kernel-or-session-runtime-imports',
    );
    await writeFixture(fixtureRoot, 'core/src/automation.ts', 'export const auto = 1;\n');
    await writeFixture(fixtureRoot, 'core/src/daemon.ts', 'export const d = 1;\n');
    await writeFixture(fixtureRoot, 'core/src/web.ts', 'export const w = 1;\n');
    await writeFixture(fixtureRoot, 'core/src/capability/leak-automation-barrel.ts', "import { auto } from '../automation.js';\nexport const x = auto;\n");
    assertStatus(
      dependencyCruiser(['--config', config, '--output-type', 'err', 'core/src/capability/leak-automation-barrel.ts'], fixtureRoot),
      1,
      'capability_to_automation_barrel_negative_fixture',
      'capability-no-kernel-or-session-runtime-imports',
    );
    await writeFixture(fixtureRoot, 'core/src/eval-gate/leak-daemon-barrel.ts', "import { d } from '../daemon.js';\nexport const x = d;\n");
    assertStatus(
      dependencyCruiser(['--config', config, '--output-type', 'err', 'core/src/eval-gate/leak-daemon-barrel.ts'], fixtureRoot),
      1,
      'eval_gate_to_daemon_barrel_negative_fixture',
      'eval-gate-no-host-daemon-web-imports',
    );
    await writeFixture(fixtureRoot, 'core/src/security/leak-web-barrel.ts', "import { w } from '../web.js';\nexport const x = w;\n");
    assertStatus(
      dependencyCruiser(['--config', config, '--output-type', 'err', 'core/src/security/leak-web-barrel.ts'], fixtureRoot),
      1,
      'security_to_web_barrel_negative_fixture',
      'security-no-host-daemon-web-imports',
    );
    await writeFixture(fixtureRoot, 'core/src/durable/leak-daemon.ts', "import { srv } from '../daemon/srv.js';\nexport const x = srv;\n");
    assertStatus(
      dependencyCruiser(['--config', config, '--output-type', 'err', 'core/src/durable/leak-daemon.ts'], fixtureRoot),
      1,
      'durable_to_daemon_negative_fixture',
      'durable-no-host-or-daemon-imports',
    );
    await writeFixture(fixtureRoot, 'core/src/runtime/leak-daemon.ts', "import { srv } from '../daemon/srv.js';\nexport const x = srv;\n");
    assertStatus(
      dependencyCruiser(['--config', config, '--output-type', 'err', 'core/src/runtime/leak-daemon.ts'], fixtureRoot),
      1,
      'runtime_to_daemon_negative_fixture',
      'runtime-no-daemon-imports',
    );
    await writeFixture(fixtureRoot, 'core/src/durable/ok-runtime.ts', "import type { svc } from '../runtime/svc.js';\nexport type S = typeof svc;\n");
    assertStatus(
      dependencyCruiser(['--config', config, '--output-type', 'err', 'core/src/durable/ok-runtime.ts'], fixtureRoot),
      0,
      'durable_to_runtime_positive_fixture',
    );

    // v0.1.7 layered boundary fixtures: capability -> codemode/lsp, codemode/lsp -> host/daemon
    await writeFixture(fixtureRoot, 'core/src/codemode/box.ts', 'export const box = 1;\n');
    await writeFixture(fixtureRoot, 'core/src/lsp/mgr.ts', 'export const mgr = 1;\n');
    await writeFixture(fixtureRoot, 'core/src/capability/leak-codemode.ts', "import { box } from '../codemode/box.js';\nexport const x = box;\n");
    assertStatus(
      dependencyCruiser(['--config', config, '--output-type', 'err', 'core/src/capability/leak-codemode.ts'], fixtureRoot),
      1,
      'capability_to_codemode_negative_fixture',
      'capability-no-kernel-or-session-runtime-imports',
    );
    await writeFixture(fixtureRoot, 'core/src/capability/leak-lsp.ts', "import { mgr } from '../lsp/mgr.js';\nexport const x = mgr;\n");
    assertStatus(
      dependencyCruiser(['--config', config, '--output-type', 'err', 'core/src/capability/leak-lsp.ts'], fixtureRoot),
      1,
      'capability_to_lsp_negative_fixture',
      'capability-no-kernel-or-session-runtime-imports',
    );
    await writeFixture(fixtureRoot, 'core/src/codemode/leak-host.ts', "import { createHost } from '../host/host.js';\nexport const h = createHost;\n");
    assertStatus(
      dependencyCruiser(['--config', config, '--output-type', 'err', 'core/src/codemode/leak-host.ts'], fixtureRoot),
      2,
      'codemode_to_host_negative_fixture',
      'codemode-no-host-or-daemon-imports',
    );
    await writeFixture(fixtureRoot, 'core/src/codemode/leak-daemon.ts', "import { srv } from '../daemon/srv.js';\nexport const s = srv;\n");
    assertStatus(
      dependencyCruiser(['--config', config, '--output-type', 'err', 'core/src/codemode/leak-daemon.ts'], fixtureRoot),
      1,
      'codemode_to_daemon_negative_fixture',
      'codemode-no-host-or-daemon-imports',
    );
    await writeFixture(fixtureRoot, 'core/src/lsp/leak-host.ts', "import { createHost } from '../host/host.js';\nexport const h = createHost;\n");
    assertStatus(
      dependencyCruiser(['--config', config, '--output-type', 'err', 'core/src/lsp/leak-host.ts'], fixtureRoot),
      2,
      'lsp_to_host_negative_fixture',
      'lsp-no-host-or-daemon-imports',
    );
    await writeFixture(fixtureRoot, 'core/src/lsp/leak-daemon.ts', "import { srv } from '../daemon/srv.js';\nexport const s = srv;\n");
    assertStatus(
      dependencyCruiser(['--config', config, '--output-type', 'err', 'core/src/lsp/leak-daemon.ts'], fixtureRoot),
      1,
      'lsp_to_daemon_negative_fixture',
      'lsp-no-host-or-daemon-imports',
    );

    await writeFixture(fixtureRoot, 'desktop/frontend/package.json', '{"name":"fixture-frontend","devDependencies":{"vite":"8.3.2"}}\n');
    await writeFixture(fixtureRoot, 'node_modules/vite/package.json', '{"name":"vite","version":"8.3.2","main":"index.js"}\n');
    await writeFixture(fixtureRoot, 'node_modules/vite/index.js', 'export const defineConfig = config => config;\n');
    await writeFixture(fixtureRoot, 'node_modules/vite/client.d.ts', 'export {};\n');
    await writeFixture(fixtureRoot, 'desktop/frontend/src/global.d.ts', '/// <reference types="vite/client" />\n');
    const rendererTypeReference = dependencyCruiser([
      '--config', config,
      '--output-type', 'err',
      'desktop/frontend/src/global.d.ts',
    ], fixtureRoot);
    assertStatus(rendererTypeReference, 0, 'desktop_renderer_dev_type_reference_positive_fixture');

    await writeFixture(fixtureRoot, 'desktop/frontend/src/dev-runtime.ts', "import { defineConfig } from 'vite';\nexport const config = defineConfig({});\n");
    const rendererDevelopmentRuntime = dependencyCruiser([
      '--config', config,
      '--output-type', 'err',
      'desktop/frontend/src',
    ], fixtureRoot);
    assertStatus(rendererDevelopmentRuntime, 1, 'desktop_renderer_dev_dependency_negative_fixture', 'desktop-renderer-no-runtime-dev-dependencies');

    // Renderer 只允许从 Core 取类型。dependency-cruiser 解析不了 workspace 的 Core 入口，
    // 因此这里用 TypeScript AST 验证：值导入、混合 type/value、副作用导入、动态导入、
    // 相对 core/src 与 core/dist 都必须被判违规；纯类型形式必须通过。
    await writeFixture(fixtureRoot, 'desktop/frontend/src/core-runtime.ts', "import { createHost } from '@ligule/core/tui.js';\nexport const host = createHost;\n");
    await writeFixture(fixtureRoot, 'desktop/frontend/src/core-deep.ts', "export { createHost } from '../../../core/src/host/host.js';\n");
    await writeFixture(fixtureRoot, 'desktop/frontend/src/core-mixed.ts', [
      "import { type SessionSummary, createHost } from '@ligule/core/tui.js';",
      "export { type Host as HostType, createHost as buildHost } from '../../../core/src/host/host.js';",
      '',
    ].join('\n'));
    await writeFixture(fixtureRoot, 'desktop/frontend/src/core-side-effect.ts', "import '@ligule/core/tui.js';\n");
    await writeFixture(fixtureRoot, 'desktop/frontend/src/core-dynamic.ts', [
      "void import('@ligule/core/tui.js');",
      "const name = '@ligule/core/tui.js';",
      'void import(name);',
      '',
    ].join('\n'));
    const fixtureRuntime = scanRendererCoreRuntimeImports(fixtureRoot);
    if (fixtureRuntime.length !== 7) {
      throw new Error(`renderer_core_runtime_fixture: expected 7 violations, got ${JSON.stringify(fixtureRuntime)}`);
    }
    await writeFixture(fixtureRoot, 'desktop/frontend/src/core-runtime.ts', "import type { SessionSummary } from '@ligule/core/tui.js';\nexport type Summary = SessionSummary;\n");
    await writeFixture(fixtureRoot, 'desktop/frontend/src/core-deep.ts', "import type { Host } from '../../../core/src/host/host.js';\nexport type H = Host;\n");
    await writeFixture(fixtureRoot, 'desktop/frontend/src/core-mixed.ts', [
      "import { type SessionSummary } from '@ligule/core/tui.js';",
      "export { type Host as HostType } from '../../../core/src/host/host.js';",
      "export type Dynamic = import('@ligule/core/tui.js').SessionSummary;",
      '',
    ].join('\n'));
    await writeFixture(fixtureRoot, 'desktop/frontend/src/core-side-effect.ts', "export type { SessionSummary } from '@ligule/core/tui.js';\n");
    await writeFixture(fixtureRoot, 'desktop/frontend/src/core-dynamic.ts', "export type Dynamic = import('@ligule/core/tui.js').SessionSummary;\n");
    const fixtureTypeOnly = scanRendererCoreRuntimeImports(fixtureRoot);
    if (fixtureTypeOnly.length !== 0) {
      throw new Error(`renderer_core_type_only_fixture: expected 0 violations, got ${JSON.stringify(fixtureTypeOnly)}`);
    }

    await writeFixture(fixtureRoot, 'runtime-cycle/left.ts', "import './right.js';\nexport const left = true;\n");
    await writeFixture(fixtureRoot, 'runtime-cycle/right.ts', "import './left.js';\nexport const right = true;\n");
    const runtimeCycle = dependencyCruiser([
      '--config', config,
      '--output-type', 'err',
      'runtime-cycle',
    ], fixtureRoot);
    assertStatus(runtimeCycle, 1, 'runtime_cycle_negative_fixture', 'no-runtime-cycles');

    await writeFixture(fixtureRoot, 'type-cycle/left.ts', "import type { Right } from './right.js';\nexport interface Left { right: Right }\n");
    await writeFixture(fixtureRoot, 'type-cycle/right.ts', "import type { Left } from './left.js';\nexport interface Right { left: Left }\n");
    const typeCycle = dependencyCruiser([
      '--config', config,
      '--output-type', 'err',
      'type-cycle',
    ], fixtureRoot);
    assertStatus(typeCycle, 0, 'type_only_cycle_positive_fixture');

    await writeFixture(fixtureRoot, 'core/src/type-cycle/left.ts', "import type { Right } from './right.js';\nexport interface Left { right: Right }\n");
    await writeFixture(fixtureRoot, 'core/src/type-cycle/right.ts', "import type { Left } from './left.js';\nexport interface Right { left: Left }\n");
    const coreTypeCycle = dependencyCruiser([
      '--config', config,
      '--output-type', 'err',
      'core/src/type-cycle',
    ], fixtureRoot);
    assertStatus(coreTypeCycle, 1, 'core_type_cycle_negative_fixture', 'core-no-cycles');

    await writeFixture(fixtureRoot, 'core/src/kernel/capability-fixture.ts', "export const fixture = 1;\nexport type Fixture = number;\n");
    await writeFixture(fixtureRoot, 'core/src/capability/kernel-runtime.ts', "export { fixture } from '../kernel/capability-fixture.js';\n");
    await writeFixture(fixtureRoot, 'core/src/capability/kernel-type.ts', "export type { Fixture } from '../kernel/capability-fixture.js';\n");
    const capabilityRuntime = dependencyCruiser([
      '--config', config, '--output-type', 'err', 'core/src/capability/kernel-runtime.ts',
    ], fixtureRoot);
    assertStatus(capabilityRuntime, 1, 'capability_kernel_runtime_negative_fixture', 'capability-no-kernel-or-session-runtime-imports');
    const capabilityType = dependencyCruiser([
      '--config', config, '--output-type', 'err', 'core/src/capability/kernel-type.ts',
    ], fixtureRoot);
    assertStatus(capabilityType, 0, 'capability_kernel_type_positive_fixture');
    await writeFixture(fixtureRoot, 'core/src/session/capability-fixture.ts', "export const fixture = 1;\n");
    await writeFixture(fixtureRoot, 'core/src/capability/session-runtime.ts', "export { fixture } from '../session/capability-fixture.js';\n");
    const sessionRuntime = dependencyCruiser([
      '--config', config, '--output-type', 'err', 'core/src/capability/session-runtime.ts',
    ], fixtureRoot);
    assertStatus(sessionRuntime, 1, 'capability_session_runtime_negative_fixture', 'capability-no-kernel-or-session-runtime-imports');

    await writeFixture(fixtureRoot, 'core/src/memory/memory-fixture.ts', "export const mem = 1;\n");
    await writeFixture(fixtureRoot, 'core/src/capability/memory-runtime.ts', "export { mem } from '../memory/memory-fixture.js';\n");
    const capabilityMemory = dependencyCruiser([
      '--config', config, '--output-type', 'err', 'core/src/capability/memory-runtime.ts',
    ], fixtureRoot);
    assertStatus(capabilityMemory, 1, 'capability_memory_runtime_negative_fixture', 'capability-no-kernel-or-session-runtime-imports');

    await writeFixture(fixtureRoot, 'core/src/daemon/daemon-fixture.ts', "export const d = 1;\n");
    await writeFixture(fixtureRoot, 'core/src/memory/daemon-leak.ts', "export { d } from '../daemon/daemon-fixture.js';\n");
    const memoryDaemon = dependencyCruiser([
      '--config', config, '--output-type', 'err', 'core/src/memory/daemon-leak.ts',
    ], fixtureRoot);
    assertStatus(memoryDaemon, 1, 'memory_daemon_negative_fixture', 'memory-no-host-or-daemon-imports');

    await writeFixture(fixtureRoot, 'core/src/model/daemon-leak.ts', "export { d } from '../daemon/daemon-fixture.js';\n");
    const modelDaemon = dependencyCruiser([
      '--config', config, '--output-type', 'err', 'core/src/model/daemon-leak.ts',
    ], fixtureRoot);
    assertStatus(modelDaemon, 1, 'model_daemon_negative_fixture', 'model-no-host-or-daemon-imports');

    // v0.1.8 layered boundary fixtures: capability -> exec-host/web, exec-host -> host/daemon/web, web -> client/electron
    await writeFixture(fixtureRoot, 'core/src/exec-host/eh.ts', 'export const eh = 1;\n');
    await writeFixture(fixtureRoot, 'core/src/web/gw.ts', 'export const gw = 1;\n');
    await writeFixture(fixtureRoot, 'core/src/capability/leak-exec-host.ts', "import { eh } from '../exec-host/eh.js';\nexport const x = eh;\n");
    assertStatus(
      dependencyCruiser(['--config', config, '--output-type', 'err', 'core/src/capability/leak-exec-host.ts'], fixtureRoot),
      1,
      'capability_to_exec_host_negative_fixture',
      'capability-no-kernel-or-session-runtime-imports',
    );
    await writeFixture(fixtureRoot, 'core/src/capability/leak-web.ts', "import { gw } from '../web/gw.js';\nexport const x = gw;\n");
    assertStatus(
      dependencyCruiser(['--config', config, '--output-type', 'err', 'core/src/capability/leak-web.ts'], fixtureRoot),
      1,
      'capability_to_web_negative_fixture',
      'capability-no-kernel-or-session-runtime-imports',
    );
    await writeFixture(fixtureRoot, 'core/src/exec-host/leak-host.ts', "import { createHost } from '../host/host.js';\nexport const h = createHost;\n");
    assertStatus(
      dependencyCruiser(['--config', config, '--output-type', 'err', 'core/src/exec-host/leak-host.ts'], fixtureRoot),
      2,
      'exec_host_to_host_negative_fixture',
      'exec-host-no-host-daemon-web-imports',
    );
    await writeFixture(fixtureRoot, 'core/src/exec-host/leak-daemon.ts', "import { srv } from '../daemon/srv.js';\nexport const s = srv;\n");
    assertStatus(
      dependencyCruiser(['--config', config, '--output-type', 'err', 'core/src/exec-host/leak-daemon.ts'], fixtureRoot),
      1,
      'exec_host_to_daemon_negative_fixture',
      'exec-host-no-host-daemon-web-imports',
    );
    await writeFixture(fixtureRoot, 'core/src/exec-host/leak-web.ts', "import { gw } from '../web/gw.js';\nexport const w = gw;\n");
    assertStatus(
      dependencyCruiser(['--config', config, '--output-type', 'err', 'core/src/exec-host/leak-web.ts'], fixtureRoot),
      1,
      'exec_host_to_web_negative_fixture',
      'exec-host-no-host-daemon-web-imports',
    );
    await writeFixture(fixtureRoot, 'core/src/web/leak-tui.ts', "import '../../../tui/src/entry.js';\nexport const t = 1;\n");
    assertStatus(
      dependencyCruiser(['--config', config, '--output-type', 'err', 'core/src/web/leak-tui.ts'], fixtureRoot),
      2,
      'web_to_tui_negative_fixture',
      'web-no-client-or-electron-imports',
    );
    await writeFixture(fixtureRoot, 'core/src/web/leak-electron.ts', "import { app } from 'electron';\nexport const a = app;\n");
    assertStatus(
      dependencyCruiser(['--config', config, '--output-type', 'err', 'core/src/web/leak-electron.ts'], fixtureRoot),
      2,
      'web_to_electron_negative_fixture',
      'web-no-client-or-electron-imports',
    );

    // v0.1.9 layered boundary fixtures: capability -> worktree/team/goal/forge, worktree/team/goal/forge -> host/daemon/web
    for (const domain of ['worktree', 'team', 'goal', 'forge']) {
      await writeFixture(fixtureRoot, `core/src/${domain}/svc.ts`, 'export const svc = 1;\n');
      await writeFixture(fixtureRoot, `core/src/capability/leak-${domain}.ts`, `import { svc } from '../${domain}/svc.js';\nexport const x = svc;\n`);
      assertStatus(
        dependencyCruiser(['--config', config, '--output-type', 'err', `core/src/capability/leak-${domain}.ts`], fixtureRoot),
        1,
        `capability_to_${domain}_negative_fixture`,
        'capability-no-kernel-or-session-runtime-imports',
      );
      await writeFixture(fixtureRoot, `core/src/${domain}/leak-host.ts`, "import { createHost } from '../host/host.js';\nexport const h = createHost;\n");
      assertStatus(
        dependencyCruiser(['--config', config, '--output-type', 'err', `core/src/${domain}/leak-host.ts`], fixtureRoot),
        2,
        `${domain}_to_host_negative_fixture`,
        `${domain}-no-host-daemon-web-imports`,
      );
      await writeFixture(fixtureRoot, `core/src/${domain}/leak-daemon.ts`, "import { srv } from '../daemon/srv.js';\nexport const s = srv;\n");
      assertStatus(
        dependencyCruiser(['--config', config, '--output-type', 'err', `core/src/${domain}/leak-daemon.ts`], fixtureRoot),
        1,
        `${domain}_to_daemon_negative_fixture`,
        `${domain}-no-host-daemon-web-imports`,
      );
      await writeFixture(fixtureRoot, `core/src/${domain}/leak-web.ts`, "import { gw } from '../web/gw.js';\nexport const w = gw;\n");
      assertStatus(
        dependencyCruiser(['--config', config, '--output-type', 'err', `core/src/${domain}/leak-web.ts`], fixtureRoot),
        1,
        `${domain}_to_web_negative_fixture`,
        `${domain}-no-host-daemon-web-imports`,
      );
    }

    // v0.1.10 layered boundary fixtures: capability -> acp/automation/im/eval-gate/security, eval-gate/security -> host/daemon/web
    for (const domain of ['acp', 'automation', 'im', 'eval-gate', 'security']) {
      await writeFixture(fixtureRoot, `core/src/${domain}/svc.ts`, 'export const svc = 1;\n');
      await writeFixture(fixtureRoot, `core/src/capability/leak-${domain}.ts`, `import { svc } from '../${domain}/svc.js';\nexport const x = svc;\n`);
      assertStatus(
        dependencyCruiser(['--config', config, '--output-type', 'err', `core/src/capability/leak-${domain}.ts`], fixtureRoot),
        1,
        `capability_to_${domain}_negative_fixture`,
        'capability-no-kernel-or-session-runtime-imports',
      );
    }
    for (const domain of ['eval-gate', 'security']) {
      await writeFixture(fixtureRoot, `core/src/${domain}/leak-host.ts`, "import { createHost } from '../host/host.js';\nexport const h = createHost;\n");
      assertStatus(
        dependencyCruiser(['--config', config, '--output-type', 'err', `core/src/${domain}/leak-host.ts`], fixtureRoot),
        2,
        `${domain}_to_host_negative_fixture`,
        `${domain}-no-host-daemon-web-imports`,
      );
      await writeFixture(fixtureRoot, `core/src/${domain}/leak-daemon.ts`, "import { srv } from '../daemon/srv.js';\nexport const s = srv;\n");
      assertStatus(
        dependencyCruiser(['--config', config, '--output-type', 'err', `core/src/${domain}/leak-daemon.ts`], fixtureRoot),
        1,
        `${domain}_to_daemon_negative_fixture`,
        `${domain}-no-host-daemon-web-imports`,
      );
      await writeFixture(fixtureRoot, `core/src/${domain}/leak-web.ts`, "import { gw } from '../web/gw.js';\nexport const w = gw;\n");
      assertStatus(
        dependencyCruiser(['--config', config, '--output-type', 'err', `core/src/${domain}/leak-web.ts`], fixtureRoot),
        1,
        `${domain}_to_web_negative_fixture`,
        `${domain}-no-host-daemon-web-imports`,
      );
    }

    process.stdout.write('dependency guard fixtures passed: Core -> TUI, Core/TUI/Desktop runtime npm-dev, renderer runtime Core imports via TypeScript AST (value, mixed, side-effect, dynamic, computed, relative core/src and core/dist), client deep core imports, internal host imports, domain imports of an assembly entry, wire imports of product assembly, runtime cycles and Core type cycles rejected; Electron host API, Core entry -> host, the @ligule/core entry, renderer type-only imports of @ligule/core, type-only npm-dev imports/references and non-Core type cycles allowed\n');
  } finally {
    const currentTempRoot = await realpath(tempRoot);
    const currentFixtureRoot = await realpath(fixtureRoot);
    if (currentTempRoot !== canonicalTempRoot) throw new Error('dependency_fixture_temp_root_changed');
    assertInsideTemp(currentFixtureRoot, currentTempRoot);
    await rm(currentFixtureRoot, { recursive: true, force: true });
  }
}
