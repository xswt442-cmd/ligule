import assert from 'node:assert/strict';
import test from 'node:test';
import { KernelError } from '../dist/kernel/error.js';
import type { Plugin } from '../dist/kernel/assembly.js';
import { createRuntimeContainer, createServiceToken } from '../dist/runtime/index.js';

test('container resolves across root -> workspace -> session with shadowing', () => {
  const token = createServiceToken<string>('demo.value');
  const root = createRuntimeContainer('root');
  const workspace = root.createChild('workspace');
  const session = workspace.createChild('session');

  root.register(token, 'root-value');
  assert.equal(root.resolve(token), 'root-value');
  assert.equal(workspace.resolve(token), 'root-value');
  assert.equal(session.resolve(token), 'root-value');
  assert.equal(session.has(token), true);

  workspace.register(token, 'workspace-value');
  assert.equal(root.resolve(token), 'root-value');
  assert.equal(workspace.resolve(token), 'workspace-value');
  assert.equal(session.resolve(token), 'workspace-value');

  session.register(token, 'session-value');
  assert.equal(session.resolve(token), 'session-value');
  assert.equal(workspace.resolve(token), 'workspace-value');

  root.dispose();
});

test('container throws explicit KernelError on missing or duplicate services', () => {
  const token = createServiceToken<number>('demo.num');
  const container = createRuntimeContainer('root');

  assert.equal(container.tryResolve(token), undefined);
  assert.throws(
    () => container.resolve(token),
    (error: unknown) => error instanceof KernelError && error.code === 'runtime_service_missing' && error.detail === 'demo.num',
  );

  container.register(token, 1);
  assert.throws(
    () => container.register(token, 2),
    (error: unknown) => error instanceof KernelError && error.code === 'runtime_service_duplicate' && error.detail === 'demo.num',
  );

  container.dispose();
  assert.equal(container.disposed, true);
  assert.throws(
    () => container.register(createServiceToken<string>('after.dispose'), 'x'),
    (error: unknown) => error instanceof KernelError && error.code === 'runtime_container_disposed',
  );
});

test('container disposes children and services in reverse order and aggregates errors', () => {
  const order: string[] = [];
  const root = createRuntimeContainer('root');
  const a = createServiceToken<string>('a');
  const b = createServiceToken<string>('b');
  const c = createServiceToken<string>('c');
  const d = createServiceToken<string>('d');

  root.register(a, 'a', () => { order.push('root:a'); });
  root.register(b, 'b', () => {
    order.push('root:b');
    throw new Error('b-fail');
  });

  const child = root.createChild('workspace');
  child.register(c, 'c', () => { order.push('child:c'); });
  child.register(d, 'd', () => {
    order.push('child:d');
    throw new Error('d-fail');
  });

  assert.throws(
    () => root.dispose(),
    (error: unknown) => error instanceof AggregateError && error.errors.length === 2,
  );
  assert.deepEqual(order, ['child:d', 'child:c', 'root:b', 'root:a']);

  // Dispose is idempotent.
  root.dispose();
  assert.deepEqual(order, ['child:d', 'child:c', 'root:b', 'root:a']);
});

test('container manual disposer unregisters service cleanly', () => {
  const token = createServiceToken<string>('ephemeral');
  const container = createRuntimeContainer('root');
  let disposed = 0;
  const dispose = container.register(token, 'live', () => { disposed += 1; });

  assert.equal(container.resolve(token), 'live');
  dispose();
  dispose();
  assert.equal(disposed, 1);
  assert.equal(container.has(token), false);
  container.dispose();
});

test('container registerAssembly unwinds plugins with container lifecycle', () => {
  const events: string[] = [];
  const kernel = { id: 'k1' };
  const plugins: Plugin<typeof kernel>[] = [
    {
      name: 'first',
      setup() {
        events.push('setup:first');
        return () => { events.push('dispose:first'); };
      },
    },
    {
      name: 'second',
      setup() {
        events.push('setup:second');
        return () => { events.push('dispose:second'); };
      },
    },
  ];
  const container = createRuntimeContainer('session');
  const assembly = container.registerAssembly(kernel, plugins);
  assert.deepEqual(assembly.list(), ['first', 'second']);
  container.dispose();
  assert.deepEqual(events, ['setup:first', 'setup:second', 'dispose:second', 'dispose:first']);
});
