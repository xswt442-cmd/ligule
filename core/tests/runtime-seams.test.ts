import assert from 'node:assert/strict';
import test from 'node:test';
import { KernelError } from '../dist/kernel/error.js';
import {
  COMPACTION_SERVICE,
  createRuntimeContainer,
  EXEC_SERVICE,
  FS_SERVICE,
  MEMORY_SERVICE,
  MODEL_SERVICE,
  registerDefaultRuntimeServices,
  SANDBOX_SERVICE,
  SESSION_STORE_SERVICE,
} from '../dist/runtime/index.js';

test('registerDefaultRuntimeServices wires all 7 capability seams cleanly', async () => {
  const container = createRuntimeContainer('root');
  const unwind = registerDefaultRuntimeServices(container);

  assert.ok(container.resolve(MODEL_SERVICE).resolveProvider);
  assert.ok(container.resolve(FS_SERVICE).resolveWithin);
  assert.ok(container.resolve(EXEC_SERVICE).runManagedExec);
  assert.ok(container.resolve(SANDBOX_SERVICE).createPermissionContext);
  assert.ok(container.resolve(SESSION_STORE_SERVICE).openLog);
  assert.ok(container.resolve(COMPACTION_SERVICE).createCompaction);

  const memory = container.resolve(MEMORY_SERVICE);
  assert.equal(memory.enabled, false);
  assert.deepEqual(await memory.read('workspace'), []);
  await assert.rejects(
    () => memory.write({ key: 'k', value: 'v', scope: 'workspace', updatedAt: new Date().toISOString() }),
    (error: unknown) => error instanceof KernelError && error.code === 'runtime_memory_disabled',
  );
  await assert.rejects(
    () => memory.remove('workspace', 'k'),
    (error: unknown) => error instanceof KernelError && error.code === 'runtime_memory_disabled',
  );

  unwind();
  assert.equal(container.list().length, 0);
  container.dispose();
});

test('registerDefaultRuntimeServices rolls back partial registration on duplicate token', () => {
  const container = createRuntimeContainer('root');
  // Pre-register SANDBOX_SERVICE so the batch registration fails mid-way.
  container.register(SANDBOX_SERVICE, {
    detectCapabilities: () => { throw new Error('unused'); },
    createPermissionContext: () => { throw new Error('unused'); },
    createInteractivePermissionContext: () => { throw new Error('unused'); },
  });

  assert.throws(
    () => registerDefaultRuntimeServices(container),
    (error: unknown) => error instanceof KernelError && error.code === 'runtime_service_duplicate',
  );

  // Only the pre-existing SANDBOX_SERVICE remains registered.
  assert.deepEqual(container.list(), ['runtime.sandbox']);
  container.dispose();
});
