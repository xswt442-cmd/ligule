import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runAdversarialReview } from '../dist/host/adversarial-review.js';

test('F8: truncated diff with zero findings must not report converged=true', async () => {
  const result = await runAdversarialReview({
    objective: 'Verify coverage reporting on truncated diff',
    initialDiff: 'x'.repeat(2048),
    maxDiffBytes: 256,
    maxRounds: 2,
    provider: () => ({
      name: 'stub',
      model: 'stub',
      withModel() { return this; },
      withGeneration() { return this; },
      async *stream() {
        yield { type: 'text', text: '{"findings":[]}' };
        yield { type: 'finish', reason: 'stop' };
      },
    } as never),
  });
  assert.equal(result.converged, false);
  assert.equal(result.coverageComplete, false);
  assert.equal(result.rounds[0]?.diffTruncated, true);
  assert.equal(result.rounds[0]?.coverageComplete, false);
  assert.equal(result.roundsCompleted, 1);
});

test('F8: full diff with zero findings reports converged=true and coverageComplete=true', async () => {
  const result = await runAdversarialReview({
    objective: 'Verify full diff convergence',
    initialDiff: 'diff --git a/a.ts b/a.ts\n+const ok = true;\n',
    maxDiffBytes: 4096,
    maxRounds: 2,
    provider: () => ({
      name: 'stub',
      model: 'stub',
      withModel() { return this; },
      withGeneration() { return this; },
      async *stream() {
        yield { type: 'text', text: '{"findings":[]}' };
        yield { type: 'finish', reason: 'stop' };
      },
    } as never),
  });
  assert.equal(result.converged, true);
  assert.equal(result.coverageComplete, true);
  assert.equal(result.rounds[0]?.diffTruncated, false);
});
