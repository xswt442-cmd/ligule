import assert from 'node:assert/strict';
import test from 'node:test';
import { createRuntimeReloader } from '../dist/runtime/index.js';

test('reloader swaps immediately when no turn is active and disposes previous generation', async () => {
  const disposed: string[] = [];
  const committed: string[] = [];
  const reloader = createRuntimeReloader({
    initial: {
      value: { name: 'v1' },
      digest: 'd1',
      dispose() { disposed.push('v1'); },
    },
    isTurnActive: () => false,
    onCommit(next, prev, version) {
      committed.push(`${prev.name}->${next.name}@${version}`);
    },
  });

  const result = await reloader.reload(() => ({
    value: { name: 'v2' },
    digest: 'd2',
    dispose() { disposed.push('v2'); },
  }));

  assert.equal(result.ok, true);
  assert.equal(result.version, 2);
  assert.equal(result.waitedForTurn, false);
  assert.equal(reloader.current().name, 'v2');
  assert.deepEqual(committed, ['v1->v2@2']);
  assert.deepEqual(disposed, ['v1']);

  await reloader.dispose();
  assert.deepEqual(disposed, ['v1', 'v2']);
});

test('reloader waits for active turn boundary before swapping', async () => {
  let turnActive = true;
  let releaseTurn!: () => void;
  const events: string[] = [];

  const reloader = createRuntimeReloader({
    initial: {
      value: 'old',
      dispose() { events.push('dispose:old'); },
    },
    isTurnActive: () => turnActive,
    waitForTurnBoundary: () => new Promise<void>((resolve) => { releaseTurn = resolve; }),
    onCommit(next) { events.push(`commit:${next}`); },
  });

  const pending = reloader.reload(() => {
    events.push('build:new');
    return {
      value: 'new',
      dispose() { events.push('dispose:new'); },
    };
  });

  await Promise.resolve();
  assert.equal(reloader.current(), 'old');
  assert.deepEqual(events, ['build:new']);

  turnActive = false;
  releaseTurn();
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.waitedForTurn, true);
  assert.equal(reloader.current(), 'new');
  assert.deepEqual(events, ['build:new', 'commit:new', 'dispose:old']);
});

test('reloader keeps old generation alive when build fails or wait times out', async () => {
  const disposed: string[] = [];
  const reloader = createRuntimeReloader({
    initial: {
      value: 'stable',
      dispose() { disposed.push('stable'); },
    },
    isTurnActive: () => true,
    waitForTurnBoundary: (signal) => new Promise<void>((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }),
  });

  // Build failure keeps stable active.
  const failedBuild = await reloader.reload(() => {
    throw new Error('bad plugin syntax');
  });
  assert.equal(failedBuild.ok, false);
  assert.equal(failedBuild.error?.code, 'runtime_reload_failed');
  assert.equal(reloader.current(), 'stable');
  assert.equal(reloader.version(), 1);

  // Turn-boundary timeout disposes staged instance and keeps stable active.
  const timedOut = await reloader.reload(() => ({
    value: 'staged',
    dispose() { disposed.push('staged'); },
  }), { timeoutMs: 25 });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.waitedForTurn, true);
  assert.equal(timedOut.error?.code, 'runtime_reload_turn_timeout');
  assert.equal(reloader.current(), 'stable');
  assert.deepEqual(disposed, ['staged']);

  await reloader.dispose();
  assert.deepEqual(disposed, ['staged', 'stable']);
});
