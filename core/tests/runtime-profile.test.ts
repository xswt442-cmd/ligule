import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildProfileFromLegacyEnvironment,
  checkProjectLayerExecutableDeclarations,
  createServiceToken,
  PROFILE_LAYERS,
  resolveProfileAssembly,
} from '../dist/runtime/index.js';

test('resolveProfileAssembly applies shipped -> user -> profile -> override precedence', () => {
  const token = createServiceToken<string>('demo.service');
  const resolved = resolveProfileAssembly({
    name: 'desktop',
    bundles: [
      { id: 'override-b', layer: 'override', services: [{ token, value: 'override' }], defaults: { timeout: 4 } },
      { id: 'shipped-b', layer: 'shipped', services: [{ token, value: 'shipped' }], modes: ['default'], defaults: { timeout: 1, base: true } },
      { id: 'profile-b', layer: 'profile', services: [{ token, value: 'profile' }], modes: ['coding'], defaults: { timeout: 3 } },
      { id: 'user-b', layer: 'user', services: [{ token, value: 'user' }], defaults: { timeout: 2 } },
    ],
  });

  assert.deepEqual(PROFILE_LAYERS, ['shipped', 'user', 'profile', 'override']);
  assert.equal(resolved.services.length, 1);
  assert.equal(resolved.services[0].value, 'override');
  assert.equal(resolved.services[0].layer, 'override');
  assert.equal(resolved.services[0].bundleId, 'override-b');
  assert.equal(resolved.defaults.timeout, 4);
  assert.equal(resolved.defaults.base, true);
  assert.deepEqual(resolved.modes, ['default', 'coding']);

  const inspection = resolved.inspect();
  assert.equal(inspection.profile, 'desktop');
  assert.equal(inspection.services[0].layer, 'override');
  assert.equal(inspection.bundles.map((b) => b.layer).join(','), 'shipped,user,profile,override');
  assert.ok(inspection.services[0].digest && inspection.services[0].digest.length === 64);
});

test('checkProjectLayerExecutableDeclarations rejects project extensions/bundles/plugins', () => {
  const diagnostics = checkProjectLayerExecutableDeclarations({
    extensions: ['./evil.js'],
    bundles: ['custom-bundle'],
    plugins: { myPlugin: true },
  }, 'project/.ligule/config.toml');

  assert.equal(diagnostics.length, 3);
  assert.deepEqual(diagnostics.map((d) => d.code), [
    'project_extension_forbidden',
    'project_bundles_forbidden',
    'project_plugins_forbidden',
  ]);
  assert.ok(diagnostics.every((d) => d.layer === 'project'));
});

test('buildProfileFromLegacyEnvironment maps v0.1.4 config/mode/extensions without mutation', () => {
  const config = Object.freeze({ boundary: '/repo', model: { model: 'demo' } });
  const mapped = buildProfileFromLegacyEnvironment({
    config,
    modeName: 'agent',
    extensionPaths: ['/home/user/.ligule/extensions/a.js'],
    projectLayerConfig: { extensions: ['./local.js'] },
  });

  assert.equal(mapped.profile.name, 'default');
  assert.equal(mapped.diagnostics.length, 1);
  assert.equal(mapped.diagnostics[0].code, 'project_extension_forbidden');
  const resolved = resolveProfileAssembly(mapped.profile, mapped.diagnostics);
  const inspection = resolved.inspect();
  assert.equal(inspection.modes[0], 'agent');
  assert.equal(inspection.bundles.length, 3);
  assert.equal(inspection.diagnostics.length, 1);
});
